//! Process-tree monitoring for PTY sessions.
//!
//! One global thread polls sysinfo every 2s while sessions exist and emits
//! `pty:stats` with per-session process trees (CPU %, memory). The frontend uses
//! this for two things: the runaway-process guard (threshold warnings + kill) and
//! the Agents panel, which needs to know what each terminal is running — one
//! candidate per session, identified in agentid.rs rather than guessed from the
//! names in its process tree. Also hosts the file-based agent hook bridge.

#[cfg(windows)]
use crate::winproc::NoConsoleWindow;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter, Manager};

use crate::agentid::AgentHint;
use crate::pty::PtyManager;

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const FAST_POLL_INTERVAL: Duration = Duration::from_millis(500);
/// Check listening ports every Nth poll. lsof forks a process, so it is the
/// costliest thing in the monitor loop, and a dev server's port changes roughly
/// once per session — 10s is far tighter than the fact ever moves.
const PORT_EVERY: u64 = 5;

#[derive(Serialize, Clone)]
pub struct ProcInfo {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    pub cmd: String,
    pub cpu: f32,
    pub mem_bytes: u64,
    /// TCP ports this process itself listens on, so a server can be stopped
    /// by port without ending the terminal it runs in.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<u16>,
}

/// On Linux sysinfo lists worker threads with their process's full RSS.
/// Use only process leaders for both terminal trees and the app footprint.
fn monitored_processes(sys: &System) -> impl Iterator<Item = (&Pid, &sysinfo::Process)> {
    sys.processes()
        .iter()
        .filter(|(_, process)| process.thread_kind().is_none())
}

/// macOS RSS includes clean mapped pages that the kernel can discard and map
/// again, which made the resource tray look far more alarming than the memory
/// pressure the process actually creates. `ri_phys_footprint` is the kernel's
/// charged footprint for the process. Keep RSS as the portable fallback.
#[cfg(target_os = "macos")]
fn process_memory_bytes(pid: u32, rss_bytes: u64) -> u64 {
    let mut usage = unsafe { std::mem::zeroed::<libc::rusage_info_v4>() };
    let result = unsafe {
        // SAFETY: `usage` matches RUSAGE_INFO_V4 and remains writable for the
        // duration of this synchronous call.
        libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V4,
            &mut usage as *mut libc::rusage_info_v4 as _,
        )
    };
    if result == 0 && usage.ri_phys_footprint > 0 {
        usage.ri_phys_footprint
    } else {
        rss_bytes
    }
}

#[cfg(not(target_os = "macos"))]
fn process_memory_bytes(_pid: u32, rss_bytes: u64) -> u64 {
    rss_bytes
}

/// App resource usage: the native process tree plus, on macOS, the WebKit XPC
/// helpers macOS charges to Canopy. See app_footprint.rs.
pub use crate::app_footprint::AppStats;

/// A live terminal as the monitor sees it before it walks any processes.
struct SessionMeta {
    id: u32,
    /// The process we spawned the terminal with — usually the shell.
    root: Option<u32>,
    name: String,
    title: String,
    cwd: String,
    /// Process group the pty currently has in the foreground.
    foreground: Option<u32>,
    /// The foreground app has the tty in raw mode.
    interactive: bool,
    /// Milliseconds since this terminal last painted, and since the human last
    /// typed into it. `None` before either has ever happened.
    quiet_ms: Option<u64>,
    since_input_ms: Option<u64>,
    output_bytes: u64,
    delivery: crate::pty::DesktopDeliveryMetrics,
}

#[derive(Serialize, Clone)]
pub struct SessionStats {
    pub id: u32,
    pub name: String,
    pub title: String,
    pub cwd: String,
    pub total_cpu: f32,
    pub total_mem_bytes: u64,
    pub procs: Vec<ProcInfo>,
    /// TCP ports anything under this session is listening on, ascending.
    ///
    /// The highest-value fact about a terminal that isn't its output: it says
    /// "there is a dev server in here, on 5173" without you opening the tab and
    /// reading scrollback. Empty unless something is actually listening.
    pub ports: Vec<u16>,
    /// What this terminal is running, when it is running anything: the
    /// evidence the frontend needs to name the session, resolved from the
    /// foreground process's executable. See agentid.rs — in particular, this
    /// is deliberately evidence and not a verdict.
    pub agent_hint: Option<AgentHint>,
    /// How long this terminal has been silent, in milliseconds, and how much it
    /// has ever printed.
    ///
    /// The channel that separates "the model is thinking" from "the agent is
    /// sitting at its prompt". Both look identical in CPU and in hook events —
    /// a turn in flight fires nothing between its last tool call and its end,
    /// and burns no CPU while it waits on the API — so before this, the two
    /// signals the lifecycle relied on went quiet together over exactly the
    /// window that mattered. A CLI redrawing a spinner is writing bytes.
    ///
    /// `None` means the terminal has never painted (or never been typed into),
    /// which is not the same as a very long silence. See shared/agentLife.
    pub quiet_ms: Option<u64>,
    pub since_input_ms: Option<u64>,
    pub output_bytes: u64,
    pub desktop_attached: bool,
    pub desktop_outstanding_bytes: u64,
    pub replay_bytes: u64,
    pub dropped_output_bytes: u64,
    pub desktop_delivery_chunks: u64,
    pub desktop_delivery_bytes: u64,
    pub desktop_acked_bytes: u64,
    pub desktop_delivery_chunk_bytes_max: u64,
    pub desktop_ack_latency_last_ms: u64,
    pub desktop_ack_latency_max_ms: u64,
    pub desktop_ack_latency_total_ms: u64,
    pub desktop_ack_latency_samples: u64,
}

/// The one process worth identifying in a terminal.
///
/// The foreground process group is what the terminal is running, but the leader
/// can be a tool the agent shelled out to (a pager, `git`, a language server) —
/// so climb from it to the direct child of the session's shell. That child is
/// the thing the user launched, and it stays the answer for as long as it lives,
/// whatever it spawns underneath.
fn candidate_pid(
    sys: &System,
    root: u32,
    foreground: Option<u32>,
    children: &HashMap<u32, Vec<u32>>,
) -> Option<u32> {
    let name_of = |pid: u32| {
        sys.process(Pid::from_u32(pid))
            .map(|p| p.name().to_string_lossy().to_string())
            .unwrap_or_default()
    };
    let parent_of = |pid: u32| {
        sys.process(Pid::from_u32(pid))
            .and_then(|p| p.parent())
            .map(|p| p.as_u32())
    };
    // A terminal Canopy launched the CLI in directly (or that the user exec'd
    // over) has no shell to be a child of — the session root is the program.
    let root_is_shell = crate::agentid::is_shell(&name_of(root));
    if let Some(fg) = foreground {
        if fg == root {
            // The shell itself holds the terminal: it is sitting at its prompt.
            return (!root_is_shell).then_some(root);
        }
        let mut pid = fg;
        // Bounded: a corrupt parent chain must not spin the monitor thread.
        for _ in 0..64 {
            match parent_of(pid) {
                Some(parent) if parent == root => return Some(pid),
                Some(parent) => pid = parent,
                None => break,
            }
        }
    }
    // No foreground group to ask (Windows, or a pty that has gone away). The
    // only non-shell child of the session is the same answer whenever a
    // terminal is running exactly one thing, which is the case that matters.
    if !root_is_shell {
        return Some(root);
    }
    let mut kids = children
        .get(&root)
        .into_iter()
        .flatten()
        .copied()
        .filter(|pid| !crate::agentid::is_shell(&name_of(*pid)));
    let only = kids.next()?;
    kids.next().is_none().then_some(only)
}

/// The most recent PTY resource reading, kept so renderer and context-bridge
/// pulls can share the monitor's one sysinfo walk per tick.
#[derive(Default)]
pub struct StatsCache(pub std::sync::Mutex<Vec<SessionStats>>);

#[derive(Default)]
pub struct AppStatsCache(pub std::sync::Mutex<Option<AppStats>>);

fn clear_stale_stats(cache: Option<&StatsCache>, last_ports: &mut HashMap<u32, Vec<u16>>) -> bool {
    let mut changed = !last_ports.is_empty();
    last_ports.clear();
    if let Some(cache) = cache {
        let mut stats = cache.0.lock().unwrap();
        changed |= !stats.is_empty();
        stats.clear();
    }
    changed
}

/// The latest process reading for every live terminal, on demand.
///
/// The renderer polls this cache every 2s while it has subscribers. The
/// companion also reads it on demand when answering from session digests. A
/// digest written by a session that died mid-turn otherwise keeps claiming
/// "working" indefinitely. No refresh or syscall occurs in this command.
#[tauri::command]
pub fn pty_stats(app: tauri::AppHandle) -> Vec<SessionStats> {
    use tauri::Manager;
    app.try_state::<StatsCache>()
        .map(|c| c.0.lock().unwrap().clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn app_stats(app: tauri::AppHandle) -> Option<AppStats> {
    use tauri::Manager;
    app.try_state::<AppStatsCache>()
        .and_then(|cache| cache.0.lock().unwrap().clone())
}

fn http_readiness_url(port: u16, path: &str) -> Result<String, String> {
    if path.is_empty()
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.len() > 2_048
        || path.contains(['\r', '\n'])
    {
        return Err("HTTP readiness path must be a local absolute path".into());
    }
    Ok(format!("http://127.0.0.1:{port}{path}"))
}

fn http_readiness_status(status: reqwest::StatusCode) -> bool {
    status.is_success() || status.is_redirection()
}

/// Prove the HTTP readiness contract a Build setup declared. Listening on a
/// port is only a transport fact: another endpoint (or another service in the
/// same process tree) must not release dependent processes. Native reqwest
/// avoids browser CORS policy turning a healthy local endpoint into a false
/// negative. Redirects count as a response from the declared path but are not
/// followed outside localhost.
#[tauri::command]
pub async fn probe_http_readiness(port: u16, path: String) -> Result<bool, String> {
    let url = http_readiness_url(port, &path)?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(750))
        .timeout(Duration::from_millis(1_500))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|error| format!("could not create readiness probe: {error}"))?;
    let response = match client.get(url).send().await {
        Ok(response) => response,
        Err(_) => return Ok(false),
    };
    Ok(http_readiness_status(response.status()))
}

static MONITOR_STARTED: AtomicBool = AtomicBool::new(false);

/// TCP listening ports for `pids`, as pid -> ports.
///
/// One lsof for every session rather than one per session: spawning a process
/// per terminal per poll would cost more than everything else the monitor does.
/// -F emits a stable machine format (a leading-letter field per line) instead of
/// the human table, whose columns shift with content.
///
/// Errors are swallowed to an empty map by design — lsof is missing on some
/// systems and refuses to answer for other users' processes. Ports are a garnish
/// on a status row, and no row should disappear because a port lookup failed.
#[cfg(unix)]
fn listening_ports(pids: &[u32]) -> HashMap<u32, Vec<u16>> {
    let mut out: HashMap<u32, Vec<u16>> = HashMap::new();
    if pids.is_empty() {
        return out;
    }
    let list = pids
        .iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let mut command = std::process::Command::new("lsof");
    command.args(["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", &list, "-Fpn"]);
    let Ok(res) = crate::process_capture::output(&mut command, 1024 * 1024) else {
        return out;
    };
    let mut pid = 0_u32;
    for line in String::from_utf8_lossy(&res.stdout).lines() {
        let (tag, val) = line.split_at(1);
        match tag {
            // Fields stream in order: a p<pid> line, then the n<addr> lines
            // belonging to it, until the next p.
            "p" => pid = val.parse().unwrap_or(0),
            "n" => {
                // "127.0.0.1:5173", "*:8080", "[::1]:3000" — the port is after
                // the last colon in every form.
                if let Some(port) = val.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) {
                    let ports = out.entry(pid).or_default();
                    if !ports.contains(&port) {
                        ports.push(port);
                    }
                }
            }
            _ => {}
        }
    }
    out
}

#[cfg(not(unix))]
fn listening_ports(_pids: &[u32]) -> HashMap<u32, Vec<u16>> {
    HashMap::new()
}

/// Select expendable descendant PIDs to pause when a terminal exceeds 200% of
/// its allowance: prefers child processes below the root shell and agent CLI
/// so the agent CLI stays responsive; falls back to non-root processes if all
/// descendants look like agent processes.
fn runaway_pause_targets(session: &SessionStats) -> Vec<u32> {
    if session.procs.len() <= 1 {
        return Vec::new();
    }
    let root_pid = session.procs[0].pid;
    let agent_bin = session
        .agent_hint
        .as_ref()
        .map(|hint| hint.bin.to_ascii_lowercase());
    let mut non_agent = Vec::new();
    let mut non_root = Vec::new();
    for proc_ in &session.procs {
        if proc_.pid == root_pid {
            continue;
        }
        non_root.push(proc_.pid);
        let is_agent = agent_bin.as_deref().is_some_and(|bin| {
            proc_.name.eq_ignore_ascii_case(bin) || proc_.cmd.to_ascii_lowercase().contains(bin)
        });
        if !is_agent {
            non_agent.push(proc_.pid);
        }
    }
    if !non_agent.is_empty() {
        non_agent
    } else {
        non_root
    }
}

#[cfg(unix)]
fn pause_pids_signal(pids: &[u32]) -> Vec<u32> {
    let mut paused = Vec::new();
    for &pid in pids {
        if unsafe { libc::kill(pid as libc::pid_t, libc::SIGSTOP) } == 0 {
            paused.push(pid);
        }
    }
    paused
}

#[cfg(not(unix))]
fn pause_pids_signal(_pids: &[u32]) -> Vec<u32> {
    Vec::new()
}

/// Feed the terminal governor from this monitor's already-refreshed process
/// tree. The only additional refresh is the host-wide memory counters; this
/// deliberately does not create another process-table walker.
/// Returns `true` when any terminal is under elevated memory pressure (≥75% of
/// its allowance), signaling the monitor loop to poll faster (500 ms).
fn update_terminal_governor(app: &AppHandle, sys: &mut System, stats: &[SessionStats]) -> bool {
    let host = crate::watchdog::memory_pressure(sys);
    let containment = app.try_state::<crate::containment::ContainmentManager>();
    let observations: Vec<crate::governor::TerminalObservation> = stats
        .iter()
        .map(|session| {
            let bytes = containment
                .as_ref()
                .map_or(session.total_mem_bytes, |manager| {
                    manager.measured_bytes(session.id, session.total_mem_bytes)
                });
            crate::governor::TerminalObservation {
                id: session.id,
                bytes,
                cli_key: crate::governor::cli_key(session.agent_hint.as_ref()),
            }
        })
        .collect();
    let Some(governor) = app.try_state::<crate::governor::TerminalGovernor>() else {
        return false;
    };
    let now_ms = crate::pty::now_ms();
    for event in governor.observe_detailed(
        &observations,
        host.total_bytes,
        host.available_bytes,
        now_ms,
        |id, allowance| {
            if let Some(containment) = containment.as_ref() {
                containment.raise_allowance(id, allowance)
            } else {
                Ok(())
            }
        },
    ) {
        if event.status.current_bytes > event.status.allowance_bytes {
            crate::notify::notify_native(
                app.clone(),
                "An agent needs a memory decision".into(),
                format!(
                    "Current use is {} MiB against a {} MiB allowance. Open Canopy to allow more or stop it.",
                    event.status.current_bytes / (1024 * 1024),
                    event.status.allowance_bytes / (1024 * 1024),
                ),
                Some(format!("canopy://terminal?pty={}", event.status.id)),
            );
        }
        let _ = app.emit("terminal:governor", event);
    }

    // 200% runaway safety brake: never SIGSTOP at 100%, only pause expendable
    // children if a terminal reaches >= 200% of its allotted allowance.
    let snapshot = governor.snapshot();
    let mut elevated = false;
    for status in &snapshot.sessions {
        if status.allowance_bytes > 0
            && status.current_bytes.saturating_mul(100) >= status.allowance_bytes.saturating_mul(75)
        {
            elevated = true;
        }
        if status.paused_runaway
            || status.state == crate::governor::BudgetState::Stopping
            || !crate::governor::exceeds_runaway_pause_threshold(
                status.current_bytes,
                status.allowance_bytes,
            )
        {
            continue;
        }
        let Some(session) = stats.iter().find(|s| s.id == status.id) else {
            continue;
        };
        let targets = runaway_pause_targets(session);
        let paused = pause_pids_signal(&targets);
        if paused.is_empty() {
            continue;
        }
        if let Some(event) = governor.mark_runaway_paused(status.id, paused, now_ms) {
            crate::notify::notify_native(
                app.clone(),
                "Runaway process paused (≥200% memory)".into(),
                format!(
                    "{} reached {} MiB against a {} MiB allowance and was paused. Open Canopy to resume, allow more, or stop it.",
                    if session.title.trim().is_empty() {
                        session.name.as_str()
                    } else {
                        session.title.as_str()
                    },
                    event.status.current_bytes / (1024 * 1024),
                    event.status.allowance_bytes / (1024 * 1024),
                ),
                Some(format!("canopy://terminal?pty={}", event.status.id)),
            );
            let _ = app.emit("terminal:governor", event);
        }
    }
    elevated
}

pub fn start_monitor(app: AppHandle) {
    if MONITOR_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::Builder::new()
        .name("pty-monitor".into())
        .spawn(move || {
            let mut sys = System::new();
            let mut tick: u64 = 0;
            let mut last_ports: HashMap<u32, Vec<u16>> = HashMap::new();
            // The same reading keyed by process, carried the same way.
            let mut last_proc_ports: HashMap<u32, Vec<u16>> = HashMap::new();
            // Lives across ticks: identification is filesystem work, and the
            // answer for a given binary only changes when it is reinstalled.
            let mut resolver = crate::agentid::Resolver::default();
            let mut responsible = crate::app_footprint::ResponsibleCache::default();
            let mut next_sleep = POLL_INTERVAL;
            loop {
                thread::sleep(next_sleep);
                next_sleep = POLL_INTERVAL;
                tick = tick.wrapping_add(1);
                let manager = app.state::<PtyManager>();
                // Clone the handles out, then ask each pty what it has in the
                // foreground: that reads the pty's own state, and doing it
                // while holding the session map would block every spawn and
                // close for the duration.
                let live: Vec<std::sync::Arc<crate::pty::Session>> = {
                    let map = manager.sessions();
                    let guard = map.lock().unwrap();
                    guard.values().cloned().collect()
                };
                let now_ms = crate::pty::now_ms();
                let sessions: Vec<SessionMeta> = live
                    .iter()
                    .map(|s| SessionMeta {
                        id: s.id,
                        root: s.pid,
                        name: s.name.lock().unwrap().clone(),
                        title: s.title.lock().unwrap().clone(),
                        cwd: s.cwd.clone(),
                        foreground: s.foreground_pid(),
                        interactive: s.raw_mode(),
                        quiet_ms: s.quiet_ms(now_ms),
                        since_input_ms: s.since_input_ms(now_ms),
                        output_bytes: s.output_bytes(),
                        delivery: s.desktop_delivery_metrics(),
                    })
                    .collect();
                // Store the transition to zero. Otherwise the final terminal
                // remains in StatsCache and every frontend poll indefinitely,
                // which looks like a live resource after its PTY is gone.
                if sessions.is_empty() {
                    let cache = app.try_state::<StatsCache>();
                    if clear_stale_stats(cache.as_deref(), &mut last_ports) {
                        // Native subscribers only (the Remote portal); desktop
                        // pages poll the cache and register no JS listener.
                        let _ = app.emit("pty:stats", Vec::<SessionStats>::new());
                    }
                }
                // With no terminals there is nothing hot to watch — only the
                // app-footprint number in the status bar, which nobody needs at
                // 2s resolution. Skip two of every three ticks entirely.
                if sessions.is_empty() && tick % 3 != 0 {
                    continue;
                }
                // Refresh only what the monitor actually reads. The default
                // full refresh re-fetches every process's cmdline, exe path,
                // environment and cwd — each a sysctl/proc read, for every
                // process on the machine, every tick. cmd and exe are the
                // non-cheap fields we use (identification / restore), and
                // neither changes after exec — fetch once per process and keep.
                // On macOS exe costs nothing on top of cmd: both come out of
                // the same KERN_PROCARGS2 read that already fills in the name.
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::All,
                    true,
                    ProcessRefreshKind::nothing()
                        .with_cpu()
                        .with_memory()
                        .with_cmd(UpdateKind::OnlyIfNotSet)
                        .with_exe(UpdateKind::OnlyIfNotSet),
                );

                // parent pid -> child pids
                let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
                for (pid, proc_) in monitored_processes(&sys) {
                    if let Some(parent) = proc_.parent() {
                        children
                            .entry(parent.as_u32())
                            .or_default()
                            .push(pid.as_u32());
                    }
                }

                // The whole app's footprint: core, language servers, PTY
                // children and every descendant, plus the WebView helpers.
                // Windows/Linux helpers are descendants; macOS WKWebView
                // helpers are XPC services parented to launchd, attributed by
                // their responsible pid (cached per process, so this stays a
                // map lookup per process per tick).
                let self_pid = std::process::id();
                let listing: Vec<crate::app_footprint::AppProc> = monitored_processes(&sys)
                    .map(|(pid, p)| {
                        let pid = pid.as_u32();
                        crate::app_footprint::AppProc {
                            pid,
                            parent: p.parent().map(|p| p.as_u32()),
                            name: p.name().to_str().unwrap_or(""),
                            cpu: p.cpu_usage(),
                            mem_bytes: p.memory(),
                            responsible: if cfg!(target_os = "macos") {
                                responsible.get(
                                    pid,
                                    p.start_time(),
                                    crate::app_footprint::responsible_pid,
                                )
                            } else {
                                None
                            },
                        }
                    })
                    .collect();
                responsible.retain(|pid| sys.process(Pid::from_u32(pid)).is_some());
                let app_stats = crate::app_footprint::aggregate(
                    self_pid,
                    &listing,
                    cfg!(target_os = "macos"),
                    |p| process_memory_bytes(p.pid, p.mem_bytes),
                );
                drop(listing);
                if let Some(cache) = app.try_state::<AppStatsCache>() {
                    *cache.0.lock().unwrap() = Some(app_stats);
                }

                // Session stats are only interesting when terminals exist, but
                // app stats above must keep flowing regardless — a project with
                // no terminal open still shows its footprint.
                if sessions.is_empty() {
                    update_terminal_governor(&app, &mut sys, &[]);
                    continue;
                }

                let mut stats: Vec<SessionStats> = Vec::new();
                for meta in sessions {
                    let SessionMeta {
                        id,
                        root,
                        name,
                        title,
                        cwd,
                        foreground,
                        interactive,
                        quiet_ms,
                        since_input_ms,
                        output_bytes,
                        delivery,
                    } = meta;
                    let Some(root) = root else { continue };
                    // What this terminal is running, identified once from the
                    // foreground process rather than guessed from every name in
                    // the tree. None means an idle shell — or a program we can
                    // see but cannot name, which the frontend renders as itself.
                    let agent_hint = candidate_pid(&sys, root, foreground, &children)
                        .and_then(|pid| {
                            let p = sys.process(Pid::from_u32(pid))?;
                            let argv: Vec<String> = p
                                .cmd()
                                .iter()
                                .map(|c| c.to_string_lossy().to_string())
                                .collect();
                            resolver.hint(&argv, p.exe(), std::path::Path::new(&cwd))
                        })
                        .map(|hint| AgentHint {
                            interactive,
                            ..hint
                        });
                    let mut procs: Vec<ProcInfo> = Vec::new();
                    let mut queue = vec![root];
                    while let Some(pid) = queue.pop() {
                        if let Some(p) = sys.process(Pid::from_u32(pid)) {
                            procs.push(ProcInfo {
                                pid,
                                parent: p.parent().map(|pp| pp.as_u32()),
                                name: p.name().to_string_lossy().to_string(),
                                cmd: p
                                    .cmd()
                                    .iter()
                                    .map(|c| c.to_string_lossy())
                                    .collect::<Vec<_>>()
                                    .join(" "),
                                cpu: p.cpu_usage(),
                                mem_bytes: process_memory_bytes(pid, p.memory()),
                                ports: Vec::new(),
                            });
                        }
                        if let Some(kids) = children.get(&pid) {
                            queue.extend(kids);
                        }
                    }
                    stats.push(SessionStats {
                        id,
                        name,
                        title,
                        cwd,
                        total_cpu: procs.iter().map(|p| p.cpu).sum(),
                        total_mem_bytes: procs.iter().map(|p| p.mem_bytes).sum(),
                        procs,
                        ports: Vec::new(),
                        agent_hint,
                        quiet_ms,
                        since_input_ms,
                        output_bytes,
                        desktop_attached: delivery.attached,
                        desktop_outstanding_bytes: delivery.outstanding_bytes,
                        replay_bytes: delivery.replay_bytes,
                        dropped_output_bytes: delivery.dropped_output_bytes,
                        desktop_delivery_chunks: delivery.delivery_chunks,
                        desktop_delivery_bytes: delivery.delivery_bytes,
                        desktop_acked_bytes: delivery.acked_bytes,
                        desktop_delivery_chunk_bytes_max: delivery.delivery_chunk_bytes_max,
                        desktop_ack_latency_last_ms: delivery.ack_latency_last_ms,
                        desktop_ack_latency_max_ms: delivery.ack_latency_max_ms,
                        desktop_ack_latency_total_ms: delivery.ack_latency_total_ms,
                        desktop_ack_latency_samples: delivery.ack_latency_samples,
                    });
                }

                // Ports last, and only every PORT_EVERY-th tick: lsof forks a
                // process, which is the most expensive thing in this loop, while
                // a dev server's port changes about once a session. One call
                // covers every pid of every session — a call per session would
                // put the cost back.
                if tick % PORT_EVERY == 0 {
                    let all: Vec<u32> = stats
                        .iter()
                        .flat_map(|s| s.procs.iter().map(|p| p.pid))
                        .collect();
                    let by_pid = listening_ports(&all);
                    if !by_pid.is_empty() {
                        for s in stats.iter_mut() {
                            for p in s.procs.iter_mut() {
                                if let Some(own) = by_pid.get(&p.pid) {
                                    p.ports = own.clone();
                                }
                            }
                            let mut ports: Vec<u16> = s
                                .procs
                                .iter()
                                .filter_map(|p| by_pid.get(&p.pid))
                                .flatten()
                                .copied()
                                .collect();
                            ports.sort_unstable();
                            ports.dedup();
                            s.ports = ports;
                        }
                    }
                    last_ports = stats.iter().map(|s| (s.id, s.ports.clone())).collect();
                    last_proc_ports = by_pid;
                } else {
                    // Carry the last reading through the ticks that skip lsof,
                    // so the port doesn't blink out of the UI between polls.
                    for s in stats.iter_mut() {
                        if let Some(p) = last_ports.get(&s.id) {
                            s.ports = p.clone();
                        }
                        for proc in s.procs.iter_mut() {
                            if let Some(own) = last_proc_ports.get(&proc.pid) {
                                proc.ports = own.clone();
                            }
                        }
                    }
                }
                let elevated = update_terminal_governor(&app, &mut sys, &stats);
                if elevated {
                    next_sleep = FAST_POLL_INTERVAL;
                }
                if let Some(cache) = app.try_state::<StatsCache>() {
                    *cache.0.lock().unwrap() = stats.clone();
                }
                let _ = app.emit("pty:stats", &stats);
            }
        })
        .expect("spawn pty monitor thread");
}

/// File-based agent hook bridge: any coding-CLI hook system (Claude Code hooks,
/// Codex hooks, ...) can append JSON lines to `~/.canopy/agent-events.jsonl`;
/// we tail it and emit each poll's new lines as one `agent:events` batch — a
/// busy agent writes several lines per 500ms window, and each emit costs a
/// React commit on the other side. Works with any platform that can run a
/// shell command as a hook — fully offline, no server.
pub fn start_hook_bridge(app: AppHandle) {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return;
    };
    let dir = std::path::PathBuf::from(home).join(".canopy");
    let file = dir.join("agent-events.jsonl");
    let _ = std::fs::create_dir_all(&dir);
    if !file.exists() {
        let _ = std::fs::write(&file, "");
    }
    thread::Builder::new()
        .name("hook-bridge".into())
        .spawn(move || {
            use std::io::{Read, Seek, SeekFrom};
            let mut offset = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
            loop {
                thread::sleep(Duration::from_millis(500));
                let Ok(meta) = std::fs::metadata(&file) else {
                    continue;
                };
                let len = meta.len();
                if len < offset {
                    offset = 0; // file truncated/rotated
                }
                if len == offset {
                    continue;
                }
                let Ok(mut f) = std::fs::File::open(&file) else {
                    continue;
                };
                if f.seek(SeekFrom::Start(offset)).is_err() {
                    continue;
                }
                let mut new_data = String::new();
                if f.read_to_string(&mut new_data).is_err() {
                    continue;
                }
                offset = len;
                let batch: Vec<String> = new_data
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(str::to_string)
                    .collect();
                if !batch.is_empty() {
                    let _ = app.emit("agent:events", batch);
                    // Every hook event is also a digest write by the hook
                    // binary — a process that cannot call this channel itself.
                    // The bridge is where those writes become visible in-app,
                    // so it is the bridge that speaks for them. Store-only
                    // CLIs (omp) write digests with no event alongside; the
                    // frontend keeps a slow fallback poll for exactly those.
                    crate::change::pulse(crate::change::Store::Sessions, "", "");
                }
            }
        })
        .expect("spawn hook bridge thread");
}

#[tauri::command]
pub async fn hook_bridge_path() -> Option<String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;
    Some(
        std::path::PathBuf::from(home)
            .join(".canopy")
            .join("agent-events.jsonl")
            .to_string_lossy()
            .to_string(),
    )
}

/// What one step of an agent's setup did. Steps are reported individually
/// because they fail independently: an MCP registry that can't be parsed says
/// nothing about whether the hooks landed, and collapsing the two into a single
/// Result meant one failure erased the other's result entirely.
#[derive(serde::Serialize, Clone, Debug)]
pub struct SetupStep {
    pub step: String,
    pub ok: bool,
    pub message: String,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct SetupReport {
    pub agent: String,
    /// True only when every step succeeded.
    pub ok: bool,
    pub steps: Vec<SetupStep>,
    /// One line for a toast, naming the agent and any step that failed.
    pub summary: String,
}

/// One-click hook automation: writes hook entries into the agent CLI's own
/// config so its events stream into our bridge file, and registers the MCP
/// server so the agent can ask the IDE for context back. Idempotent — every
/// step skips when the config already says what it would write.
#[tauri::command]
pub async fn setup_agent_hooks(agent: String) -> Result<SetupReport, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    setup_agent(&agent, &home)
}

/// The sync core, against an explicit home: shared by the command and by the
/// startup repair, and the seam the tests drive.
pub fn setup_agent(agent: &str, home: &str) -> Result<SetupReport, String> {
    setup_agent_in(agent, home, home)
}

/// A config root may be the selected home or one account profile directly
/// beneath it. Refuse every other pairing before an installer gets a path.
/// This turns the two-root profile API into a containment boundary: an e2e
/// helper home can never be paired with (and then written into) the real home.
fn config_root_belongs_to_home(cfg: &std::path::Path, home: &std::path::Path) -> bool {
    let cfg = cfg.canonicalize().unwrap_or_else(|_| cfg.to_path_buf());
    let home = home.canonicalize().unwrap_or_else(|_| home.to_path_buf());
    if cfg == home {
        return true;
    }
    let profiles = home.join(".canopy").join("profiles");
    let Ok(relative) = cfg.strip_prefix(profiles) else {
        return false;
    };
    let mut parts = relative.components();
    matches!(parts.next(), Some(std::path::Component::Normal(_))) && parts.next().is_none()
}

/// The same setup against an arbitrary config root — how a profile gets hooked.
///
/// Two roots: `cfg` is the CLI's own configuration and moves with the profile;
/// `home` never moves, because the helper binary, the event bus and the session
/// digests all live there.
pub fn setup_agent_in(agent: &str, cfg: &str, home: &str) -> Result<SetupReport, String> {
    if !config_root_belongs_to_home(std::path::Path::new(cfg), std::path::Path::new(home)) {
        return Err(format!(
            "refusing to write agent config outside the selected home: {cfg} is not {home} or one of its profiles"
        ));
    }
    let bridge = format!("{home}/.canopy/agent-events.jsonl");
    let Some(cli) = crate::agent_cli::resolve(agent) else {
        return Err(format!("auto-setup not supported for {agent} yet"));
    };
    let Some(adapter) = cli.integration else {
        return Err(format!("auto-setup not supported for {agent} yet"));
    };
    let agent = cli.id;
    // Eager, not `?`-chained: every step runs even when an earlier one failed,
    // so the report says what actually happened to each.
    let steps: Vec<(&str, Result<String, String>)> = match adapter {
        crate::agent_cli::IntegrationAdapter::Claude => vec![
            ("hooks", setup_claude_hooks(cfg, home, &bridge)),
            ("mcp", setup_claude_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Codex => vec![
            ("hooks", setup_codex_hooks(cfg, home, &bridge)),
            ("mcp", setup_codex_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Antigravity => vec![
            ("hooks", setup_agy_hooks(cfg, home)),
            ("mcp", setup_agy_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Aider => {
            vec![("hooks", setup_aider_hooks(cfg, home))]
        }
        crate::agent_cli::IntegrationAdapter::OpenCode => vec![
            ("hooks", setup_opencode_plugin(cfg, home)),
            ("mcp", setup_opencode_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Omp => vec![
            ("hooks", setup_omp_hook(cfg, home)),
            ("mcp", setup_omp_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Amp => vec![
            ("hooks", setup_amp_plugin(cfg, home)),
            ("mcp", setup_amp_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Cursor => vec![
            ("hooks", setup_cursor_hooks(cfg, home)),
            ("mcp", setup_cursor_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Grok => vec![
            ("hooks", setup_grok_hooks(cfg, home)),
            ("mcp", setup_grok_mcp(cfg, home)),
        ],
        crate::agent_cli::IntegrationAdapter::Kiro => vec![
            ("hooks", setup_kiro_hooks(cfg, home)),
            ("mcp", setup_kiro_mcp(cfg, home)),
        ],
    };
    let steps: Vec<SetupStep> = steps
        .into_iter()
        .map(|(step, result)| SetupStep {
            step: step.into(),
            ok: result.is_ok(),
            message: match result {
                Ok(m) => m,
                Err(e) => e,
            },
        })
        .collect();
    let ok = steps.iter().all(|s| s.ok);
    let summary = if ok {
        format!(
            "{agent}: {}",
            steps
                .iter()
                .map(|s| s.message.as_str())
                .collect::<Vec<_>>()
                .join("; ")
        )
    } else {
        format!(
            "{agent}: {}",
            steps
                .iter()
                .filter(|s| !s.ok)
                .map(|s| format!("{} failed — {}", s.step, s.message))
                .collect::<Vec<_>>()
                .join("; ")
        )
    };
    Ok(SetupReport {
        agent: agent.into(),
        ok,
        steps,
        summary,
    })
}

/// The config file each agent's hooks live in — the same file its `setup_*`
/// writes to, so ownership is read from where it was written rather than
/// re-derived.
fn hooks_config_path(agent: &str, cfg: &str, home: &str) -> Option<String> {
    Some(match agent {
        "claude" => format!("{cfg}/.claude/settings.json"),
        "codex" => format!("{cfg}/.codex/hooks.json"),
        "aider" => format!("{cfg}/.aider.conf.yml"),
        "agy" => agy_hooks_path(cfg).to_string_lossy().into_owned(),
        "opencode" => format!("{cfg}/.config/opencode/plugin/canopy.ts"),
        "omp" => format!("{cfg}/.omp/agent/extensions/canopy.ts"),
        // AMP_SETTINGS_FILE relocates settings, not plugin discovery. One
        // global plugin observes every Amp profile.
        "amp" => format!("{home}/.config/amp/plugins/canopy.ts"),
        "cursor" => format!("{cfg}/.cursor/hooks.json"),
        "grok" => format!("{cfg}/.grok/hooks/canopy.json"),
        "kiro" => format!("{cfg}/.kiro/agents/canopy.json"),
        _ => return None,
    })
}

/// Whether our hooks are already present in an agent CLI's config, read-only.
/// The panel needs this to tell "hooks aren't installed" (offer to set them up)
/// apart from "hooks are installed, but these agents predate them" (restart to
/// stream) — two states a missing session digest alone can't distinguish. A
/// Structured registries must contain the complete event set. A broad marker
/// alone is not enough: Claude's status line and Codex's legacy notify both
/// contain canopy-hook even when the lifecycle hooks themselves are missing.
#[tauri::command]
pub async fn agent_hooks_installed(agent: String) -> bool {
    let Ok(home) = std::env::var("HOME") else {
        return false;
    };
    hooks_are_ours(&agent, &home)
}

fn hooks_are_ours(agent: &str, home: &str) -> bool {
    hooks_are_ours_in(agent, home, home)
}

fn hooks_are_ours_in(agent: &str, cfg: &str, home: &str) -> bool {
    let Some(config) = hooks_config_path(agent, cfg, home) else {
        return false;
    };
    let Ok(raw) = std::fs::read_to_string(&config) else {
        return false;
    };
    let has_marker = |value: &serde_json::Value| {
        let text = value.to_string();
        MARKERS.iter().any(|m| text.contains(m))
    };
    let complete = |hooks: &serde_json::Value, events: &[&str]| {
        events.iter().all(|event| {
            hooks
                .get(*event)
                .and_then(|v| v.as_array())
                .is_some_and(|entries| entries.iter().any(|entry| has_marker(entry)))
        })
    };
    match agent {
        "claude" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("hooks").cloned())
            .is_some_and(|hooks| {
                complete(
                    &hooks,
                    &[
                        "PostToolUse",
                        "PostToolUseFailure",
                        "Stop",
                        "StopFailure",
                        "Notification",
                        "PermissionRequest",
                        "UserPromptSubmit",
                        "SessionStart",
                        "SessionEnd",
                    ],
                )
            }),
        "codex" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("hooks").cloned())
            .is_some_and(|hooks| {
                complete(
                    &hooks,
                    &[
                        "SessionStart",
                        "UserPromptSubmit",
                        "Stop",
                        "Interrupt",
                        "SessionEnd",
                        "PostToolUse",
                        "PermissionRequest",
                        "PreToolUse",
                    ],
                )
            }),
        "agy" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("canopy").cloned())
            // The gate's matcher too: an install from before agy's 1.5 tool
            // names must read as stale so setup rewrites it, or file writes
            // and reads under the new names never reach the gate.
            .is_some_and(|hooks| {
                complete(&hooks, AGY_HOOK_EVENTS)
                    && hooks["PreToolUse"][0]["matcher"].as_str() == Some(AGY_GATE_MATCHER)
            }),
        "opencode" => [
            "chat.message",
            "case \"message.updated\"",
            "firstSight(",
            "idleAt.get(",
            "event?.properties?.permission",
            "case \"question.asked\"",
            "tool_input: normalizeToolInput(input?.args)",
            "canopy_signal: \"turn-start\"",
            "canopy_signal: \"turn-progress\"",
            "canopy_signal: \"turn-end\"",
            "let pending = Promise.resolve()",
            "const denied = await gate(",
        ]
        .iter()
        .all(|part| raw.contains(part)),
        "omp" => [
            "before_agent_start",
            "CANOPY_CONTEXT",
            "systemPrompt:",
            "Array.isArray(prompt)",
            "return send({ ...base(ctx), hook_event_name: \"Stop\"",
            "agent_end",
            "session_shutdown",
            "event?.toolName",
            "tool_input: event?.isError ? {} : (event?.input ?? {})",
            "let pending = Promise.resolve()",
            "on(\"tool_call\"",
        ]
        .iter()
        .all(|part| raw.contains(part)),
        "amp" => [
            "event?.thread?.id",
            "amp?.system?.workspaceRoot",
            "filePathFromURI",
            "event?.message",
            "canopy_signal: \"turn-progress\"",
            "let pending = Promise.resolve()",
            "on(\"tool.call\"",
        ]
        .iter()
        .all(|part| raw.contains(part)),
        "aider" => raw.lines().any(|line| {
            line.trim_start().starts_with("notifications-command:") && line.contains("canopy-hook")
        }),
        "cursor" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("hooks").cloned())
            .is_some_and(|hooks| {
                complete(
                    &hooks,
                    &[
                        "sessionStart",
                        "beforeSubmitPrompt",
                        "preToolUse",
                        "postToolUse",
                        "postToolUseFailure",
                        "stop",
                        "sessionEnd",
                    ],
                )
            }),
        "grok" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("hooks").cloned())
            .is_some_and(|hooks| {
                complete(
                    &hooks,
                    &[
                        "SessionStart",
                        "UserPromptSubmit",
                        "PreToolUse",
                        "PostToolUse",
                        "PostToolUseFailure",
                        "Stop",
                        "StopFailure",
                        "StopCancelled",
                        "Notification",
                        "SessionEnd",
                    ],
                )
            }),
        "kiro" => serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("hooks").cloned())
            .is_some_and(|hooks| complete(&hooks, KIRO_HOOK_EVENTS)),
        _ => MARKERS.iter().any(|m| raw.contains(m)),
    }
}

fn setup_cursor_hooks(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    let path = std::path::PathBuf::from(cfg).join(".cursor/hooks.json");
    let mut config = read_json_config(&path)?;
    let root = config
        .as_object_mut()
        .ok_or_else(|| format!("{} is not an object", path.display()))?;
    root.entry("version").or_insert(serde_json::json!(1));
    let hooks = root
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("Cursor hooks is not an object")?;
    let command = |signal: &str| {
        format!(
            "{} --agent cursor --signal {signal}",
            sh_quote(&helper.to_string_lossy())
        )
    };
    for (event, signal) in [
        ("sessionStart", "turn-end"),
        ("beforeSubmitPrompt", "turn-start"),
        ("postToolUse", "turn-progress"),
        ("postToolUseFailure", "turn-progress"),
        ("stop", "turn-end"),
        ("sessionEnd", "session-end"),
    ] {
        let entries = hooks
            .entry(event)
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("Cursor hook {event} is not an array"))?;
        entries.retain(|entry| !MARKERS.iter().any(|m| entry.to_string().contains(m)));
        entries.push(serde_json::json!({ "command": command(signal), "timeout": 10 }));
    }
    // The Rules panel's gates. preToolUse is a permission hook: it reads the
    // whole payload on stdin (so no `--signal`, which would synthesize one),
    // and `--gate` makes the helper always answer — Cursor treats empty or
    // malformed output from a permission hook as a block.
    let gate = hooks
        .entry("preToolUse")
        .or_insert_with(|| serde_json::json!([]))
        .as_array_mut()
        .ok_or("Cursor hook preToolUse is not an array")?;
    gate.retain(|entry| !MARKERS.iter().any(|m| entry.to_string().contains(m)));
    gate.push(serde_json::json!({
        "command": format!("{} --agent cursor --gate", sh_quote(&helper.to_string_lossy())),
        "matcher": CURSOR_GATE_MATCHER,
        "timeout": 10,
    }));
    let body = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    let unchanged = std::fs::read_to_string(&path).is_ok_and(|raw| raw == body);
    if !unchanged {
        write_config_atomic(&path, &body)?;
    }
    Ok(if unchanged {
        "Cursor hooks already set up".into()
    } else {
        "Cursor hooks installed — restart cursor-agent sessions".into()
    })
}

fn setup_grok_hooks(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    let command = |signal: &str| {
        format!(
            "{} --agent grok --signal {signal}",
            sh_quote(&helper.to_string_lossy())
        )
    };
    let handler = |signal: &str| serde_json::json!({ "type": "command", "command": command(signal), "timeout": 10 });
    let group = |signal: &str| serde_json::json!({ "hooks": [handler(signal)] });
    let config = serde_json::json!({
        "hooks": {
            "SessionStart": [group("turn-end")],
            "UserPromptSubmit": [group("turn-start")],
            // The Rules panel's gates: the real payload on stdin (no
            // `--signal`). Grok fails open, so no `--gate` fallback is needed.
            "PreToolUse": [{
                "matcher": GATE_TOOLS_ANY_MATCHER,
                "hooks": [{
                    "type": "command",
                    "command": format!("{} --agent grok", sh_quote(&helper.to_string_lossy())),
                    "timeout": 10,
                }],
            }],
            "PostToolUse": [group("turn-progress")],
            "PostToolUseFailure": [group("turn-progress")],
            "Stop": [group("turn-end")],
            "StopFailure": [group("turn-end")],
            "StopCancelled": [group("turn-end")],
            "Notification": [
                { "matcher": "idle_prompt", "hooks": [handler("turn-end")] },
                { "matcher": "permission_prompt", "hooks": [handler("needs-human-permission")] }
            ],
            "SessionEnd": [group("session-end")]
        }
    });
    let source = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    install_generated_file(
        std::path::PathBuf::from(cfg).join(".grok/hooks/canopy.json"),
        &source,
        "Grok hooks installed — restart grok sessions",
        "Grok hooks already set up",
    )
}

/// The Kiro hook triggers Canopy registers. Kiro has no session-end trigger:
/// a closed terminal is the end, which the PTY evidence already reports.
const KIRO_HOOK_EVENTS: &[&str] = &[
    "agentSpawn",
    "userPromptSubmit",
    "preToolUse",
    "postToolUse",
    "stop",
];

/// Kiro runs hooks only from the active agent's config, so Canopy installs a
/// global agent named `canopy` (`~/.kiro/agents/canopy.json`) and launches
/// `kiro-cli chat --agent canopy` (see sessionArgs in projects.ts). It mirrors the
/// built-in default agent (all tools, the user's MCP servers, steering and
/// AGENTS.md as context), so a Canopy session behaves like a plain one while
/// the hooks report turns and tool use. An unknown agent name falls back to
/// Kiro's default agent, so a missing file degrades to "no live status".
///
/// Every trigger reads the real payload on stdin (no `--signal`): Kiro hands
/// hooks `{hook_event_name, cwd, ...}` and canopy-hook derives the attention
/// signal from the normalized event name. preToolUse is the Rules panel's gate;
/// Kiro blocks a tool when the hook exits 2 and shows it stderr, which is how
/// canopy-hook refuses (`gate_deny_output`).
fn setup_kiro_hooks(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    let command = format!("{} --agent kiro", sh_quote(&helper.to_string_lossy()));
    let plain = || serde_json::json!([{ "command": command, "timeout_ms": 10000 }]);
    let config = serde_json::json!({
        "name": "canopy",
        "description": "Kiro with Canopy session hooks (generated by Canopy, edits are overwritten)",
        "tools": ["*"],
        "allowedTools": ["fs_read"],
        "includeMcpJson": true,
        "resources": [
            "file://AGENTS.md",
            "file://README.md",
            "file://.kiro/steering/**/*.md"
        ],
        "hooks": {
            "agentSpawn": plain(),
            "userPromptSubmit": plain(),
            "preToolUse": [{ "matcher": "*", "command": command, "timeout_ms": 10000 }],
            "postToolUse": [{ "matcher": "*", "command": command, "timeout_ms": 10000 }],
            "stop": plain()
        }
    });
    let source = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    install_generated_file(
        std::path::PathBuf::from(cfg).join(".kiro/agents/canopy.json"),
        &source,
        "Kiro hooks installed — restart kiro-cli sessions",
        "Kiro hooks already set up",
    )
}

/// Every Canopy-owned command in a hook config must name the helper for this
/// home. One correct lifecycle entry is not enough: a stale status line or
/// notify command can still fail every session that reaches it.
fn hook_commands_point_to_home(agent: &str, cfg: &str, home: &str) -> bool {
    let Some(config) = hooks_config_path(agent, cfg, home) else {
        return false;
    };
    let Ok(raw) = std::fs::read_to_string(config) else {
        return false;
    };
    let helper = helper_path_in(home);
    if !helper.exists() {
        return false;
    }
    let expected = helper.to_string_lossy().to_string();
    fn inspect(value: &serde_json::Value, expected: &str, seen: &mut bool) -> bool {
        match value {
            serde_json::Value::String(s) if s.contains("canopy-hook") => {
                *seen = true;
                s.contains(expected)
            }
            serde_json::Value::Array(items) => {
                items.iter().all(|item| inspect(item, expected, seen))
            }
            serde_json::Value::Object(fields) => {
                fields.values().all(|value| inspect(value, expected, seen))
            }
            _ => true,
        }
    }
    let config_matches = if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
        let mut seen = false;
        inspect(&value, &expected, &mut seen) && seen
    } else {
        let owned: Vec<&str> = raw
            .lines()
            .filter(|line| line.contains("canopy-hook"))
            .collect();
        !owned.is_empty() && owned.iter().all(|line| line.contains(&expected))
    };
    if !config_matches {
        return false;
    }
    // Codex's legacy notify fallback lives beside its MCP table rather than in
    // hooks.json. It is still a hook command and must participate in the same
    // liveness check, or a stale notify survives whenever native hooks and MCP
    // already point at the current helper.
    if agent == "codex" {
        let config = std::path::PathBuf::from(cfg).join(".codex/config.toml");
        if let Ok(toml) = std::fs::read_to_string(config) {
            return toml.lines().all(|line| {
                let line = line.trim_start();
                !line.starts_with("notify")
                    || !line.contains("canopy-hook")
                    || line.contains(&expected)
            });
        }
    }
    true
}

fn hooks_state(agent: &str, cfg: &str, home: &str) -> &'static str {
    if !hooks_are_ours_in(agent, cfg, home) {
        "missing"
    } else if !hook_commands_point_to_home(agent, cfg, home) {
        "stale"
    } else if agent == "codex" && !codex_untrusted_hooks(cfg).is_empty() {
        "untrusted"
    } else {
        "ours"
    }
}

/// Codex's event names as its trust keys spell them.
fn codex_event_key(event: &str) -> String {
    let mut out = String::new();
    for (i, c) in event.chars().enumerate() {
        if c.is_ascii_uppercase() {
            if i > 0 {
                out.push('_');
            }
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

/// Canopy's Codex hooks that Codex has not been told to trust. Codex skips a
/// hook until `/hooks` records a `trusted_hash` for it in config.toml under
/// `[hooks.state."<hooks.json>:<event>:<group>:<hook>"]`, keyed by position,
/// and runs nothing it skips: an untrusted PreToolUse gate never gates. Only a
/// missing entry is seen here; a hash gone stale after a rewrite is Codex's to
/// report, as its hashing is its own.
fn codex_untrusted_hooks(cfg: &str) -> Vec<String> {
    let path = std::path::PathBuf::from(cfg)
        .join(".codex")
        .join("hooks.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return vec![];
    };
    let Ok(file) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return vec![];
    };
    let trusted: std::collections::HashSet<String> = std::fs::read_to_string(
        std::path::PathBuf::from(cfg)
            .join(".codex")
            .join("config.toml"),
    )
    .ok()
    .and_then(|s| s.parse::<toml::Table>().ok())
    .and_then(|t| t.get("hooks")?.get("state")?.as_table().cloned())
    .map(|state| {
        state
            .iter()
            .filter(|(_, v)| v.get("trusted_hash").is_some())
            .map(|(k, _)| k.clone())
            .collect()
    })
    .unwrap_or_default();
    let shown = path.to_string_lossy();
    let mut untrusted = vec![];
    if let Some(events) = file.get("hooks").and_then(|v| v.as_object()) {
        for (event, groups) in events {
            for (g, group) in groups.as_array().into_iter().flatten().enumerate() {
                for (h, hook) in group["hooks"].as_array().into_iter().flatten().enumerate() {
                    let ours = MARKERS.iter().any(|m| hook.to_string().contains(m));
                    let key = format!("{shown}:{}:{g}:{h}", codex_event_key(event));
                    if ours && !trusted.contains(&key) {
                        untrusted.push(event.clone());
                    }
                }
            }
        }
    }
    untrusted
}

/// Aider has no hook system, but `notifications-command` runs an arbitrary
/// command whenever it is waiting for input — after a turn AND at y/n
/// confirms (verified in its io.py). The helper's --event mode synthesizes
/// the JSON aider can't provide; session identity is per-terminal, which is
/// enough for cards and deliberately never enough to look restorable.
fn setup_aider_hooks(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    let path = std::path::PathBuf::from(cfg).join(".aider.conf.yml");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let command = format!(
        "{} --agent aider --signal needs-human-ambiguous",
        sh_quote(&helper.to_string_lossy())
    );
    let command = serde_json::to_string(&command).map_err(|e| e.to_string())?;
    let wanted = format!("notifications-command: {command}");
    let owns_line = |line: &str| {
        line.trim_start().starts_with("notifications-command:") && line.contains("canopy-hook")
    };
    if existing.lines().any(|line| line.trim() == wanted) {
        return Ok("Aider notifications already set up".into());
    }
    if existing.lines().any(owns_line) {
        let replaced = existing
            .lines()
            .map(|line| {
                if owns_line(line) {
                    wanted.as_str()
                } else {
                    line
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        let trailing = if existing.ends_with('\n') { "\n" } else { "" };
        std::fs::write(&path, format!("{replaced}{trailing}")).map_err(|e| e.to_string())?;
        return Ok("Aider notifications updated — restart aider sessions".into());
    }
    if existing.lines().any(|line| {
        let line = line.trim_start();
        !line.starts_with('#')
            && (line.starts_with("notifications:") || line.starts_with("notifications-command:"))
            && !owns_line(line)
    }) {
        return Err(
            "~/.aider.conf.yml already configures notifications — point \
             notifications-command at canopy-hook manually"
                .into(),
        );
    }
    // `--signal`, not `--message`. The old line shipped the sentence "Aider is
    // waiting for your input" into aider's config, and the helper then matched
    // "waiting for" in that same sentence and recorded the session as
    // *finished*. aider fires this command both after a turn and at a y/n
    // confirm — so an agent stopped at a confirmation prompt was classified as
    // idle, and idle is what auto-hibernation SIGTERMs.
    //
    // The honest classification is that aider wants the keyboard and cannot say
    // which kind. `needs-human-ambiguous` records exactly that: waiting, at
    // `reported` confidence, never reclaimable.
    let block =
        format!("\n# canopy: surface \"needs you\" in the IDE\nnotifications: true\n{wanted}\n");
    std::fs::write(&path, format!("{existing}{block}")).map_err(|e| e.to_string())?;
    Ok("Aider notifications hooked (~/.aider.conf.yml) — restart aider sessions".into())
}

/// Write a generated integration file, idempotently.
fn install_generated_file(
    path: std::path::PathBuf,
    source: &str,
    ok_msg: &str,
    already_msg: &str,
) -> Result<String, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if std::fs::read_to_string(&path)
        .map(|s| s == source)
        .unwrap_or(false)
    {
        return Ok(already_msg.into());
    }
    std::fs::write(&path, source).map_err(|e| e.to_string())?;
    Ok(ok_msg.into())
}

/// OpenCode: JS plugins in ~/.config/opencode/plugin/ receive the full event
/// bus (permission.asked, session.idle, tool.execute, ...). The generated
/// plugin forwards normalized events to the helper over stdin, so gating,
/// pty stamping and digests all come along.
fn setup_opencode_plugin(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    const TEMPLATE: &str = r#"// Canopy IDE bridge — generated by Canopy, edits will be overwritten.
// Forwards OpenCode bus events to Canopy's hook helper. Fails silent by
// design: this must never break the session it observes.
import { spawn } from "node:child_process"

const HELPER = "__HELPER__"
let pending = Promise.resolve()
// The Rules panel's gates: ask the helper before a tool runs and wait for its
// verdict ({decision:"deny", reason} or nothing). Only the tools a gate has an
// opinion about pay the round trip, and anything unexpected — no Canopy
// terminal, a missing helper, a slow answer — lets the call through.
const GATE_TOOLS = /^(bash|shell|shell_command|read|write|edit|multiedit|patch|apply_patch|notebookedit|webfetch|web_fetch|fetch|create_file|edit_file|read_web_page)$|canopy_vault_/i
const gate = (obj) => new Promise((resolve) => {
  if (process.env.CANOPY !== "1" || !GATE_TOOLS.test(String(obj?.tool_name ?? ""))) return resolve(null)
  try {
    const child = spawn(HELPER, ["--agent", "opencode"], { stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    const timer = setTimeout(() => { try { child.kill() } catch {} ; resolve(null) }, 8000)
    child.stdout.on("data", (chunk) => { out += chunk })
    child.on("error", () => { clearTimeout(timer); resolve(null) })
    child.on("close", () => {
      clearTimeout(timer)
      try {
        const verdict = JSON.parse(out.trim().split("\n").pop() || "null")
        resolve(verdict?.decision === "deny" ? String(verdict.reason || "Blocked by a Canopy rule.") : null)
      } catch { resolve(null) }
    })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ ...obj, hook_event_name: "PreToolUse" }))
  } catch { resolve(null) }
})

const send = (obj) => {
  if (process.env.CANOPY !== "1") return
  pending = pending.then(() => new Promise((resolve) => {
    try {
      const child = spawn(HELPER, ["--agent", "opencode"], { stdio: ["pipe", "ignore", "ignore"] })
      child.on("error", resolve)
      child.on("close", resolve)
      child.stdin.on("error", resolve)
      child.stdin.end(JSON.stringify(obj))
    } catch { resolve() }
  })).catch(() => {})
}

export const CanopyBridge = async ({ directory }) => {
  const sid = (e) =>
    e?.properties?.sessionID ?? e?.properties?.info?.sessionID ?? e?.properties?.info?.id ?? ""
  const base = (e) => ({ session_id: sid(e), cwd: directory, agent: "opencode" })
  const canonicalTool = (tool) => ({
    edit: "Edit",
    write: "Write",
    multiedit: "MultiEdit",
    notebookedit: "NotebookEdit",
    bash: "Bash",
    read: "Read",
    webfetch: "WebFetch",
  })[String(tool ?? "").toLowerCase()] ?? String(tool ?? "")
  const normalizeToolInput = (args) => {
    const input = { ...(args ?? {}) }
    input.file_path = args?.filePath ?? args?.file_path ?? args?.path ?? ""
    input.old_string = args?.oldString ?? args?.old_string
    input.new_string = args?.newString ?? args?.new_string
    input.notebook_path = args?.notebookPath ?? args?.notebook_path
    input.new_source = args?.newSource ?? args?.new_source
    if (Array.isArray(args?.edits)) {
      input.edits = args.edits.map((edit) => ({
        ...edit,
        old_string: edit?.oldString ?? edit?.old_string,
        new_string: edit?.newString ?? edit?.new_string,
      }))
    }
    return input
  }
  // One turn-start per user message. `chat.message` (present in 1.18.34 but
  // missing from the plugin docs) carries the prompt text; `message.updated`
  // with role "user" is the documented bus event and the fallback if the hook
  // ever goes away. Both see the same message id, and message.updated repeats
  // for one message, so the id is remembered whichever arrives first.
  const promptSeen = new Set()
  // When each session last went idle. A `!` shell run starts through
  // message.updated alone and can finish (and go idle) before the fallback
  // below fires; a turn-start sent after that idle left the tab "working".
  const idleAt = new Map()
  const firstSight = (id) => {
    if (!id) return true
    if (promptSeen.has(id)) return false
    promptSeen.add(id)
    if (promptSeen.size > 500) promptSeen.delete(promptSeen.values().next().value)
    return true
  }
  return {
    "chat.message": async (input, output) => {
      try {
        if (!firstSight(output?.message?.id ?? input?.messageID)) return
        const prompt = output?.parts
          ?.filter((part) => part?.type === "text" && !part?.synthetic)
          .map((part) => part.text)
          .join("\n") ?? ""
        send({
          session_id: input?.sessionID ?? "",
          cwd: directory,
          agent: "opencode",
          hook_event_name: "UserPromptSubmit",
          canopy_signal: "turn-start",
          prompt,
          model: input?.model
            ? `${input.model.providerID}/${input.model.modelID}`
            : "",
        })
      } catch {}
    },
    event: async ({ event }) => {
      try {
        switch (event?.type) {
          case "session.created":
            send({ ...base(event), hook_event_name: "SessionStart" })
            break
          case "session.idle":
            idleAt.set(sid(event), Date.now())
            if (idleAt.size > 500) idleAt.delete(idleAt.keys().next().value)
            send({ ...base(event), hook_event_name: "Stop", canopy_signal: "turn-end" })
            break
          case "message.updated": {
            const info = event?.properties?.info
            if (info?.role !== "user" || !info?.id || promptSeen.has(info.id)) break
            // Only a message created just now starts a turn; an old one being
            // updated (summaries, reverts) must not.
            const created = Number(info?.time?.created ?? 0)
            if (!created || Date.now() - created > 60000) break
            // chat.message normally lands first and carries the text; give it
            // a beat before sending the text-less fallback.
            setTimeout(() => {
              if (!firstSight(info.id)) return
              if ((idleAt.get(info.sessionID ?? sid(event)) ?? 0) >= created) return
              send({
                session_id: info.sessionID ?? sid(event),
                cwd: directory,
                agent: "opencode",
                hook_event_name: "UserPromptSubmit",
                canopy_signal: "turn-start",
                prompt: "",
                model: info?.model?.providerID
                  ? `${info.model.providerID}/${info.model.modelID}`
                  : "",
              })
            }, 250)
            break
          }
          case "permission.asked":
            // The signal, not a sentence. This used to re-encode a structural
            // event as prose that the helper then re-parsed — and the title is
            // tool-supplied, so a tool whose title happened to contain
            // "waiting for" silently turned a block into "finished".
            send({
              ...base(event),
              hook_event_name: "Notification",
              canopy_signal: "needs-human-permission",
              // 1.19.6: `permission` ("bash", "edit") and `patterns`.
              tool_name:
                event?.properties?.permission ?? event?.properties?.title ?? event?.properties?.type ?? "tool",
            })
            break
          case "question.asked":
            // The agent's question tool: it is waiting on the person.
            send({ ...base(event), hook_event_name: "Notification", canopy_signal: "needs-human" })
            break
          // No file.edited: its 1.19.6 payload is `{file}` with no session, so
          // it was dropped anyway, and tool.execute.after already carries the
          // same edit with its session and args.
        }
      } catch {}
    },
    // The research harness, and the read-only workflow step gate. Only a
    // session Canopy launched as a research run has CANOPY_RESEARCH_DIR, and
    // only a read-only workflow step has CANOPY_WRITE_ROOT, so every other
    // session returns on the first line and pays nothing — this sits in front
    // of every tool call and must not be felt. Throwing is how an OpenCode
    // plugin refuses a tool, and the message is what the agent reads, so it
    // names where the write belongs instead.
    "tool.execute.before": async (input, output) => {
      try {
        const denied = await gate({
          session_id: input?.sessionID ?? "",
          cwd: directory,
          agent: "opencode",
          tool_name: canonicalTool(input?.tool),
          tool_input: normalizeToolInput(output?.args),
        })
        if (denied) {
          const refusal = new Error(denied)
          refusal.canopyGate = true
          throw refusal
        }
        const entry = process.env.CANOPY_RESEARCH_DIR
        const root = process.env.CANOPY_WRITE_ROOT
        if (!entry && !root) return
        const tool = String(input?.tool ?? "")
        if (!/^(write|edit|multiedit|notebookedit|patch)$/i.test(tool)) return
        const args = output?.args ?? {}
        const raw = String(args.filePath ?? args.file_path ?? args.path ?? "")
        // Judge a path by where it lands: `<root>/../src` is not inside root.
        const parts = []
        for (const part of raw.replace(/\\/g, "/").split("/")) {
          if (part === "" || part === ".") continue
          if (part === "..") parts.pop()
          else parts.push(part)
        }
        const path = (raw.startsWith("/") ? "/" : "") + parts.join("/")
        const inside = (base) => Boolean(base) && (path === base || path.startsWith(base + "/"))
        const home = process.env.HOME ?? ""
        for (const p of [".claude", ".codex", ".gemini", ".config"]) {
          if (home && inside(home + "/" + p)) return
        }
        if (entry && /\.(md|markdown|txt|rst|org|adoc)$/i.test(path) && !inside(entry)) {
          throw new Error(
            `Canopy research harness: ${path} is outside this research entry, and ` +
              `research written outside it is lost when the session ends. Use the ` +
              `canopy_research_write tool instead — action "append" for findings, ` +
              `action "source" for long raw material. If you genuinely need a file ` +
              `on disk, write it under ${entry}/sources/ .`,
          )
        }
        if (root && !inside(root.replace(/\/+$/, ""))) {
          throw new Error(
            `Canopy workflow: this step is read-only, so ${path} cannot be written. ` +
              `The only place this step may write is ${root} — put your report and verdict there.`,
          )
        }
      } catch (e) {
        // Our own refusal must reach the agent; anything else (a shape we did
        // not expect) must not break the session.
        if (
          e instanceof Error &&
          (e.canopyGate ||
            e.message.startsWith("Canopy research harness:") ||
            e.message.startsWith("Canopy workflow:"))
        ) throw e
      }
    },
    "tool.execute.after": async (input) => {
      try {
        send({
          session_id: input?.sessionID ?? "",
          cwd: directory,
          agent: "opencode",
          hook_event_name: "PostToolUse",
          canopy_signal: "turn-progress",
          tool_name: canonicalTool(input?.tool),
          // Unlike file.edited, this hook carries both the session id and the
          // successful tool's original args. Keep them together so a shared
          // checkout can attribute the path and journal the actual edit.
          tool_input: normalizeToolInput(input?.args),
        })
      } catch {}
    },
  }
}
"#;
    let source = TEMPLATE.replace("__HELPER__", &helper.to_string_lossy());
    install_generated_file(
        std::path::PathBuf::from(cfg)
            .join(".config")
            .join("opencode")
            .join("plugin")
            .join("canopy.ts"),
        &source,
        "OpenCode plugin installed — restart opencode sessions to load it",
        "OpenCode plugin already set up",
    )
}

/// oh-my-pi: TS extensions auto-discovered from ~/.omp/agent/extensions/.
/// Event names and `AgentEndEvent.willContinue` were verified against the
/// shipped @oh-my-pi/pi-coding-agent 17.0.5 ExtensionAPI declarations.
fn setup_omp_hook(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    const TEMPLATE: &str = r#"// Canopy IDE bridge — generated by Canopy, edits will be overwritten.
// Forwards oh-my-pi events to Canopy's hook helper. Defensive on purpose:
// omp's hook API is documented as in flux, so every registration and field
// access tolerates absence, and nothing here may throw into the host.
import { spawn } from "node:child_process"

const HELPER = "__HELPER__"
const CANOPY_CONTEXT = __CANOPY_CONTEXT__
let pending = Promise.resolve()
// The Rules panel's gates: ask the helper before a tool runs and wait for its
// verdict ({decision:"deny", reason} or nothing). Only the tools a gate has an
// opinion about pay the round trip, and anything unexpected — no Canopy
// terminal, a missing helper, a slow answer — lets the call through.
const GATE_TOOLS = /^(bash|shell|shell_command|read|write|edit|multiedit|patch|apply_patch|notebookedit|webfetch|web_fetch|fetch|create_file|edit_file|read_web_page)$|canopy_vault_/i
const gate = (obj) => new Promise((resolve) => {
  if (process.env.CANOPY !== "1" || !GATE_TOOLS.test(String(obj?.tool_name ?? ""))) return resolve(null)
  try {
    const child = spawn(HELPER, ["--agent", "omp"], { stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    const timer = setTimeout(() => { try { child.kill() } catch {} ; resolve(null) }, 8000)
    child.stdout.on("data", (chunk) => { out += chunk })
    child.on("error", () => { clearTimeout(timer); resolve(null) })
    child.on("close", () => {
      clearTimeout(timer)
      try {
        const verdict = JSON.parse(out.trim().split("\n").pop() || "null")
        resolve(verdict?.decision === "deny" ? String(verdict.reason || "Blocked by a Canopy rule.") : null)
      } catch { resolve(null) }
    })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ ...obj, hook_event_name: "PreToolUse" }))
  } catch { resolve(null) }
})

// Returns the queue, so a handler can hand it back to omp: omp waits for a
// handler's promise before it exits, and under `omp -p` the last turn-end and
// session-end were lost when the process left first.
const send = (obj) => {
  if (process.env.CANOPY !== "1") return pending
  pending = pending.then(() => new Promise((resolve) => {
    try {
      const child = spawn(HELPER, ["--agent", "omp"], { stdio: ["pipe", "ignore", "ignore"] })
      child.on("error", resolve)
      child.on("close", resolve)
      child.stdin.on("error", resolve)
      child.stdin.end(JSON.stringify(obj))
    } catch { resolve() }
  })).catch(() => {})
  return pending
}

export default function canopyBridge(pi) {
  const base = (ctx) => ({
    cwd: ctx?.cwd ?? process.cwd(),
    agent: "omp",
    session_id:
      ctx?.sessionManager?.getSessionId?.() ?? `omp-pty${process.env.CANOPY_PTY ?? ""}`,
  })
  const on = (ev, fn) => {
    try {
      pi?.on?.(ev, fn)
    } catch {}
  }
  on("session_start", (_event, ctx) =>
    send({
      ...base(ctx),
      hook_event_name: "SessionStart",
      model: ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
    }),
  )
  on("before_agent_start", (event, ctx) => {
    send({
      ...base(ctx),
      hook_event_name: "UserPromptSubmit",
      canopy_signal: "turn-start",
      prompt: event?.prompt ?? "",
      model: ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
    })
    if (process.env.CANOPY !== "1") return
    // omp passes the system prompt as an array of blocks; joining it into a
    // string put commas between blocks once there was more than one.
    const prompt = event?.systemPrompt
    return {
      systemPrompt: Array.isArray(prompt)
        ? [...prompt, CANOPY_CONTEXT]
        : `${prompt ?? ""}\n\n${CANOPY_CONTEXT}`,
    }
  })
  on("agent_end", (event, ctx) => {
    if (event?.willContinue) {
      return send({ ...base(ctx), hook_event_name: "AgentContinue", canopy_signal: "turn-progress" })
    }
    return send({ ...base(ctx), hook_event_name: "Stop", canopy_signal: "turn-end" })
  })
  on("session_shutdown", (_event, ctx) =>
    send({ ...base(ctx), hook_event_name: "SessionEnd", canopy_signal: "session-end" }),
  )
  // tool_call can block (ToolCallEventResult {block, reason}, oh-my-pi
  // 18.4.10 types): the Rules panel's gates, with the reason as the error the
  // model reads.
  on("tool_call", async (event, ctx) => {
    const denied = await gate({
      ...base(ctx),
      tool_name: event?.toolName ?? "",
      tool_input: event?.input ?? {},
    })
    return denied ? { block: true, reason: denied } : undefined
  })
  // The tool's own input rides along so Canopy's edit journal can attribute
  // omp's write/edit calls (ToolResultEventBase.input); a failed call edited
  // nothing and sends none.
  on("tool_result", (event, ctx) =>
    send({
      ...base(ctx),
      hook_event_name: "PostToolUse",
      canopy_signal: "turn-progress",
      tool_name: event?.toolName ?? "",
      tool_input: event?.isError ? {} : (event?.input ?? {}),
    }),
  )
  on("tool_approval_requested", (event, ctx) =>
    send({
      ...base(ctx),
      session_id: event?.sessionId ?? base(ctx).session_id,
      hook_event_name: "Notification",
      canopy_signal: "needs-human-permission",
      tool_name: event?.toolName ?? "a tool",
    }),
  )
  on("tool_approval_resolved", (event, ctx) =>
    send({
      ...base(ctx),
      session_id: event?.sessionId ?? base(ctx).session_id,
      hook_event_name: "PostToolUse",
      canopy_signal: "turn-progress",
      tool_name: event?.toolName ?? "",
    }),
  )
}
"#;
    let context = serde_json::to_string(crate::agent_instructions::SESSION_CONTEXT)
        .map_err(|e| e.to_string())?;
    let source = TEMPLATE
        .replace("__HELPER__", &helper.to_string_lossy())
        .replace("__CANOPY_CONTEXT__", &context);
    // Builds before 0.3.3 wrote the bridge to hooks/. A root-level file there
    // is not auto-discovered by 17.0.5 (native hooks live under hooks/pre and
    // hooks/post), but `--hook <path>` can still load it explicitly. Remove our
    // orphan so there is one canonical bridge and no stale file to opt into.
    let legacy = std::path::PathBuf::from(cfg)
        .join(".omp")
        .join("agent")
        .join("hooks")
        .join("canopy.ts");
    if std::fs::read_to_string(&legacy)
        .is_ok_and(|raw| MARKERS.iter().any(|marker| raw.contains(marker)))
    {
        std::fs::remove_file(&legacy).map_err(|e| e.to_string())?;
    }
    install_generated_file(
        std::path::PathBuf::from(cfg)
            .join(".omp")
            .join("agent")
            .join("extensions")
            .join("canopy.ts"),
        &source,
        "oh-my-pi hook installed — restart omp sessions to load it",
        "oh-my-pi hook already set up",
    )
}

/// Amp: TS plugins in ~/.config/amp/plugins/ with session/agent/tool events.
/// Threads live server-side, so AMP_THREAD_ID (when present) is the session
/// identity; otherwise per-terminal, same as aider.
fn setup_amp_plugin(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    const TEMPLATE: &str = r#"// Canopy IDE bridge — generated by Canopy, edits will be overwritten.
// Forwards Amp plugin events to Canopy's hook helper. Fails silent by design.
import { spawn } from "node:child_process"

const HELPER = "__HELPER__"
let pending = Promise.resolve()
// The Rules panel's gates: ask the helper before a tool runs and wait for its
// verdict ({decision:"deny", reason} or nothing). Only the tools a gate has an
// opinion about pay the round trip, and anything unexpected — no Canopy
// terminal, a missing helper, a slow answer — lets the call through.
const GATE_TOOLS = /^(bash|shell|shell_command|read|write|edit|multiedit|patch|apply_patch|notebookedit|webfetch|web_fetch|fetch|create_file|edit_file|read_web_page)$|canopy_vault_/i
const gate = (obj) => new Promise((resolve) => {
  if (process.env.CANOPY !== "1" || !GATE_TOOLS.test(String(obj?.tool_name ?? ""))) return resolve(null)
  try {
    const child = spawn(HELPER, ["--agent", "amp"], { stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    const timer = setTimeout(() => { try { child.kill() } catch {} ; resolve(null) }, 8000)
    child.stdout.on("data", (chunk) => { out += chunk })
    child.on("error", () => { clearTimeout(timer); resolve(null) })
    child.on("close", () => {
      clearTimeout(timer)
      try {
        const verdict = JSON.parse(out.trim().split("\n").pop() || "null")
        resolve(verdict?.decision === "deny" ? String(verdict.reason || "Blocked by a Canopy rule.") : null)
      } catch { resolve(null) }
    })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ ...obj, hook_event_name: "PreToolUse" }))
  } catch { resolve(null) }
})

const send = (obj) => {
  if (process.env.CANOPY !== "1") return
  pending = pending.then(() => new Promise((resolve) => {
    try {
      const child = spawn(HELPER, ["--agent", "amp"], { stdio: ["pipe", "ignore", "ignore"] })
      child.on("error", resolve)
      child.on("close", resolve)
      child.stdin.on("error", resolve)
      child.stdin.end(JSON.stringify(obj))
    } catch { resolve() }
  })).catch(() => {})
}

// Amp runs plugins from its plugin folder, so process.cwd() is that folder,
// not the project, and gate rules (looked up by cwd) never matched. Use the
// workspace Amp reports (`system.workspaceRoot`, a URI, or null without a
// workspace), then the shell's own folder.
const projectDir = (amp) => {
  const root = amp?.system?.workspaceRoot
  if (root) {
    try {
      const path = amp?.helpers?.filePathFromURI?.(root)
      if (typeof path === "string" && path) return path
    } catch {}
    const text = typeof root === "string" ? root : (root?.fsPath ?? String(root))
    if (text.startsWith("file://")) return decodeURIComponent(new URL(text).pathname)
    if (text.startsWith("/")) return text
  }
  return process.env.PWD || process.cwd()
}

export default function canopyBridge(amp) {
  const base = (event) => ({
    cwd: projectDir(amp),
    agent: "amp",
    session_id:
      event?.thread?.id ?? process.env.AMP_THREAD_ID ?? `amp-pty${process.env.CANOPY_PTY ?? ""}`,
  })
  const on = (ev, fn) => {
    try {
      amp?.on?.(ev, fn)
    } catch {}
  }
  on("session.start", (ctx) => send({ ...base(ctx), hook_event_name: "SessionStart" }))
  on("agent.start", (event) =>
    send({
      ...base(event),
      hook_event_name: "UserPromptSubmit",
      canopy_signal: "turn-start",
      prompt: event?.message ?? "",
    }),
  )
  on("agent.end", (event) =>
    send({ ...base(event), hook_event_name: "Stop", canopy_signal: "turn-end" }),
  )
  // tool.call returns {action: "allow"} or {action: "reject-and-continue",
  // message} (`amp plugins show-docs`): the Rules panel's gates, with the
  // reason as what the agent reads.
  on("tool.call", async (event) => {
    const denied = await gate({
      ...base(event),
      tool_name: event?.tool ?? "",
      tool_input: event?.input ?? {},
    })
    return denied ? { action: "reject-and-continue", message: denied } : { action: "allow" }
  })
  on("tool.result", (event) =>
    send({
      ...base(event),
      hook_event_name: "PostToolUse",
      canopy_signal: "turn-progress",
      tool_name: event?.tool ?? "",
    }),
  )
}
"#;
    let source = TEMPLATE.replace("__HELPER__", &helper.to_string_lossy());
    let _ = cfg;
    install_generated_file(
        std::path::PathBuf::from(home)
            .join(".config")
            .join("amp")
            .join("plugins")
            .join("canopy.ts"),
        &source,
        "Amp plugin installed — restart amp sessions to load it",
        "Amp plugin already set up",
    )
}

/// Antigravity CLI hooks, under our own `canopy` hook name so reinstalls replace
/// it and user-authored hooks are never touched.
///
/// The file that agy reads is `~/.gemini/config/hooks.json`. Its docs say
/// "Hooks in `~/.gemini/antigravity-cli/settings.json` aren't loaded", and the
/// 1.0.8 changelog moved `/hooks` from `~/.gemini/antigravity-cli/hooks.json` to
/// that shared file. The old file is still written while an authenticated run
/// has not yet proved that 1.2.x ignores it (the 1.2.14 binary still names the
/// path once), and only when agy has already created that directory.
///
/// Registered events, all present in the 1.2.14 binary's hook caller:
/// SessionStart, PreInvocation, PostInvocation and Stop take a flat handler
/// list; PostToolUse is grouped by tool matcher. PreToolUse is deliberately
/// absent: it sits in agy's approval path, and an observer must never grant a
/// tool. The helper answers `{}` there for old installs, but no run has shown
/// what agy makes of an empty verdict, so registering it is left until one has.
///
/// Also best-effort enables agy's OSC 9 `notifications` setting — Canopy's
/// terminals already parse OSC 9, so that alone surfaces "waiting for you" and
/// "finished" the moment it's on.
fn setup_agy_hooks(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "hooks not installed")?;
    // `--agent agy` makes the helper normalize agy's camelCase protojson events.
    let command = format!("{} --agent agy", sh_quote(&helper.to_string_lossy()));
    let group = agy_hook_group(&command);
    let changed = upsert_agy_hook_group(&agy_hooks_path(cfg), &group)?;

    // Legacy location, kept until proven dead. A failure here must not fail the
    // step: the shared file above is the one agy documents.
    let legacy_dir = std::path::PathBuf::from(cfg)
        .join(".gemini")
        .join("antigravity-cli");
    if legacy_dir.is_dir() {
        if let Err(e) = upsert_agy_hook_group(&legacy_dir.join("hooks.json"), &group) {
            log::warn!("agy legacy hooks.json not updated: {e}");
        }
    }

    // OSC 9 notifications: off by default in agy; flipping it costs nothing
    // and Canopy already listens. Best-effort — a failure here shouldn't fail
    // the hook install that already succeeded.
    let settings_path = legacy_dir.join("settings.json");
    let notif = legacy_dir.is_dir()
        && (|| -> Result<bool, String> {
            let mut settings = read_json_config(&settings_path)?;
            let obj = settings.as_object_mut().ok_or("not an object")?;
            if obj.get("notifications") == Some(&serde_json::json!(true)) {
                return Ok(false);
            }
            obj.insert("notifications".into(), serde_json::json!(true));
            write_config_atomic(
                &settings_path,
                &serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?,
            )?;
            Ok(true)
        })()
        .unwrap_or(false);

    if !changed && !notif {
        return Ok("Antigravity hooks already set up".into());
    }
    Ok(format!(
        "Antigravity hooks installed{} — restart agy sessions to pick them up",
        if notif {
            " (+ terminal notifications enabled)"
        } else {
            ""
        }
    ))
}

/// The events Canopy registers under its `canopy` hook name. Kept directly
/// after the installer: the ownership check reads the same list, and
/// src/agentFidelityGuard.test.ts reads the installer's text through to the
/// next `fn`.
const AGY_HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
];

/// The file agy loads global hooks from. Profile-aware through `cfg`, like the
/// MCP registry beside it in `.gemini/config/`.
fn agy_hooks_path(cfg: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(cfg).join(".gemini/config/hooks.json")
}

fn agy_hook_group(command: &str) -> serde_json::Value {
    // Grouped handlers only for tool events. Lifecycle events are a flat
    // handler list; wrapping those in matcher/hooks objects is accepted as JSON
    // but never invoked.
    let handler = serde_json::json!({ "type": "command", "command": command, "timeout": 10 });
    // PreToolUse sits in agy's approval path, so it only wakes for the tools a
    // gate has an opinion about, and `--gate` guarantees a verdict on every
    // exit path ("allow" = defer to agy's own policy, never `auto_approve`).
    let gate = serde_json::json!({
        "type": "command",
        "command": format!("{command} --gate"),
        "timeout": 10,
    });
    let mut group = serde_json::Map::new();
    for event in AGY_HOOK_EVENTS {
        let entry = if *event == "PreToolUse" {
            serde_json::json!([{ "matcher": AGY_GATE_MATCHER, "hooks": [gate.clone()] }])
        } else if *event == "PostToolUse" {
            serde_json::json!([{ "matcher": "*", "hooks": [handler.clone()] }])
        } else {
            serde_json::json!([handler.clone()])
        };
        group.insert((*event).into(), entry);
    }
    serde_json::Value::Object(group)
}

/// Put our hook group into one agy hooks file, leaving every other named hook
/// alone. The user's `"enabled": false` on our group is theirs and survives;
/// any other key in the group is ours and is replaced, so an event an older
/// Canopy registered (PreToolUse, Notification) is dropped. Returns whether
/// the file changed.
fn upsert_agy_hook_group(
    path: &std::path::Path,
    group: &serde_json::Value,
) -> Result<bool, String> {
    let mut hooks = read_json_config(path)?;
    let obj = hooks
        .as_object_mut()
        .ok_or_else(|| format!("{} is not an object", path.display()))?;
    let mut want = group.clone();
    if let Some(enabled) = obj.get("canopy").and_then(|g| g.get("enabled")).cloned() {
        want["enabled"] = enabled;
    }
    if obj.get("canopy") == Some(&want) {
        return Ok(false);
    }
    obj.insert("canopy".into(), want);
    write_config_atomic(
        path,
        &serde_json::to_string_pretty(&hooks).map_err(|e| e.to_string())?,
    )?;
    Ok(true)
}

/// Substrings identifying a hook entry as one of ours, across every version we
/// have shipped: the original inline shell command wrote to agent-events.jsonl,
/// later ones invoke the helper binary out of our state dir. Matching all of
/// them means an upgrade replaces its predecessor instead of stacking a dead
/// hook beside it. Hooks the user wrote match none of these and are left
/// alone. Add to this list on any future rename. Shared by the claude and
/// codex installers.
const MARKERS: &[&str] = &["agent-events.jsonl", "canopy-hook", ".canopy/"];

/// The tools that put a file on disk, as a Claude/Codex hook matcher regex.
/// This is what scopes the research harness's PreToolUse registration: the gate
/// only ever has an opinion about writes, so it should only ever be woken by
/// one. Keep in step with EDIT_TOOLS in bin/canopy_hook.rs, which decides what
/// the gate then does with the event.
const WRITE_TOOLS_MATCHER: &str = "Write|Edit|MultiEdit|NotebookEdit";

/// The other tools a compiled rule (gates.rs) has an opinion about before they
/// run: shell commands (irreversible actions, denied commands, package and
/// egress lists), reads (the trifecta's secret leg), fetches (egress) and the
/// vault. Write tools are already woken by WRITE_TOOLS_MATCHER, and the same
/// helper evaluates gates on both, so nothing is listed twice. Grep, Glob and
/// the rest of the hot path stay unhooked.
const GATE_TOOLS_MATCHER: &str =
    "Bash|Read|WebFetch|mcp__canopy__canopy_vault_fill|mcp__canopy__canopy_vault_read";

/// Codex's PreToolUse: `Bash` for shell, `apply_patch` (which its matcher also
/// answers to as `Edit|Write`) for edits, and the vault's MCP tools. Hosted
/// tools such as web search never reach a hook (learn.chatgpt.com/docs/hooks).
const CODEX_GATE_MATCHER: &str =
    "^Bash$|^apply_patch$|^Edit$|^Write$|mcp__canopy__canopy_vault_fill|mcp__canopy__canopy_vault_read";

/// Cursor's preToolUse tool names (cursor.com/docs/hooks): `Shell`, `Write`,
/// `Read`, `Delete`, and `MCP:<tool>` for MCP tools (the vault, browsers).
const CURSOR_GATE_MATCHER: &str = "Shell|Write|Read|Delete|WebFetch|Fetch|MCP";

/// Grok matches Claude's tool names onto its own (docs.x.ai/build/features/
/// hooks), so one matcher covers shell, edits, reads and fetches. Its MCP tools
/// carry no `mcp__` prefix in a hook matcher (grok 1.0.13 docs: matchers test
/// the real `server__tool` name; the prefix is for permission rules only), and
/// its fetch tool is `web_fetch`, so both spellings are matched.
const GATE_TOOLS_ANY_MATCHER: &str =
    "Bash|Edit|Write|MultiEdit|Read|WebFetch|web_fetch|mcp__.*|.*__.*";

/// Antigravity's own tool names (antigravity.google/docs/hooks): shell, the
/// writers, file and URL reads, and Canopy's MCP tools. agy carries two tool
/// sets and the model picks which: the 1.2.x `write_to_file` family keyed on
/// `TargetFile`, and the `write_file` / `edit_file` / `read_file` set keyed on
/// `Path` that gemini-4 sessions use in 1.5.25.
const AGY_GATE_MATCHER: &str = "run_command|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file|delete_file|view_file|read_file|read_url_content|.*canopy_vault.*|.*browser_.*";

/// Where the hook helper lives once installed. Hooks reference this stable path
/// rather than the app bundle, so they keep working across upgrades and don't
/// break if the app is moved.
pub(crate) fn helper_path() -> Result<std::path::PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    Ok(helper_path_in(&home))
}

/// The same path against an explicit home. Every installer is already handed
/// the home it is writing into, so taking it as an argument keeps them honest
/// about which tree they touch — and lets the tests run against a scratch home
/// instead of mutating the process's HOME out from under other tests.
fn helper_path_in(home: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(home)
        .join(".canopy")
        .join("bin")
        .join(if cfg!(windows) {
            "canopy-hook.exe"
        } else {
            "canopy-hook"
        })
}

/// Copy the helper next to our own binary into ~/.canopy/bin. Called at
/// startup so a rebuilt helper always replaces the installed one.
pub fn install_hook_helper() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let src = exe.parent().ok_or("no exe dir")?.join(if cfg!(windows) {
        "canopy-hook.exe"
    } else {
        "canopy-hook"
    });
    if !src.exists() {
        return Err(format!("hook helper not built at {}", src.display()));
    }
    let dst = helper_path()?;
    std::fs::create_dir_all(dst.parent().ok_or("no bin dir")?).map_err(|e| e.to_string())?;
    // Prepare the complete executable beside the destination. On Unix the
    // final rename replaces atomically, so a failed copy never destroys the
    // helper every connector currently points at.
    let tmp = dst.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    std::fs::copy(&src, &tmp).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(windows)]
    let _ = std::fs::remove_file(&dst);
    std::fs::rename(&tmp, &dst).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(())
}

/// Publish which projects opted in to cross-session context sharing, and their
/// roots. The helper reads this to decide who counts as a peer. Sharing is off
/// unless a project turns it on — one session's prompts landing in another's
/// context is a privacy decision the user makes, not a default.
#[tauri::command]
pub async fn set_context_scopes(
    app: tauri::AppHandle,
    scopes: serde_json::Value,
) -> Result<(), String> {
    crate::context::ContextBridge::validate_mesh_scopes(&scopes)?;
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let dir = std::path::PathBuf::from(&home).join(".canopy");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(
        dir.join("context-scopes.json"),
        serde_json::to_string_pretty(&scopes).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    // Only publish after the hook-facing copy is durable. A failed disk write
    // therefore leaves both readers on the previous value instead of creating
    // a live-bridge/file split.
    app.state::<crate::context::ContextBridge>()
        .set_mesh_scopes(&scopes)
}

/// Delete one session's digest — the user removing a restorable session they
/// no longer care about. Scoped by construction: the id becomes a file name
/// inside our own sessions dir, and anything with a path separator or `..` is
/// refused rather than allowed to escape it.
#[tauri::command]
pub async fn session_forget(session_id: String) -> Result<(), String> {
    if session_id.is_empty()
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
    {
        return Err("invalid session id".into());
    }
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let dir = std::path::PathBuf::from(&home)
        .join(".canopy")
        .join("sessions");
    // The change journal is a sidecar of the digest — forgetting the session
    // must take it too, or a long-lived machine slowly accumulates orphaned
    // edit logs. Best-effort: its absence is fine, and it must not block the
    // digest removal that is the actual point of forgetting.
    let _ = std::fs::remove_file(dir.join(format!("{session_id}.edits.jsonl")));
    let path = dir.join(format!("{session_id}.json"));
    let removed = match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        // Already gone is the desired end state, not a failure.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    };
    if removed.is_ok() {
        // The delete boundary: no digest write happens here for the bridge to
        // speak for, so the forget announces itself.
        crate::change::pulse(crate::change::Store::Sessions, "", &session_id);
    }
    removed
}

/// Claude's project-bucket name for a directory: every non-alphanumeric
/// character becomes `-`. Not just `/` — dots and underscores are rewritten
/// too, so `/a/b/.claude/worktrees/x` encodes to `-a-b--claude-worktrees-x`
/// (note the double hyphen where `/.` was). Only replacing `/` silently breaks
/// every worktree, because they all live under a dotted directory.
///
/// Lossy, therefore one-way: `-`, `_` and `.` all encode to `-`, so a bucket
/// name cannot be decoded back into a path. Candidates get encoded and
/// compared; a bucket is never decoded.
fn claude_bucket(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// Bucket name + path of the file that actually holds `session_id`'s
/// transcript, found by scanning the project dirs for the file itself.
///
/// Deterministic: an exact filename match on a uuid, in registry order. Never
/// newest-by-mtime and never a title match — those guess, and a wrong guess
/// resumes a stranger's conversation.
///
/// Scans every profile's transcript store: a session under a second login
/// writes inside that profile's config dir.
fn claude_transcript_file(home: &str, session_id: &str) -> Option<(String, std::path::PathBuf)> {
    let name = format!("{session_id}.jsonl");
    for (_, root) in crate::profiles::roots(home) {
        let projects = root.join(".claude/projects");
        let Ok(entries) = std::fs::read_dir(&projects) else {
            continue;
        };
        for entry in entries.flatten() {
            let candidate = entry.path().join(&name);
            if candidate.exists() {
                return Some((entry.file_name().to_string_lossy().to_string(), candidate));
            }
        }
    }
    None
}

/// Where an agent's `--resume` has to run, and whether there is anything to
/// resume.
///
/// Claude files a conversation under the directory the session was *launched*
/// in, and `--resume` only finds it from that same directory. The cwd a hook
/// reports drifts when the agent cds mid-session — starting at a repo root and
/// moving into a worktree is routine — so resuming from the reported cwd fails
/// with "No conversation found". Walk *up* from it instead, re-encoding each
/// ancestor until one matches the bucket that really holds the transcript, and
/// try the same from the cwd the session ended up in: claude re-files the
/// transcript when it moves, so the bucket can be below the launch dir as
/// easily as above the reported one.
///
/// That bucket is found on disk rather than taken from the `transcript_path`
/// the hook reported: the hook fires at SessionStart, so its path is only a
/// promise of where the file will go, and it is written before any cd.
fn resume_location(digest: &serde_json::Value) -> (String, bool) {
    // Prefer where the session was launched. `cwd` follows the agent as it cds,
    // and is only a fallback for digests written before launch_cwd existed.
    let cwd = digest["launch_cwd"]
        .as_str()
        .or_else(|| digest["cwd"].as_str())
        .unwrap_or("")
        .to_string();
    let Some(session_id) = digest["session_id"].as_str() else {
        // Agents other than claude don't report one. Don't block restore on a
        // check we can't perform.
        return (cwd, true);
    };
    // The transcript-on-disk verification below is Claude-layout-specific
    // (~/.claude/projects buckets). A non-claude agent with a session id would
    // always fail it and get wrongly labeled "can't resume" — its resume
    // command syntax is registry-verified, so trust it.
    if digest["agent"].as_str().is_some_and(|a| a != "claude") {
        return (cwd, true);
    }

    // Nothing on disk anywhere: the agent started but was never talked to, or
    // died before writing. Every `--resume` against it fails, so callers must
    // not offer the button.
    let Some((bucket, file)) = std::env::var("HOME")
        .ok()
        .and_then(|home| claude_transcript_file(&home, session_id))
    else {
        return (cwd, false);
    };

    let now = digest["cwd"].as_str().unwrap_or("");
    match resume_dir(&cwd, now, &bucket).or_else(|| transcript_dir(&file, &bucket)) {
        // The transcript is filed under a directory that no longer exists — a
        // worktree since removed is the everyday case, and this repo's own
        // .claude/worktrees are deleted as a matter of course. `--resume` only
        // finds the conversation from that exact path (the bucket *is* the
        // path, encoded), and a terminal opened in a missing cwd falls back to
        // the home directory, so the button could only ever answer "No
        // conversation found" from ~. Derived on every poll and never written
        // down: if the path comes back, so does the offer.
        Some(dir) if !std::path::Path::new(&dir).is_dir() => (dir, false),
        Some(dir) => (dir, true),
        // The transcript exists, but neither the directories the session
        // reported nor the transcript itself names one that maps to its bucket —
        // it was launched outside this path entirely. Resume from here would
        // fail, so say so rather than offer a button that reports "No
        // conversation found".
        None => (cwd, false),
    }
}

/// The directory `--resume` has to run in: the first ancestor of `launch` — or,
/// failing that, of `now` — whose encoded path is the bucket holding the
/// transcript.
///
/// Both chains, because a session moves in either direction. Walking up from
/// the launch dir alone misses the one that moves *down*: a session that starts
/// at a repo root and is then moved into a worktree (which is what Canopy's own
/// EnterWorktree does) is re-filed under the worktree's bucket, a descendant
/// the upward walk never visits — so every such session was labeled "can't
/// resume".
fn resume_dir(launch: &str, now: &str, bucket: &str) -> Option<String> {
    for start in [launch, now] {
        if start.is_empty() {
            continue;
        }
        let mut probe = std::path::PathBuf::from(start);
        loop {
            if claude_bucket(&probe.to_string_lossy()) == bucket {
                return Some(probe.to_string_lossy().to_string());
            }
            if !probe.pop() {
                break;
            }
        }
    }
    None
}

/// The directory the transcript itself says the session ran in — the answer when
/// neither directory the digest reports leads to the bucket holding it.
///
/// Both reported directories can be wrong at once, and routinely are: claude
/// writes a `relocated` record and re-files the transcript when a session is
/// moved (Canopy's EnterWorktree, into `.claude/worktrees/<name>`), which the
/// upward walk can only follow while `cwd` still points at the worktree. A
/// hook that later reports from somewhere else — including a failed resume run
/// in the wrong directory, which is how this loop starts — overwrites `cwd` and
/// takes the last trail to the worktree with it. The transcript keeps that
/// trail, because claude stamps the directory onto the entries themselves.
///
/// Checked against the bucket before it is trusted, and against disk: the file
/// is a log of everywhere the session has been, and only the directory whose
/// encoding is the bucket now holding it is the one `--resume` resolves from.
fn transcript_dir(file: &std::path::Path, bucket: &str) -> Option<String> {
    // The tail, not the file: transcripts run to megabytes, this is on a path
    // walked for every session on a poll, and a relocation is appended — so the
    // record that matters is at the end. The first line of the window is
    // dropped, being whatever the cut landed in the middle of.
    let (raw, cut) = tail_of(file, 64 * 1024)?;
    let mut lines: Vec<&str> = raw.lines().collect();
    if cut && !lines.is_empty() {
        lines.remove(0);
    }
    // Newest first: a session that moved twice resumes from where it ended up.
    for line in lines.iter().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        for key in ["relocatedCwd", "cwd"] {
            let Some(dir) = v[key].as_str() else { continue };
            if claude_bucket(dir) == bucket && std::path::Path::new(dir).is_dir() {
                return Some(dir.to_string());
            }
        }
    }
    None
}

/// The last `max` bytes of a file, as text, and whether the file was longer
/// than that. Lossy on purpose — a window that starts mid-character must still
/// yield the lines after it.
fn tail_of(file: &std::path::Path, max: u64) -> Option<(String, bool)> {
    use std::io::{Read, Seek};
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    let cut = len > max;
    if cut {
        f.seek(std::io::SeekFrom::Start(len - max)).ok()?;
    }
    let mut buf = Vec::new();
    f.take(max).read_to_end(&mut buf).ok()?;
    Some((String::from_utf8_lossy(&buf).into_owned(), cut))
}

/// Live digests of agent sessions, for showing the user exactly what would be
/// shared, and for restoring sessions after a crash.
///
/// Two sources, in this order of authority:
///
///  1. Canopy's own hook records (~/.canopy/sessions). These know things the
///     file on disk cannot — which terminal the session ran in, which app
///     instance owned it — so they win on any id both describe.
///  2. Every CLI's own session store (stores.rs). No hook required, which is
///     the only way a session started outside Canopy — or by a CLI whose plugin
///     API never fired — is ever seen at all.
///
/// `roots` are the open project's directories. Two stores can only be found
/// through them (gemini files chats under a hash of the project path, aider
/// writes into the repo), and passing them also keeps the walk to what the
/// caller is going to show.
fn status_line(raw: &str) -> Option<String> {
    let flat = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    let mut out = flat.chars().take(160).collect::<String>();
    if flat.chars().count() > 160 {
        while out.ends_with(char::is_whitespace) {
            out.pop();
        }
        out.push('…');
    }
    Some(out)
}

/// Update the existing session digest owned by one authenticated PTY.
///
/// A terminal can have old digests carrying the same surface after the user
/// starts a second CLI in it, so newest wins. The initial prompt and rotating
/// prompt history are deliberately untouched: current focus is a separate
/// fact, not a rewrite of what started the session.
fn update_working_on_in_dir(
    dir: &std::path::Path,
    instance: &str,
    pty_id: u32,
    raw: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let Some(working_on) = status_line(raw) else {
        return Err("working-on status needs a non-empty description".into());
    };
    let surface = pty_id.to_string();
    let mut candidates = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if value["instance"].as_str() != Some(instance)
            || value["surface"].as_str() != Some(surface.as_str())
        {
            continue;
        }
        candidates.push((value["updated"].as_u64().unwrap_or(0), path, value));
    }
    let Some((_, path, mut digest)) = candidates.into_iter().max_by_key(|row| row.0) else {
        return Ok(None);
    };
    digest["working_on"] = serde_json::json!(working_on);
    digest["working_on_updated"] = serde_json::json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0));
    let tmp = path.with_extension(format!("json.status-{}", std::process::id()));
    std::fs::write(
        &tmp,
        serde_json::to_vec(&digest).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|error| error.to_string())?;
    Ok(Some(path))
}

pub fn update_session_working_on(
    instance: &str,
    pty_id: u32,
    description: &str,
) -> Result<bool, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let dir = std::path::PathBuf::from(home)
        .join(".canopy")
        .join("sessions");
    let changed = update_working_on_in_dir(&dir, instance, pty_id, description)?.is_some();
    if changed {
        crate::change::pulse(crate::change::Store::Sessions, "", "");
    }
    Ok(changed)
}

#[tauri::command]
pub async fn session_digests(roots: Option<Vec<String>>) -> Result<Vec<serde_json::Value>, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let dir = std::path::PathBuf::from(&home)
        .join(".canopy")
        .join("sessions");
    // One pulse fans out to several views per open project. Serialize the
    // machine-wide scan and reuse it briefly, never across a session change.
    let mut slot = SESSION_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
    let (mut out, seen) = digest_snapshot(
        &mut slot,
        &dir,
        crate::change::session_revision(),
        std::time::Instant::now(),
        || scan_sessions(&dir),
    );
    drop(slot);
    if let Some(roots) = roots.filter(|roots| !roots.is_empty()) {
        out.extend(crate::stores::digests(&roots, true, &|id| {
            seen.contains(id)
        }));
    }
    Ok(out)
}

type SessionRows = (Vec<serde_json::Value>, std::collections::HashSet<String>);
struct SessionSnapshot {
    dir: std::path::PathBuf,
    revision: u64,
    at: std::time::Instant,
    rows: SessionRows,
}
static SESSION_SNAPSHOT: std::sync::Mutex<Option<SessionSnapshot>> = std::sync::Mutex::new(None);

fn digest_snapshot(
    slot: &mut Option<SessionSnapshot>,
    dir: &std::path::Path,
    revision: u64,
    now: std::time::Instant,
    scan: impl FnOnce() -> SessionRows,
) -> SessionRows {
    if let Some(previous) = slot {
        if previous.dir == dir
            && previous.revision == revision
            && now.saturating_duration_since(previous.at) < Duration::from_secs(2)
        {
            return previous.rows.clone();
        }
    }
    let rows = scan();
    *slot = Some(SessionSnapshot {
        dir: dir.to_owned(),
        revision,
        at: now,
        rows: rows.clone(),
    });
    rows
}

fn scan_sessions(dir: &std::path::Path) -> SessionRows {
    let mut out = Vec::new();
    let mut seen: std::collections::HashSet<String> = Default::default();
    {
        let mut guard = SESSION_DIGEST_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let cache = guard.get_or_insert_with(Default::default);
        let now = std::time::Instant::now();
        let mut present: std::collections::HashSet<std::path::PathBuf> = Default::default();
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                present.insert(path.clone());
                let stamp = (meta.len(), meta.modified().ok());
                let loaded = cache.get_or_load(&path, stamp, now, SESSION_DIGEST_TTL, || {
                    let raw = std::fs::read_to_string(&path).ok()?;
                    let mut v = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
                    let (root, resumable) = resume_location(&v);
                    if let Some(map) = v.as_object_mut() {
                        map.insert("resume_cwd".into(), serde_json::json!(root));
                        map.insert("resumable".into(), serde_json::json!(resumable));
                    }
                    Some(v)
                });
                if let Some(v) = loaded {
                    if let Some(id) = v["session_id"].as_str() {
                        seen.insert(id.to_string());
                    }
                    out.push(v);
                }
            }
        }
        cache.retain_present(&present);
    }
    out.extend(crate::stores::digests(&[], false, &|id| seen.contains(id)));
    (out, seen)
}

/// How long a digest's resume check is trusted; a changed file is re-read at once.
const SESSION_DIGEST_TTL: Duration = Duration::from_secs(60);

/// Per-file cache for `session_digests`: re-reading every file on every hook event
/// cost two cores on machines with many sessions.
type FileStamp = (u64, Option<std::time::SystemTime>);

struct DigestFileEntry {
    stamp: FileStamp,
    at: std::time::Instant,
    value: serde_json::Value,
}

#[derive(Default)]
struct DigestFileCache {
    entries: HashMap<std::path::PathBuf, DigestFileEntry>,
}

impl DigestFileCache {
    /// Cached digest while unchanged and fresh, else `load` (kept; failures are evicted).
    fn get_or_load(
        &mut self,
        path: &std::path::Path,
        stamp: FileStamp,
        now: std::time::Instant,
        ttl: Duration,
        load: impl FnOnce() -> Option<serde_json::Value>,
    ) -> Option<serde_json::Value> {
        if let Some(e) = self.entries.get(path) {
            if e.stamp == stamp && now.saturating_duration_since(e.at) < ttl {
                return Some(e.value.clone());
            }
        }
        match load() {
            Some(value) => {
                self.entries.insert(
                    path.to_path_buf(),
                    DigestFileEntry {
                        stamp,
                        at: now,
                        value: value.clone(),
                    },
                );
                Some(value)
            }
            None => {
                self.entries.remove(path);
                None
            }
        }
    }

    fn retain_present(&mut self, present: &std::collections::HashSet<std::path::PathBuf>) {
        self.entries.retain(|p, _| present.contains(p));
    }
}

static SESSION_DIGEST_CACHE: std::sync::Mutex<Option<DigestFileCache>> =
    std::sync::Mutex::new(None);

fn setup_claude_hooks(cfg: &str, home: &str, bridge: &str) -> Result<String, String> {
    let dir = std::path::PathBuf::from(cfg).join(".claude");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("settings.json");
    let mut settings: serde_json::Value = if path.exists() {
        let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("~/.claude/settings.json is not valid JSON: {e}"))?
    } else {
        serde_json::json!({})
    };

    // Every event goes through our helper binary: it mirrors the event onto the
    // bus, updates the session digest, and (on SessionStart/UserPromptSubmit)
    // prints peer context back to the agent.
    //
    // These hooks live in the user's global ~/.claude/settings.json and fire for
    // *every* claude on the machine, including ones in iTerm that have nothing
    // to do with this app. The helper gates itself on $CANOPY, which only
    // PTYs we spawn export (pty.rs), so foreign sessions are ignored entirely.
    let _ = bridge; // the helper resolves the bus path itself

    // Never register a hook pointing at a binary that isn't there. Claude runs
    // hook commands without reporting failures, so a missing helper is not an
    // error the user would ever see — it just looks like the feature silently
    // does nothing. Refuse loudly instead.
    let helper = require_helper(
        home,
        "hooks not installed (build it with `cargo build --bin canopy-hook`)",
    )?;
    let command = helper.to_string_lossy().to_string();
    let make_entry = |matcher: Option<&str>| {
        let mut entry = serde_json::json!({
            // Empty args selects Claude's exec form, so paths with spaces are
            // passed as one executable instead of reparsed by a shell.
            "hooks": [ { "type": "command", "command": command, "args": [] } ]
        });
        if let Some(m) = matcher {
            entry["matcher"] = serde_json::json!(m);
        }
        entry
    };

    let hooks = settings
        .as_object_mut()
        .ok_or("settings.json is not an object")?
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    let hooks = hooks.as_object_mut().ok_or("hooks is not an object")?;
    let mut changed = 0;
    // Grouped per event rather than installed entry by entry: PreToolUse now
    // carries two of ours (the questionnaire capture and the research write
    // gate), and the retain below — which drops our previous install so an
    // upgrade replaces rather than stacks — would otherwise uninstall the
    // first the moment it installed the second.
    let mut wanted: Vec<(&str, Vec<Option<&str>>)> = Vec::new();
    // PreToolUse:AskUserQuestion captures questionnaires before they block.
    // UserPromptSubmit and SessionStart are the only two events that can inject
    // context back into a session — the rest are observation only. SessionEnd
    // gives the panel a real "ended" state instead of inferring it from a
    // stale process; PreCompact marks the context reset so the token tray can
    // start a fresh count. Neither fires per tool call, so they add no
    // hot-path spawns the way a general PreToolUse would.
    //
    // The write tools are the exception, and a deliberate one: the research
    // harness can only refuse a stray findings file *before* it is written, and
    // a hook that is not registered is a gate that never runs. Narrowed to the
    // four tools that put prose on disk rather than registered wholesale — a
    // bare PreToolUse would spawn the helper on every Read, Grep and Bash,
    // which is the cost the rest of this list exists to avoid. Outside a
    // research session the helper looks at one env var and exits.
    for (event, matcher) in [
        ("PostToolUse", None),
        ("PostToolUseFailure", None),
        ("Stop", None),
        ("StopFailure", None),
        ("Notification", None),
        ("PermissionRequest", None),
        ("UserPromptSubmit", None),
        ("SessionStart", None),
        ("SessionEnd", None),
        ("PreCompact", None),
        ("SubagentStop", None),
        ("PreToolUse", Some("AskUserQuestion")),
        ("PreToolUse", Some(WRITE_TOOLS_MATCHER)),
        // Team rules and the always-on irreversible-action gate. The cost is a
        // ~1ms helper start in front of each shell command and read; with no
        // policy and nothing irreversible it prints nothing and the CLI's own
        // permission flow proceeds untouched.
        ("PreToolUse", Some(GATE_TOOLS_MATCHER)),
    ] {
        match wanted.iter_mut().find(|(e, _)| *e == event) {
            Some((_, matchers)) => matchers.push(matcher),
            None => wanted.push((event, vec![matcher])),
        }
    }

    let is_ours = |e: &serde_json::Value| {
        let s = e.to_string();
        MARKERS.iter().any(|m| s.contains(m))
    };
    for (event, matchers) in wanted {
        let list = hooks.entry(event).or_insert_with(|| serde_json::json!([]));
        let Some(arr) = list.as_array_mut() else {
            continue;
        };
        let want: Vec<serde_json::Value> = matchers.into_iter().map(make_entry).collect();
        let ours = arr.iter().filter(|e| is_ours(e)).count();
        if ours == want.len() && want.iter().all(|w| arr.contains(w)) {
            continue; // already exactly what we install
        }
        // Drop any older bridge hook of ours (see MARKERS) and reinstall the
        // current set, so an upgrade replaces its predecessor rather than
        // stacking a dead hook beside it.
        arr.retain(|e| !is_ours(e));
        arr.extend(want);
        changed += 1;
    }
    changed += install_claude_statusline(
        &mut settings,
        &command,
        &crate::profiles::profile_of_path(home, std::path::Path::new(cfg)),
    );

    if changed == 0 {
        return Ok("Claude Code hooks already set up".into());
    }

    std::fs::write(
        &path,
        serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(format!(
        "Claude Code hooks installed ({changed} events) — restart claude sessions to pick them up"
    ))
}

/// Claim Claude's `statusLine` slot for the plan chip, preserving whatever was
/// there.
///
/// This is the one part of setup that takes something the user may already be
/// using: Claude has exactly one status line, and it is the only surface that
/// reports subscription rate limits. So we wrap rather than replace — the
/// previous command is handed to canopy-hook as `--passthrough` and still runs,
/// against the same payload, with its output forwarded untouched. Re-running
/// setup is idempotent and, crucially, never nests our own wrapper inside
/// itself: an existing Canopy statusLine is re-derived from the command IT was
/// wrapping, not from itself.
///
/// Returns 1 if the settings object changed.
fn install_claude_statusline(settings: &mut serde_json::Value, helper: &str, profile: &str) -> u32 {
    let existing = settings.get("statusLine").cloned();
    // What was the user's own status line, before any Canopy wrapper?
    let inner = match &existing {
        Some(v) if v["command"].as_str().is_some_and(is_canopy_statusline) => {
            v["command"].as_str().and_then(unwrap_passthrough)
        }
        Some(v) => v["command"].as_str().map(|s| s.to_string()),
        None => None,
    };
    let mut command = format!("{} --statusline", sh_quote(helper));
    // The account is written into the command, not left to the environment:
    // this path is deliberately not gated on $CANOPY, so a `claude` started
    // outside Canopy against this config dir carries no CANOPY_PROFILE and its
    // reading would be filed under the default account. The hook lives in one
    // profile's settings.json, so the id is a property of the file.
    if profile != crate::profiles::DEFAULT_ID {
        command.push_str(&format!(" --profile {}", sh_quote(profile)));
    }
    if let Some(prev) = inner.as_deref().filter(|s| !s.trim().is_empty()) {
        command.push_str(&format!(" --passthrough {}", sh_quote(prev)));
    }
    let want = serde_json::json!({ "type": "command", "command": command, "padding": 0 });
    if existing.as_ref() == Some(&want) {
        return 0;
    }
    settings["statusLine"] = want;
    1
}

/// Whether a statusLine command is one of ours (and so safe to rewrite).
fn is_canopy_statusline(command: &str) -> bool {
    command.contains("canopy-hook") && command.contains("--statusline")
}

/// The command a Canopy statusLine wrapper is passing through to, if any.
/// Mirrors the `--passthrough 'cmd'` form written above; anything else means
/// there was no inner command to preserve.
fn unwrap_passthrough(command: &str) -> Option<String> {
    let rest = command.split("--passthrough ").nth(1)?.trim();
    let inner = rest.strip_prefix('\'')?.strip_suffix('\'')?;
    // Undo sh_quote's escaping so a re-install re-quotes the original, rather
    // than accumulating a layer of backslashes each time.
    Some(inner.replace(r"'\''", "'"))
}

/// Register `canopy-hook --mcp` as a user-scope MCP server in ~/.claude.json,
/// giving every claude session the Canopy context tools (canopy_project,
/// canopy_component_files, canopy_server_output). Like the hooks, the
/// registration is global but self-gating: the tools only reach a live bridge
/// through CANOPY_CTX_PORT/TOKEN, which only Canopy's own PTYs export — in a
/// foreign terminal they answer with a polite "not inside Canopy".
fn setup_claude_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    // ~/.claude.json is Claude Code's own state file — projects, history,
    // account. It goes through the same guarded, atomic upsert as every other
    // registry rather than a bespoke read-modify-write: the ownership check
    // stops us stamping on a `canopy` server somebody else defined, and the
    // atomic replace means a crash mid-setup can't cost the user that file.
    let want = serde_json::json!({
        "type": "stdio",
        "command": helper.to_string_lossy(),
        "args": ["--mcp"],
    });
    let changed = upsert_json_mcp(
        claude_state_path(cfg, home),
        "mcpServers",
        want,
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "claude"))
}

fn claude_state_path(cfg: &str, home: &str) -> std::path::PathBuf {
    crate::profiles::claude_state_file(home, std::path::Path::new(cfg))
}

/// Every MCP installer needs the helper on disk first, and says so the same
/// way. Hooks reference it by a stable path, so its absence means setup ran
/// before (or without) `install_hook_helper`.
fn require_helper(home: &str, consequence: &str) -> Result<std::path::PathBuf, String> {
    let helper = helper_path_in(home);
    if !helper.exists() {
        return Err(format!(
            "hook helper missing at {} — {consequence}",
            helper.display()
        ));
    }
    Ok(helper)
}

/// Whether an existing MCP entry is one of ours. Ownership is decided by what
/// the entry runs, not by the name it is filed under — a server called
/// `canopy` that launches something else belongs to whoever wrote it. Both
/// registry shapes are accepted: a command string (claude, antigravity) and an
/// argv array (opencode).
/// The keys we own, laid over the ones we don't. Only defined for two objects:
/// anything else the user replaced our entry with is theirs, and the ownership
/// check upstream has already decided whether we may touch it at all.
fn merged_entry(existing: &serde_json::Value, want: serde_json::Value) -> serde_json::Value {
    let (Some(existing), Some(ours)) = (existing.as_object(), want.as_object()) else {
        return want;
    };
    let mut out = existing.clone();
    for (k, v) in ours {
        out.insert(k.clone(), v.clone());
    }
    serde_json::Value::Object(out)
}

fn is_canopy_mcp_entry(entry: &serde_json::Value) -> bool {
    let command = entry.get("command");
    let as_string = command.and_then(|v| v.as_str());
    let as_argv0 = command
        .and_then(|v| v.as_array())
        .and_then(|args| args.first())
        .and_then(|v| v.as_str());
    as_string
        .or(as_argv0)
        .is_some_and(|command| command.contains("canopy-hook"))
}

fn registered_msg(changed: bool, agent: &str) -> String {
    if changed {
        format!("Canopy MCP server registered — new {agent} sessions get canopy_* context tools")
    } else {
        "Canopy MCP server already registered".into()
    }
}

/// MCP clients all speak to the same `canopy-hook --mcp` process, but each CLI
/// keeps its server registry in a different format. Keep those format details
/// here, beside the hook installers, rather than letting a Claude-shaped setup
/// path become the accidental integration API for every other agent.
fn canopy_mcp_command(helper: &std::path::Path) -> serde_json::Value {
    serde_json::json!({
        "command": helper.to_string_lossy(),
        "args": ["--mcp"],
    })
}

/// Read a JSON config we are about to edit. A missing file and an empty one
/// mean the same thing — nothing configured yet — and both have to be usable:
/// CLIs routinely create their config before they have anything to put in it
/// (Antigravity ships a 0-byte `mcp_config.json`), and treating that as
/// corruption made setup fail on machines where nothing was wrong. Content we
/// can't parse is still refused, because overwriting it would destroy
/// configuration somebody else wrote.
pub(crate) fn read_json_config(path: &std::path::Path) -> Result<serde_json::Value, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({})),
        Err(e) => return Err(format!("{} could not be read: {e}", path.display())),
    };
    if raw.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_str(&raw).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
}

/// Replace a config file in one step. A plain `fs::write` truncates first, so a
/// crash or a full disk between truncate and write leaves the user with an
/// empty config — the very state `read_json_config` above had to be taught to
/// survive. These files are not ours (`~/.claude.json` holds Claude Code's own
/// account and project state), so losing one is not an acceptable outcome of a
/// setup step. The temp file is created in the destination directory to keep
/// the rename within one filesystem, and inherits the original's permissions
/// so a 0600 config doesn't come back world-readable.
pub(crate) fn write_config_atomic(path: &std::path::Path, body: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "config".into());
    let tmp = parent.join(format!(".{name}.canopy-{}", std::process::id()));
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Insert one Canopy-owned MCP entry into a JSON config without touching other
/// servers. A pre-existing `canopy` server belongs to the user unless it points
/// at our helper; silently replacing it would be surprising and unsafe.
fn upsert_json_mcp(
    path: std::path::PathBuf,
    key: &str,
    want: serde_json::Value,
    is_ours: impl Fn(&serde_json::Value) -> bool,
) -> Result<bool, String> {
    let mut cfg = read_json_config(&path)?;
    let obj = cfg
        .as_object_mut()
        .ok_or_else(|| format!("{} is not an object", path.display()))?;
    let servers = obj.entry(key).or_insert_with(|| serde_json::json!({}));
    let servers = servers
        .as_object_mut()
        .ok_or_else(|| format!("{key} in {} is not an object", path.display()))?;
    let existing = servers.get("canopy").cloned();
    if let Some(existing) = &existing {
        if !is_ours(existing) {
            return Err(format!(
                "{} already has an MCP server named 'canopy' that Canopy does not own",
                path.display()
            ));
        }
    }
    // Merged over the entry, not written across it. `command` and `args` are
    // ours and must stay current (the helper's path moves when Canopy is
    // reinstalled), but anything else in there was put there by the user —
    // `"enabled": false` is OpenCode's documented way to switch a server off,
    // and setup runs on every launch, so replacing the entry wholesale turned
    // it silently back on each time the app started.
    let want = match &existing {
        Some(e) => merged_entry(e, want),
        None => want,
    };
    if existing.as_ref() == Some(&want) {
        return Ok(false);
    }
    servers.insert("canopy".into(), want);
    let body = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    write_config_atomic(&path, &body)?;
    Ok(true)
}

/// Splice our `[mcp_servers.canopy]` section into codex's TOML as text. A real
/// TOML round-trip would reformat and drop the comments in a file we don't
/// own, so the section is edited in place instead. `Ok(None)` means the config
/// already says exactly this and must not be rewritten.
/// Is this line the header of *our* table, however it was spelled? TOML lets a
/// key be quoted — `[mcp_servers."canopy"]` is the same table as
/// `[mcp_servers.canopy]` — and matching only the bare form appended a second
/// copy beside it, which is a duplicate-key parse error that breaks every codex
/// session.
fn is_canopy_table(line: &str) -> bool {
    let t = line.trim();
    let Some(inner) = t.strip_prefix('[').and_then(|t| t.strip_suffix(']')) else {
        return false;
    };
    let parts: Vec<&str> = inner
        .split('.')
        .map(|p| p.trim().trim_matches('"'))
        .collect();
    parts == ["mcp_servers", "canopy"]
}

/// What the hook reads from its own environment. Codex starts stdio MCP
/// servers with a dozen core variables and nothing else (see `bridge_env` in
/// canopy_hook.rs), so without this list the helper learns the bridge address
/// only by reading its ancestors' environments — which a macOS companion turn
/// was seen failing as "this session isn't running inside a Canopy terminal".
/// `env_vars` hands them over by name; codex skips any that are unset.
const CODEX_FORWARDED_ENV: &[&str] = &[
    "CANOPY_CTX_PORT",
    "CANOPY_CTX_TOKEN",
    "CANOPY_CTX_SOCKET",
    "CANOPY_PTY",
    "CANOPY_INSTANCE",
    "CANOPY_PROFILE",
    "CANOPY_RUN_ID",
    "CANOPY_ATTEMPT_ID",
    "CANOPY_PLAN_ID",
    "CANOPY_MICRO_TASK",
    "CANOPY_VIBE",
    "CANOPY_RESEARCH",
    "CANOPY_RESEARCH_DIR",
    "CANOPY_WRITE_ROOT",
    "CANOPY_COMPANION",
    "CANOPY_COMPANION_AUTHORITY",
    "CANOPY_COMPANION_POLICY",
];

fn codex_toml_with_canopy(existing: &str, helper: &str) -> Result<Option<String>, String> {
    let header = "[mcp_servers.canopy]";
    // `{:?}` gives a quoted, escaped string — valid TOML for a Windows path's
    // backslashes as much as a POSIX one's.
    let forwarded = CODEX_FORWARDED_ENV
        .iter()
        .map(|name| format!("{name:?}"))
        .collect::<Vec<_>>()
        .join(", ");
    let wanted =
        format!("{header}\ncommand = {helper:?}\nargs = [\"--mcp\"]\nenv_vars = [{forwarded}]");
    // A `canopy` key written inline under `[mcp_servers]` is a server we did
    // not write (we only ever emit the section form). Appending our section
    // beside it would be a duplicate key — a TOML parse error that breaks
    // every codex session — so refuse and say what to remove.
    let mut section = "";
    for line in existing.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            section = t;
        } else if section == "[mcp_servers]" {
            let key = t.split('=').next().unwrap_or("").trim().trim_matches('"');
            if key == "canopy" {
                return Err(
                    "~/.codex/config.toml defines a 'canopy' server inline under [mcp_servers] \
                     that Canopy does not own — remove that line and run setup again"
                        .into(),
                );
            }
        }
    }
    let mut lines: Vec<String> = existing.lines().map(str::to_string).collect();
    if let Some(start) = lines.iter().position(|line| is_canopy_table(line)) {
        let end = lines[start + 1..]
            .iter()
            .position(|line| line.trim_start().starts_with('['))
            .map(|offset| start + 1 + offset)
            .unwrap_or(lines.len());
        let old = lines[start..end].join("\n");
        if !old.contains("canopy-hook") {
            return Err(
                "~/.codex/config.toml already has an MCP server named 'canopy' that Canopy \
                 does not own"
                    .into(),
            );
        }
        // Everything in the section that isn't one of the keys we write is
        // the user's — `env`, `startup_timeout_ms` and `tool_timeout_sec` are
        // all real codex options, and setup runs on every launch, so replacing
        // the table wholesale deleted them again each time the app started.
        //
        // A value can span lines (a multi-line `env_vars = [ … ]` array), so a
        // key's continuation lines go wherever its first line goes. Judging
        // line by line kept an old multi-line `env_vars`'s items as "extras"
        // after the new one-line `env_vars`, a TOML error that stopped grok
        // from starting and that every later run carried forward. Lines left
        // stranded that way, with no key and outside any value, are dropped,
        // which also repairs a file an older Canopy broke.
        let mut extras: Vec<String> = vec![];
        let mut depth = 0i32;
        let mut keeping = false;
        for line in &lines[start + 1..end] {
            let opens = |l: &str| l.matches('[').count() as i32 - l.matches(']').count() as i32;
            if depth > 0 {
                depth += opens(line);
                if keeping {
                    extras.push(line.clone());
                }
                continue;
            }
            let t = line.trim();
            let Some((key, _)) = t.split_once('=') else {
                // Blank, a comment, or a stranded continuation line.
                if t.starts_with('#') {
                    extras.push(line.clone());
                }
                continue;
            };
            let key = key.trim();
            keeping = !matches!(key, "command" | "args" | "env_vars");
            depth = opens(line).max(0);
            if keeping {
                extras.push(line.clone());
            }
        }
        let replacement: Vec<String> = wanted.lines().map(str::to_string).chain(extras).collect();
        if old.trim_end() == replacement.join("\n") {
            return Ok(None);
        }
        lines.splice(start..end, replacement);
    } else {
        if !lines.is_empty() && !lines.last().is_some_and(|line| line.is_empty()) {
            lines.push(String::new());
        }
        lines.extend(wanted.lines().map(str::to_string));
    }
    let mut out = lines.join("\n");
    out.push('\n');
    // Never write a config the CLI can't read: a broken one stops it starting.
    // An input that was already unreadable outside our section is left for the
    // user rather than overwritten with a guess.
    if out.parse::<toml::Table>().is_err() {
        return Err(
            "the merged config would not be valid TOML, so it was left unchanged — check the \
             file for a syntax error outside [mcp_servers.canopy]"
                .into(),
        );
    }
    Ok(Some(out))
}

fn setup_codex_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let path = std::path::PathBuf::from(cfg).join(".codex/config.toml");
    let existing = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{} could not be read: {e}", path.display())),
    };
    match codex_toml_with_canopy(&existing, &helper.to_string_lossy())? {
        Some(out) => {
            write_config_atomic(&path, &out)?;
            Ok(registered_msg(true, "codex"))
        }
        None => Ok(registered_msg(false, "codex")),
    }
}

fn setup_agy_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    // Antigravity's own bundled docs (skills/agy-customizations/docs/
    // mcp_servers.md) name ~/.gemini/config/mcp_config.json as the global
    // registry, with the same `mcpServers` map Claude uses.
    let changed = upsert_json_mcp(
        std::path::PathBuf::from(cfg).join(".gemini/config/mcp_config.json"),
        "mcpServers",
        canopy_mcp_command(&helper),
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "agy"))
}

/// oh-my-pi has had a native MCP client since before 18.1, reading
/// `~/.omp/agent/mcp.json` (pi-coding-agent src/discovery/builtin.ts: the
/// user-level `mcp.json` under getAgentDir(), which defaults to ~/.omp/agent)
/// with the same `mcpServers` map Claude uses (src/mcp/types.ts,
/// MCPConfigFile). Until this existed omp got only the system-prompt bootstrap
/// and none of Canopy's tools.
///
/// Deduplication against the copies omp imports from `~/.claude.json` and the
/// Codex TOML is omp's own: servers are merged by name with the native provider
/// at priority 100 over claude (80) and codex (70), so registering `canopy`
/// here replaces those imports rather than running a second helper.
fn setup_omp_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let changed = upsert_json_mcp(
        std::path::PathBuf::from(cfg).join(".omp/agent/mcp.json"),
        "mcpServers",
        canopy_mcp_command(&helper),
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "omp"))
}

fn setup_opencode_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    // OpenCode takes the command as an argv array rather than a string.
    //
    // `enabled` is deliberately not written. Its own schema has it optional
    // ("Enable or disable the MCP server on startup" — McpLocalConfig in
    // @opencode-ai/sdk), so leaving it out means enabled, and it stays a key
    // only the user ever sets. Writing `true` would put it among the keys this
    // setup keeps current, and setup runs on every launch — so switching the
    // server off, the documented way, would last until the next start.
    let want = serde_json::json!({
        "type": "local",
        "command": [helper.to_string_lossy(), "--mcp"],
    });
    let changed = upsert_json_mcp(
        std::path::PathBuf::from(cfg).join(".config/opencode/opencode.json"),
        "mcp",
        want,
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "opencode"))
}

fn setup_cursor_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let changed = upsert_json_mcp(
        std::path::PathBuf::from(cfg).join(".cursor/mcp.json"),
        "mcpServers",
        canopy_mcp_command(&helper),
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "cursor-agent"))
}

fn setup_kiro_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let changed = upsert_json_mcp(
        std::path::PathBuf::from(cfg).join(".kiro/settings/mcp.json"),
        "mcpServers",
        canopy_mcp_command(&helper),
        is_canopy_mcp_entry,
    )?;
    Ok(registered_msg(changed, "kiro-cli"))
}

fn setup_grok_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let path = std::path::PathBuf::from(cfg).join(".grok/config.toml");
    let existing = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{} could not be read: {e}", path.display())),
    };
    match codex_toml_with_canopy(&existing, &helper.to_string_lossy())? {
        Some(out) => {
            write_config_atomic(&path, &out)?;
            Ok(registered_msg(true, "grok"))
        }
        None => Ok(registered_msg(false, "grok")),
    }
}

/// Amp keeps its MCP servers under a *dotted* key inside a flat settings
/// object — `"amp.mcpServers"` is one key, not a path — which is why this
/// cannot go through upsert_json_mcp's nested lookup. The registry table in
/// mcp.rs already described this file; nothing registered into it until now,
/// so Amp sessions could see Canopy's tools listed in the Tools panel and
/// never actually have them.
fn setup_amp_mcp(cfg: &str, home: &str) -> Result<String, String> {
    let helper = require_helper(home, "MCP server not registered")?;
    let path = std::path::PathBuf::from(cfg).join(".config/amp/settings.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut settings: serde_json::Value = match std::fs::read_to_string(&path) {
        Ok(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw)
            .map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?,
        _ => serde_json::json!({}),
    };
    let want = serde_json::json!({
        "command": helper.to_string_lossy(),
        "args": ["--mcp"],
    });
    let obj = settings
        .as_object_mut()
        .ok_or("settings.json is not an object")?;
    let servers = obj
        .entry("amp.mcpServers")
        .or_insert_with(|| serde_json::json!({}));
    let servers = servers
        .as_object_mut()
        .ok_or("amp.mcpServers is not an object")?;
    // Someone else's "canopy" is theirs; report rather than overwrite, the same
    // rule the other registrars follow.
    if let Some(existing) = servers.get("canopy") {
        if existing == &want {
            return Ok(registered_msg(false, "amp"));
        }
        if !is_canopy_mcp_entry(existing) {
            return Err(format!(
                "{} already has an MCP server called canopy that isn't ours — \
                 rename it, or point it at canopy-hook --mcp yourself",
                path.display()
            ));
        }
    }
    servers.insert("canopy".into(), want);
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(registered_msg(true, "amp"))
}

// ---------------------------------------------------------------------------
// Integration health
//
// Hooks and MCP registrations are written into config files Canopy does not
// own, by an app that ships new hook templates with every release. They rot:
// an update changes a generated plugin, a CLI rewrites its own config, a user
// moves a home directory. Nothing noticed until the Agents panel went quiet and
// somebody clicked "set up" again — the failure mode is silence, which is the
// worst kind to leave to chance. So the state is made readable (the health
// command) and self-repairing on every launch (`heal_integrations`).
// ---------------------------------------------------------------------------

/// State of one half of one CLI's integration.
/// - `ours`: present and pointing at our helper
/// - `missing`: nothing registered
/// - `stale`: ours, but pointing at a helper outside the selected home
/// - `foreign`: something else claimed the name — never touched, only reported
/// - `unreadable`: the config exists but can't be parsed
/// - `unsupported`: this CLI has no such integration point
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct IntegrationHealth {
    pub agent: String,
    /// Whether the CLI itself is on the user's PATH. A missing integration for
    /// a CLI that isn't installed is not a problem to report.
    pub cli_installed: bool,
    pub hooks: &'static str,
    pub mcp: &'static str,
}

/// Where each CLI keeps its JSON MCP registry, and under which key. Codex is
/// absent: its registry is TOML and read by `codex_mcp_state`.
fn json_mcp_registry(
    agent: &str,
    cfg: &str,
    home: &str,
) -> Option<(std::path::PathBuf, &'static str)> {
    let root = std::path::PathBuf::from(cfg);
    Some(match agent {
        "claude" => (claude_state_path(cfg, home), "mcpServers"),
        "agy" => (root.join(".gemini/config/mcp_config.json"), "mcpServers"),
        "opencode" => (root.join(".config/opencode/opencode.json"), "mcp"),
        "amp" => (root.join(".config/amp/settings.json"), "amp.mcpServers"),
        "cursor" => (root.join(".cursor/mcp.json"), "mcpServers"),
        "omp" => (root.join(".omp/agent/mcp.json"), "mcpServers"),
        "kiro" => (root.join(".kiro/settings/mcp.json"), "mcpServers"),
        _ => return None,
    })
}

/// Read the `[mcp_servers.canopy]` section out of codex's TOML without a
/// parser, the same way `codex_toml_with_canopy` writes it.
fn codex_mcp_state_for(existing: &str, expected: Option<&str>) -> &'static str {
    let mut section = "";
    let mut body = String::new();
    for line in existing.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            if section == "[mcp_servers.canopy]" {
                break;
            }
            section = t;
            continue;
        }
        if section == "[mcp_servers.canopy]" {
            body.push_str(line);
            body.push('\n');
        } else if section == "[mcp_servers]" {
            let key = t.split('=').next().unwrap_or("").trim().trim_matches('"');
            if key == "canopy" {
                return if t.contains("canopy-hook") {
                    if expected.map_or(true, |path| t.contains(path)) {
                        "ours"
                    } else {
                        "stale"
                    }
                } else {
                    "foreign"
                };
            }
        }
    }
    if section != "[mcp_servers.canopy]" && !existing.contains("[mcp_servers.canopy]") {
        return "missing";
    }
    if body.contains("canopy-hook") {
        let points_to_expected = expected.map_or(true, |expected| {
            let quoted = format!("{expected:?}");
            body.lines().any(|line| {
                let Some((key, value)) = line.split_once('=') else {
                    return false;
                };
                key.trim() == "command" && value.trim() == quoted
            })
        });
        if points_to_expected {
            "ours"
        } else {
            "stale"
        }
    } else {
        "foreign"
    }
}

#[cfg(test)]
fn codex_mcp_state(existing: &str) -> &'static str {
    codex_mcp_state_for(existing, None)
}

fn mcp_state(agent: &str, cfg: &str, home: &str) -> &'static str {
    if matches!(agent, "codex" | "grok") {
        let helper = helper_path_in(home);
        let expected = helper.to_string_lossy().to_string();
        let rel = if agent == "codex" {
            ".codex/config.toml"
        } else {
            ".grok/config.toml"
        };
        let state = match std::fs::read_to_string(std::path::PathBuf::from(cfg).join(rel)) {
            Ok(raw) => codex_mcp_state_for(&raw, Some(&expected)),
            Err(_) => "missing",
        };
        return if state == "ours" && !helper.exists() {
            "stale"
        } else {
            state
        };
    }
    let Some((path, key)) = json_mcp_registry(agent, cfg, home) else {
        return "unsupported";
    };
    let Ok(registry) = read_json_config(&path) else {
        return "unreadable";
    };
    match registry.get(key).and_then(|servers| servers.get("canopy")) {
        None => "missing",
        Some(entry) if is_canopy_mcp_entry(entry) => {
            let helper = helper_path_in(home);
            let expected = helper.to_string_lossy();
            let command = entry.get("command");
            let actual = command.and_then(|value| value.as_str()).or_else(|| {
                command
                    .and_then(|value| value.as_array())
                    .and_then(|args| args.first())
                    .and_then(|value| value.as_str())
            });
            if actual == Some(expected.as_ref()) && helper.exists() {
                "ours"
            } else {
                "stale"
            }
        }
        Some(_) => "foreign",
    }
}

/// Read-only status of every integration Canopy can install, inside one config
/// root. Drives the panel's readout and decides what the startup repair may
/// touch. `cfg` is the profile's root (`home` itself for the default profile).
pub fn integration_health(
    cfg: &str,
    home: &str,
    installed: &HashMap<String, bool>,
) -> Vec<IntegrationHealth> {
    crate::agent_cli::integrated_clis()
        .map(|cli| IntegrationHealth {
            agent: cli.id.into(),
            cli_installed: installed.get(cli.bin).copied().unwrap_or(false),
            hooks: hooks_state(cli.id, cfg, home),
            mcp: mcp_state(cli.id, cfg, home),
        })
        .collect()
}

#[tauri::command]
pub async fn agent_integration_health() -> Result<Vec<IntegrationHealth>, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let bins: Vec<String> = crate::agent_cli::integrated_clis()
        .map(|cli| cli.bin.into())
        .collect();
    let now = std::time::Instant::now();
    let installed = match cached_installed(&bins, now, Some(INSTALLED_TTL)) {
        Some(installed) => installed,
        None => {
            let key = bins.clone();
            let probed = tokio::task::spawn_blocking(move || which_installed(&bins))
                .await
                .map_err(|error| format!("install probe task failed: {error}"))?;
            match probed {
                Ok(installed) => {
                    remember_installed(key, installed.clone(), std::time::Instant::now());
                    installed
                }
                // A busy machine can fail the probe; the last good answer stands.
                Err(error) => cached_installed(&key, now, None).ok_or(error)?,
            }
        }
    };
    Ok(integration_health(&home, &home, &installed))
}

/// The health check runs every 15s per workspace; installs change rarely, so a
/// login-shell probe is reused for a few minutes. Only successes are kept.
const INSTALLED_TTL: std::time::Duration = std::time::Duration::from_secs(300);
type InstalledCache = Option<(std::time::Instant, Vec<String>, HashMap<String, bool>)>;
static INSTALLED_CACHE: std::sync::Mutex<InstalledCache> = std::sync::Mutex::new(None);

/// The last good probe for `bins`, if younger than `max_age` (None: any age).
fn cached_installed(
    bins: &[String],
    now: std::time::Instant,
    max_age: Option<std::time::Duration>,
) -> Option<HashMap<String, bool>> {
    let slot = INSTALLED_CACHE.lock().ok()?;
    let (at, cached_bins, installed) = slot.as_ref()?;
    let fresh = max_age.is_none_or(|max| now.saturating_duration_since(*at) < max);
    (cached_bins.as_slice() == bins && fresh).then(|| installed.clone())
}

fn remember_installed(
    bins: Vec<String>,
    installed: HashMap<String, bool>,
    now: std::time::Instant,
) {
    if let Ok(mut slot) = INSTALLED_CACHE.lock() {
        *slot = Some((now, bins, installed));
    }
}

/// What a launch did about the integrations it found.
#[derive(serde::Serialize, Clone, Debug, Default)]
pub struct HealthReport {
    /// The app version this check ran for. Stored, so the next launch can tell
    /// an upgrade (where generated hook files may be stale) from a restart.
    pub version: String,
    pub upgraded: bool,
    pub agents: Vec<IntegrationHealth>,
    /// Agents whose integration was re-applied, and why.
    pub repaired: Vec<String>,
    pub failed: Vec<String>,
}

/// Keep every agent integration in step, once per launch — which is also once
/// per update, the case that matters most: a release can change a generated
/// plugin's contents, or add a step to setup (the MCP registration is exactly
/// that — shipped after the hooks were, so a machine set up by the previous
/// version has hooks and no MCP until something re-runs setup).
///
/// This replaces a fire-and-forget loop in the renderer that invoked setup for
/// all seven CLIs on every launch with `.catch(() => {})`. Same intent, three
/// differences that matter: it doesn't write into the config of a CLI you don't
/// have installed, it never overwrites an MCP server somebody else registered,
/// and its results are reported instead of discarded — the failure mode of the
/// old loop was silence, which is how a broken registration survived unnoticed.
///
/// Idempotent by construction: every installer skips when the config already
/// says what it would write, so a normal launch writes nothing at all.
pub fn heal_integrations(app: AppHandle) {
    thread::Builder::new()
        .name("integration-health".into())
        .spawn(move || {
            let Ok(home) = std::env::var("HOME") else {
                return;
            };
            let bins: Vec<String> = crate::agent_cli::integrated_clis()
                .map(|cli| cli.bin.into())
                .collect();
            // A failed probe (already logged) keeps the old conservative
            // answer: nothing counts as installed, so no config is written.
            let installed = which_installed(&bins)
                .unwrap_or_else(|_| bins.iter().map(|bin| (bin.clone(), false)).collect());
            let report = heal_integrations_in(&home, env!("CARGO_PKG_VERSION"), &installed);
            for line in &report.repaired {
                log::info!("agent integration: {line}");
            }
            for line in &report.failed {
                log::warn!("agent integration failed: {line}");
            }
            // Kept as well as emitted. This pass starts before the webview
            // does, so the event can fire with nobody listening — and a report
            // whose whole purpose is to break a silence must not be lost to a
            // race. The frontend asks for this on mount and uses whichever
            // arrives first.
            if let Ok(mut slot) = LAST_HEALTH.lock() {
                *slot = Some(report.clone());
            }
            let _ = app.emit("agents:health", &report);
        })
        .ok();
}

static LAST_HEALTH: std::sync::Mutex<Option<HealthReport>> = std::sync::Mutex::new(None);

/// The launch's integration report, or None if the pass hasn't finished yet.
#[tauri::command]
pub async fn agent_health_report() -> Option<HealthReport> {
    LAST_HEALTH.lock().ok().and_then(|slot| slot.clone())
}

/// The sync core, against an explicit home, version and PATH probe — so the
/// tests can drive a whole launch, including the upgrade path, without
/// depending on the machine they run on.
pub fn heal_integrations_in(
    home: &str,
    version: &str,
    installed: &HashMap<String, bool>,
) -> HealthReport {
    let stamp_path = std::path::PathBuf::from(home)
        .join(".canopy")
        .join("integrations.json");
    let last = read_json_config(&stamp_path).unwrap_or_else(|_| serde_json::json!({}));
    let upgraded = last.get("version").and_then(|v| v.as_str()) != Some(version);
    let mut repaired = Vec::new();
    let mut failed = Vec::new();

    // Every profile, not just the default: a release that changes a generated
    // plugin changes it for all of them. Default first, so its lines stay
    // unprefixed.
    let mut roots: Vec<(String, String)> = vec![(crate::profiles::DEFAULT_ID.into(), home.into())];
    for (id, root) in crate::profiles::roots(home) {
        if id != crate::profiles::DEFAULT_ID {
            roots.push((id, root.to_string_lossy().to_string()));
        }
    }

    for (profile, cfg) in &roots {
        let default_profile = profile == crate::profiles::DEFAULT_ID;
        // A profile holds only the CLIs it can isolate.
        let scoped: Vec<IntegrationHealth> = integration_health(cfg, home, installed)
            .into_iter()
            .filter(|h| default_profile || crate::profiles::supports_profiles(&h.agent))
            .collect();
        let label = |agent: &str| {
            if default_profile {
                agent.to_string()
            } else {
                format!("{agent} [{profile}]")
            }
        };
        heal_root(
            cfg,
            home,
            scoped,
            upgraded,
            version,
            &label,
            &mut repaired,
            &mut failed,
        );
    }
    finish_heal(
        stamp_path, version, upgraded, installed, home, repaired, failed,
    )
}

#[allow(clippy::too_many_arguments)]
fn heal_root(
    cfg: &str,
    home: &str,
    healths: Vec<IntegrationHealth>,
    upgraded: bool,
    version: &str,
    label: &dyn Fn(&str) -> String,
    repaired: &mut Vec<String>,
    failed: &mut Vec<String>,
) {
    for health in healths {
        let owned = matches!(health.hooks, "ours" | "stale" | "untrusted")
            || matches!(health.mcp, "ours" | "stale");
        // Nothing installed and nothing of ours to maintain — writing a config
        // for a CLI this machine doesn't have is pure noise. Ownership still
        // counts on its own, because PATH detection runs a login shell that a
        // GUI launch can't always reproduce, and losing that race must not
        // orphan an integration we already wrote.
        if !health.cli_installed && !owned {
            continue;
        }
        // An upgrade re-applies everything: generated files may have changed
        // underneath us. Otherwise only a hole is worth writing for — `foreign`
        // is somebody else's server and `unsupported` is nothing to fix.
        let reason = if !owned {
            Some("not set up yet".to_string())
        } else if upgraded {
            Some(format!("upgraded to {version}"))
        } else if health.hooks == "stale" || health.mcp == "stale" {
            Some("stale helper path".to_string())
        } else if health.hooks == "missing" {
            Some("hooks missing".to_string())
        } else if health.mcp == "missing" {
            Some("MCP registration missing".to_string())
        } else {
            None
        };
        let Some(reason) = reason else { continue };
        match setup_agent_in(&health.agent, cfg, home) {
            Ok(r) if r.ok => repaired.push(format!("{} ({reason})", label(&health.agent))),
            // Per step, not per agent: hooks landing while the MCP registry
            // refuses is the normal shape of a partial failure, and rolling
            // both into one line loses which half needs the user's attention.
            Ok(r) => failed.extend(
                r.steps
                    .iter()
                    .filter(|s| !s.ok)
                    .map(|s| format!("{} {}: {}", label(&health.agent), s.step, s.message)),
            ),
            Err(e) => failed.push(format!("{}: {e}", label(&health.agent))),
        }
    }
}

/// Stamp the launch and describe the end state. Split out so the per-root
/// repair loop above stays one thing.
#[allow(clippy::too_many_arguments)]
fn finish_heal(
    stamp_path: std::path::PathBuf,
    version: &str,
    upgraded: bool,
    installed: &HashMap<String, bool>,
    home: &str,
    repaired: Vec<String>,
    failed: Vec<String>,
) -> HealthReport {
    let checked = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let stamp = serde_json::json!({ "version": version, "checked": checked });
    if let Ok(body) = serde_json::to_string_pretty(&stamp) {
        if let Err(e) = write_config_atomic(&stamp_path, &body) {
            log::warn!("could not record integration health stamp: {e}");
        }
    }
    HealthReport {
        version: version.into(),
        upgraded,
        // Re-read after repairing. Default root only — a profile's rows would
        // read as duplicates of the same agent.
        agents: integration_health(home, home, installed),
        repaired,
        failed,
    }
}

fn setup_codex_hooks(cfg: &str, home: &str, bridge: &str) -> Result<String, String> {
    // Two generations, both installed. The full hooks system (stable since
    // ~v0.124) is modeled on Claude Code's — same event names, same stdin
    // payload (session_id, transcript_path, cwd, hook_event_name) — so it
    // routes through the same helper and unlocks the whole pipeline: stamped
    // events, digests, restore, permission cards, context. The legacy
    // `notify` stays for older versions; it only fires agent-turn-complete
    // and writes the bridge raw, which degrades gracefully to idle cards.
    let helper = require_helper(home, "hooks not installed")?;
    let _ = bridge;
    let notify = setup_codex_notify(cfg, &helper);
    let dir = std::path::PathBuf::from(cfg).join(".codex");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("hooks.json");
    let mut settings: serde_json::Value = if path.exists() {
        let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?
    } else {
        serde_json::json!({})
    };
    let command = format!("{} --agent codex", sh_quote(&helper.to_string_lossy()));
    let plain = serde_json::json!({
        "hooks": [ { "type": "command", "command": command } ]
    });
    // The Rules panel's gates: Codex's PreToolUse deny contract is Claude's
    // (learn.chatgpt.com/docs/hooks), and an empty answer lets the call go on
    // through Codex's own approval flow, so the hook decides nothing else.
    let gate = serde_json::json!({
        "matcher": CODEX_GATE_MATCHER,
        "hooks": [ { "type": "command", "command": command } ]
    });
    let hooks = settings
        .as_object_mut()
        .ok_or("hooks.json is not an object")?
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    let hooks = hooks.as_object_mut().ok_or("hooks is not an object")?;
    let mut changed = 0;
    // PreToolUse only denies (never allows), so it cannot widen what Codex's
    // approval flow lets through. PermissionRequest is registered observe-only (no stdout = no decision)
    // purely so the blocked-on-approval moment reaches the pending cards.
    //
    // Byte stability matters more here than for any other CLI: Codex skips a
    // non-managed hook until its content hash is trusted through `/hooks`
    // (HookStateToml.trusted_hash), and this runs on every launch. So the entry
    // carries nothing that varies between Canopy versions or launches (no
    // version, no timestamp — only the helper path, which is stable per home),
    // an entry already in place is never moved, and the file is rewritten only
    // when its content would actually change. serde_json is built without
    // `preserve_order`, so the serialized key order is sorted and repeatable.
    // Interrupt (Codex 0.174): Esc or Ctrl-C mid-turn ends the turn with no Stop.
    for event in [
        "SessionStart",
        "UserPromptSubmit",
        "Stop",
        "Interrupt",
        "SessionEnd",
        "PostToolUse",
        "PermissionRequest",
        "PreToolUse",
    ] {
        let want = if event == "PreToolUse" { &gate } else { &plain };
        let list = hooks.entry(event).or_insert_with(|| serde_json::json!([]));
        let Some(arr) = list.as_array_mut() else {
            continue;
        };
        let ours = |e: &serde_json::Value| {
            let s = e.to_string();
            MARKERS.iter().any(|m| s.contains(m))
        };
        let owned: Vec<usize> = (0..arr.len()).filter(|&i| ours(&arr[i])).collect();
        if owned.len() == 1 && arr[owned[0]] == *want {
            continue;
        }
        // Replace in place, keeping the slot (and so its neighbours' order);
        // drop any further copies an older install stacked beside it.
        match owned.first() {
            Some(&first) => {
                arr[first] = want.clone();
                for &i in owned.iter().skip(1).rev() {
                    arr.remove(i);
                }
            }
            None => arr.push(want.clone()),
        }
        changed += 1;
    }
    if changed > 0 {
        write_config_atomic(
            &path,
            &serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?,
        )?;
    }
    match (changed, notify) {
        (0, Ok(_)) => Ok("Codex hooks already set up".into()),
        _ => Ok(
            "Codex hooks installed (~/.codex/hooks.json) — restart codex sessions, and run \
             /hooks in codex once to trust them"
                .into(),
        ),
    }
}

/// Legacy notify fallback for codex versions without the hooks system.
///
/// `notify` is a bare top-level key, so it MUST sit above the first table
/// header. Appending it to the end of the file is a bug: codex writes tables of
/// its own (e.g. `[tui.model_availability_nux]`), and if the file ends inside
/// one the appended key gets absorbed into that table — codex then fails to
/// load config at all ("invalid type: sequence, expected u32"). So we splice
/// notify in before the first table header, and heal any copy we misplaced.
fn setup_codex_notify(cfg: &str, helper: &std::path::Path) -> Result<String, String> {
    let dir = std::path::PathBuf::from(cfg).join(".codex");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("config.toml");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();

    let helper_marker = helper.to_string_lossy();
    let is_ours = |l: &str| {
        l.trim_start().starts_with("notify")
            && (l.contains(helper_marker.as_ref()) || MARKERS.iter().any(|m| l.contains(m)))
    };
    // A notify line that isn't ours is the user's own — leave the file alone.
    if existing
        .lines()
        .any(|l| l.trim_start().starts_with("notify") && !is_ours(l))
    {
        return Err("custom notify present".into());
    }

    // Codex appends its notification JSON as one argv item. Route it through
    // the normal helper so trust gating, pty stamping and digests still apply.
    let executable = serde_json::to_string(helper_marker.as_ref()).map_err(|e| e.to_string())?;
    let notify = format!("notify = [{executable}, \"--agent\", \"codex\", \"--payload\"]");

    // Drop any copy we wrote before (which may have been absorbed into a
    // table), then reinsert before the first table header — the only place a
    // bare key is guaranteed to belong to the document root.
    let kept: Vec<&str> = existing.lines().filter(|l| !is_ours(l)).collect();
    let mut insert_at = kept
        .iter()
        .position(|l| l.trim_start().starts_with('['))
        .unwrap_or(kept.len());
    // Keep notify above any blank lines that pad the first table, so a
    // correctly-placed file re-runs as a no-op instead of drifting downward.
    while insert_at > 0 && kept[insert_at - 1].trim().is_empty() {
        insert_at -= 1;
    }
    let mut lines: Vec<String> = kept.iter().map(|s| s.to_string()).collect();
    lines.insert(insert_at, notify);

    let mut rebuilt = lines.join("\n");
    if rebuilt.is_empty() || existing.ends_with('\n') {
        rebuilt.push('\n');
    }
    if rebuilt == existing {
        return Ok("already".into());
    }
    std::fs::write(&path, rebuilt).map_err(|e| e.to_string())?;
    Ok("installed".into())
}

#[derive(Serialize, Clone, Default)]
pub struct ClaudeSessionStats {
    pub model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub turns: u64,
}

/// Byte offset already parsed per transcript, with the stats accumulated up to
/// it. Transcripts are append-only JSONL, so each poll only has to parse what
/// grew since the last one — without this, the 8s status-tray poll re-read and
/// re-JSON-parsed the whole file (tens of MB in a long session) every tick,
/// per open project.
static STATS_CACHE: std::sync::LazyLock<
    std::sync::Mutex<HashMap<std::path::PathBuf, (u64, ClaudeSessionStats)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Whether a path is a Claude transcript this machine owns.
///
/// A whitelist, not a sanity check: the path arrives from a hook event and
/// becomes a file read. Every profile's config dir counts — a session under a
/// second account writes its transcript inside that account's config dir.
fn is_claude_transcript(home: &str, path: &std::path::Path) -> bool {
    if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return false;
    }
    crate::profiles::roots(home)
        .into_iter()
        .any(|(_, root)| path.starts_with(root.join(".claude")))
}

/// Aggregate token usage + model from a Claude Code session transcript
/// (`<config dir>/projects/**/*.jsonl` — the path arrives via hook events).
/// Powers the status tray (model / tokens / cost). Incremental: parses only
/// bytes appended since the previous call for the same path.
#[tauri::command]
pub async fn claude_session_stats(transcript_path: String) -> Result<ClaudeSessionStats, String> {
    use std::io::{Read, Seek, SeekFrom};
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let path = std::path::Path::new(&transcript_path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !is_claude_transcript(&home, &path) {
        return Err("not a claude transcript".into());
    }
    let (mut offset, mut stats) = STATS_CACHE
        .lock()
        .unwrap()
        .get(&path)
        .cloned()
        .unwrap_or((0, ClaudeSessionStats::default()));
    let len = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if len < offset {
        // Truncated/rewritten (e.g. compaction) — start over.
        offset = 0;
        stats = ClaudeSessionStats::default();
    }
    if len > offset {
        let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut raw = String::new();
        f.read_to_string(&mut raw).map_err(|e| e.to_string())?;
        // Only consume complete lines: the writer may be mid-append, and a
        // half line parsed now would be double-counted or lost next poll.
        let consumed = match raw.rfind('\n') {
            Some(i) => i + 1,
            None => 0,
        };
        for line in raw[..consumed].lines() {
            let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            if entry["type"] != "assistant" {
                continue;
            }
            let message = &entry["message"];
            if let Some(model) = message["model"].as_str() {
                stats.model = Some(model.to_string());
            }
            let usage = &message["usage"];
            stats.input_tokens += usage["input_tokens"].as_u64().unwrap_or(0);
            stats.output_tokens += usage["output_tokens"].as_u64().unwrap_or(0);
            stats.cache_read_tokens += usage["cache_read_input_tokens"].as_u64().unwrap_or(0);
            stats.cache_creation_tokens +=
                usage["cache_creation_input_tokens"].as_u64().unwrap_or(0);
            stats.turns += 1;
        }
        offset += consumed as u64;
        STATS_CACHE
            .lock()
            .unwrap()
            .insert(path.clone(), (offset, stats.clone()));
    }
    Ok(stats)
}

// ---------- cross-CLI usage aggregation ----------
//
// The status tray (claude_session_stats above) follows one live Claude session.
// The Statistics panel wants the whole picture: every session Canopy knows,
// across every CLI, summed into token/cost totals and per-CLI / per-model
// breakdowns. Each CLI records usage in its own store format — JSONL
// transcripts for claude/omp/codex, SQLite session rows for opencode — so a
// small per-agent reader normalizes them into one shape.

/// Normalized token/cost usage for one agent session, summed across its turns.
/// `cost` is set only when the CLI records its own cost (omp, opencode);
/// otherwise it is None and the frontend estimates from `model` + a pricing
/// table (as the tray already does for Claude).
#[derive(Serialize, Clone, Default)]
pub struct AgentSessionUsage {
    pub session_id: String,
    pub agent: String,
    /// Which account ran it, from the config root its transcript sits under.
    pub profile: String,
    pub cwd: String,
    pub title: Option<String>,
    pub model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cost: Option<f64>,
    pub turns: u64,
    pub updated: u64,
    /// Whether Canopy can read token usage for this agent. False for
    /// server-side (amp) or not-yet-parsed CLIs — the row is still returned so
    /// the CLI mix stays honest, but its numbers are zero.
    pub supported: bool,
}

/// Accumulator a per-agent fold writes into. Same fields as the wire struct,
/// minus session identity.
#[derive(Clone, Default)]
struct Usage {
    model: Option<String>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
    cost: Option<f64>,
    turns: u64,
}

/// Byte offset + folded usage per transcript, so each poll only parses bytes
/// appended since the last one (transcripts are append-only JSONL). Separate
/// from STATS_CACHE, which serves the single-session status tray.
static USAGE_CACHE: std::sync::LazyLock<
    std::sync::Mutex<HashMap<std::path::PathBuf, (u64, Usage)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Fold the JSONL lines appended to `path` since last seen into a cached Usage
/// via `f`. Incremental (byte-offset cache), truncation-safe (resets on
/// shrink), and never parses a partial trailing line. `f` may add (claude/omp
/// count per turn) or overwrite (codex reports cumulative totals) — both
/// compose correctly with the append-only cache, since each line is folded
/// exactly once.
fn fold_usage(path: &std::path::Path, f: impl Fn(&serde_json::Value, &mut Usage)) -> Usage {
    use std::io::{Read, Seek, SeekFrom};
    let (mut offset, mut usage) = USAGE_CACHE
        .lock()
        .unwrap()
        .get(path)
        .cloned()
        .unwrap_or((0, Usage::default()));
    let Ok(len) = std::fs::metadata(path).map(|m| m.len()) else {
        return usage;
    };
    if len < offset {
        offset = 0;
        usage = Usage::default();
    }
    if len > offset {
        let Ok(mut file) = std::fs::File::open(path) else {
            return usage;
        };
        if file.seek(SeekFrom::Start(offset)).is_err() {
            return usage;
        }
        let mut raw = String::new();
        if file.read_to_string(&mut raw).is_err() {
            return usage;
        }
        let consumed = raw.rfind('\n').map(|i| i + 1).unwrap_or(0);
        for line in raw[..consumed].lines() {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                f(&v, &mut usage);
            }
        }
        offset += consumed as u64;
        USAGE_CACHE
            .lock()
            .unwrap()
            .insert(path.to_path_buf(), (offset, usage.clone()));
    }
    usage
}

/// Claude Code JSONL: assistant lines carry `message.usage.*`, summed per turn.
fn fold_claude(v: &serde_json::Value, u: &mut Usage) {
    if v["type"] != "assistant" {
        return;
    }
    let m = &v["message"];
    if let Some(model) = m["model"].as_str() {
        u.model = Some(model.to_string());
    }
    let usage = &m["usage"];
    u.input += usage["input_tokens"].as_u64().unwrap_or(0);
    u.output += usage["output_tokens"].as_u64().unwrap_or(0);
    u.cache_read += usage["cache_read_input_tokens"].as_u64().unwrap_or(0);
    u.cache_creation += usage["cache_creation_input_tokens"].as_u64().unwrap_or(0);
    u.turns += 1;
}

/// oh-my-pi JSONL: assistant `message` entries carry `usage` (camelCase) plus a
/// pre-computed `usage.cost.total` — the only CLI here that reports real cost.
fn fold_omp(v: &serde_json::Value, u: &mut Usage) {
    if v["type"] != "message" {
        return;
    }
    let m = &v["message"];
    if m["role"] != "assistant" {
        return;
    }
    let usage = &m["usage"];
    if usage.is_null() {
        return;
    }
    if let Some(model) = m["model"].as_str() {
        u.model = Some(model.to_string());
    }
    u.input += usage["input"].as_u64().unwrap_or(0);
    u.output += usage["output"].as_u64().unwrap_or(0);
    u.cache_read += usage["cacheRead"].as_u64().unwrap_or(0);
    u.cache_creation += usage["cacheWrite"].as_u64().unwrap_or(0);
    if let Some(c) = usage["cost"]["total"].as_f64() {
        u.cost = Some(u.cost.unwrap_or(0.0) + c);
    }
    u.turns += 1;
}

/// Codex rollout JSONL: model in `turn_context`, token counts in a
/// `token_count` event. Counts are *cumulative session totals*, so tokens are
/// overwritten (last wins), not summed — and `input_tokens` already includes
/// the cached portion, which we split back out to mirror Claude's shape.
fn fold_codex(v: &serde_json::Value, u: &mut Usage) {
    match v["type"].as_str() {
        Some("turn_context") => {
            if let Some(model) = v["payload"]["model"].as_str() {
                u.model = Some(model.to_string());
            }
        }
        Some("event_msg") => {
            let payload = &v["payload"];
            if payload["type"] != "token_count" {
                return;
            }
            let total = &payload["info"]["total_token_usage"];
            if total.is_null() {
                return;
            }
            let input = total["input_tokens"].as_u64().unwrap_or(0);
            let cached = total["cached_input_tokens"].as_u64().unwrap_or(0);
            u.cache_read = cached;
            u.input = input.saturating_sub(cached);
            u.output = total["output_tokens"].as_u64().unwrap_or(0);
            u.turns += 1;
        }
        _ => {}
    }
}

/// One session's identity + resolved transcript path, before folding.
#[derive(Clone)]
struct Candidate {
    agent: String,
    session_id: String,
    cwd: String,
    title: Option<String>,
    path: Option<std::path::PathBuf>,
    updated: u64,
    /// The CLI's own billed cost, when it told us one. Claude reports this to
    /// its statusLine, which canopy-hook records on the digest; transcripts
    /// carry no such figure. None falls back to the price-table estimate.
    cost: Option<f64>,
    /// Usage that arrived already summed (opencode keeps running totals on its
    /// session rows). When set, `agent_usage` uses it instead of folding a
    /// transcript.
    usage: Option<Usage>,
}

fn secs_mtime(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The bucketed Claude transcript for a session id, if it is on disk — in any
/// profile.
fn claude_transcript_path(home: &str, session_id: &str) -> Option<std::path::PathBuf> {
    claude_transcript_file(home, session_id).map(|(_, path)| path)
}

/// Sessions Canopy learned about from hook digests (~/.canopy/sessions). Covers
/// Claude (and any hook-reporting CLI); omp/codex/opencode are filled in from
/// their own stores below, so only Claude paths are resolved here.
fn canopy_digest_candidates(home: &str) -> Vec<Candidate> {
    let dir = std::path::PathBuf::from(home)
        .join(".canopy")
        .join("sessions");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(session_id) = v["session_id"].as_str() else {
            continue;
        };
        let agent = v["agent"].as_str().unwrap_or("claude").to_string();
        let cwd = v["launch_cwd"]
            .as_str()
            .or_else(|| v["cwd"].as_str())
            .unwrap_or("")
            .to_string();
        let title = v["prompts"]
            .as_array()
            .and_then(|a| a.last())
            .and_then(|s| s.as_str())
            .map(|s| s.to_string());
        let updated = v["updated"]
            .as_u64()
            .or_else(|| entry.metadata().ok().as_ref().map(secs_mtime))
            .unwrap_or(0);
        let path = (agent == "claude")
            .then(|| claude_transcript_path(home, session_id))
            .flatten();
        out.push(Candidate {
            agent,
            session_id: session_id.to_string(),
            cwd,
            title,
            path,
            updated,
            cost: v["cost_usd"].as_f64(),
            usage: None,
        });
    }
    out
}

/// The most recent oh-my-pi sessions, read straight from its store (no hook
/// needed). Header records give id/cwd/title; the file itself carries usage.
fn omp_sessions(home: &str) -> Vec<Candidate> {
    use std::io::{BufRead, BufReader};
    const MAX: usize = 60;
    let root = std::path::PathBuf::from(home).join(".omp/agent/sessions");
    let Ok(dirs) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut files: Vec<(u64, std::path::PathBuf)> = Vec::new();
    for dir in dirs.flatten() {
        let Ok(entries) = std::fs::read_dir(dir.path()) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                continue;
            }
            let mtime = e.metadata().ok().as_ref().map(secs_mtime).unwrap_or(0);
            files.push((mtime, p));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(MAX);
    files
        .into_iter()
        .filter_map(|(mtime, path)| {
            let f = std::fs::File::open(&path).ok()?;
            let (mut id, mut cwd, mut title) = (String::new(), String::new(), String::new());
            for line in BufReader::new(f).lines().take(8).map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                match v["type"].as_str() {
                    Some("session") => {
                        id = v["id"].as_str().unwrap_or("").to_string();
                        cwd = v["cwd"].as_str().unwrap_or("").to_string();
                        if title.is_empty() {
                            title = v["title"].as_str().unwrap_or("").to_string();
                        }
                    }
                    Some("title") => title = v["title"].as_str().unwrap_or("").to_string(),
                    _ => {}
                }
                if !id.is_empty() && !title.is_empty() {
                    break;
                }
            }
            if id.is_empty() {
                return None;
            }
            Some(Candidate {
                agent: "omp".into(),
                session_id: id,
                cwd,
                title: (!title.is_empty()).then_some(title),
                path: Some(path),
                updated: mtime,
                // omp reports cost per turn inside its transcript; fold_omp
                // picks it up, so nothing to carry on the candidate.
                cost: None,
                usage: None,
            })
        })
        .collect()
}

/// Recursively gather `.jsonl` files with their mtimes, bounded by `depth` so a
/// deep tree can't run away.
fn collect_jsonl(dir: &std::path::Path, depth: usize, out: &mut Vec<(u64, std::path::PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            if depth > 0 {
                collect_jsonl(&p, depth - 1, out);
            }
        } else if p.extension().and_then(|x| x.to_str()) == Some("jsonl") {
            let mtime = e.metadata().ok().as_ref().map(secs_mtime).unwrap_or(0);
            out.push((mtime, p));
        }
    }
}

/// The most recent Codex sessions, from its date-bucketed rollout store. The
/// session id and cwd come from the `session_meta` header at the top of each
/// rollout. `cfg` is a config root, so this reads one profile's store; callers
/// that want every account's sessions run it once per root.
fn codex_sessions(cfg: &str) -> Vec<Candidate> {
    use std::io::{BufRead, BufReader};
    const MAX: usize = 60;
    let root = std::path::PathBuf::from(cfg).join(".codex/sessions");
    let mut files: Vec<(u64, std::path::PathBuf)> = Vec::new();
    collect_jsonl(&root, 4, &mut files);
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(MAX);
    files
        .into_iter()
        .filter_map(|(mtime, path)| {
            let f = std::fs::File::open(&path).ok()?;
            let (mut id, mut cwd) = (String::new(), String::new());
            for line in BufReader::new(f).lines().take(4).map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if v["type"] == "session_meta" {
                    id = v["payload"]["id"].as_str().unwrap_or("").to_string();
                    cwd = v["payload"]["cwd"].as_str().unwrap_or("").to_string();
                    break;
                }
            }
            if id.is_empty() {
                return None;
            }
            Some(Candidate {
                agent: "codex".into(),
                session_id: id,
                cwd,
                title: None,
                path: Some(path),
                updated: mtime,
                cost: None,
                usage: None,
            })
        })
        .collect()
}

/// Result of one opencode store read, cached against the store's on-disk
/// state. The db + wal (length, mtime) stamp changes on every commit, so an
/// unchanged stamp means the candidates can be replayed without a query.
type OpencodeCache = HashMap<std::path::PathBuf, ([u64; 4], Vec<Candidate>)>;
static OPENCODE_CACHE: std::sync::LazyLock<std::sync::Mutex<OpencodeCache>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// opencode's model column is JSON (`{"id":"gpt-5.6","providerID":...}`) in
/// current versions, a bare name in older ones.
fn opencode_model(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(v) => v["id"]
            .as_str()
            .or_else(|| v.as_str())
            .map(str::to_string)
            .or(Some(raw)),
        Err(_) => Some(raw),
    }
}

/// The most recent opencode sessions, from the SQLite store under a profile
/// root's XDG data dir. Nothing to fold here: each `session` row keeps running
/// token totals and the CLI's own billed cost, so the candidate carries its
/// usage pre-summed. Reasoning tokens are billed as output and counted there;
/// a zero cost (subscription-billed models) is left unset so the frontend
/// falls back to its price-table estimate, as it does for Claude.
fn opencode_sessions(cfg: &str) -> Vec<Candidate> {
    const MAX: u32 = 60;
    let db = std::path::PathBuf::from(cfg).join(".local/share/opencode/opencode.db");
    let stamp_of = |p: &std::path::Path| -> [u64; 2] {
        std::fs::metadata(p)
            .map(|m| [m.len(), secs_mtime(&m)])
            .unwrap_or([0, 0])
    };
    let [dl, dm] = stamp_of(&db);
    if dl == 0 {
        return Vec::new();
    }
    let [wl, wm] = stamp_of(&db.with_extension("db-wal"));
    let stamp = [dl, dm, wl, wm];
    if let Some((seen, cached)) = OPENCODE_CACHE.lock().unwrap().get(&db) {
        if *seen == stamp {
            return cached.clone();
        }
    }
    let Some(conn) = crate::stores::open_ro(&db) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT s.id, COALESCE(s.directory, ''), COALESCE(s.title, ''), s.model, \
                s.cost, s.tokens_input, s.tokens_output + s.tokens_reasoning, \
                s.tokens_cache_read, s.tokens_cache_write, COALESCE(s.time_updated, 0), \
                (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id \
                    AND json_extract(m.data, '$.role') = 'assistant') \
         FROM session s ORDER BY s.time_updated DESC LIMIT ?1",
    ) else {
        return Vec::new();
    };
    let rows = stmt.query_map([MAX], |r| {
        Ok(Candidate {
            agent: "opencode".into(),
            session_id: r.get::<_, String>(0)?,
            cwd: r.get::<_, String>(1)?,
            title: Some(r.get::<_, String>(2)?).filter(|t| !t.is_empty()),
            path: Some(db.clone()),
            // opencode stores milliseconds.
            updated: r.get::<_, i64>(9)?.max(0) as u64 / 1000,
            cost: None,
            usage: Some(Usage {
                model: opencode_model(r.get::<_, Option<String>>(3)?),
                input: r.get::<_, i64>(5)?.max(0) as u64,
                output: r.get::<_, i64>(6)?.max(0) as u64,
                cache_read: r.get::<_, i64>(7)?.max(0) as u64,
                cache_creation: r.get::<_, i64>(8)?.max(0) as u64,
                cost: r.get::<_, f64>(4).ok().filter(|c| *c > 0.0),
                turns: r.get::<_, i64>(10)?.max(0) as u64,
            }),
        })
    });
    let Ok(rows) = rows else { return Vec::new() };
    let out: Vec<Candidate> = rows.flatten().collect();
    OPENCODE_CACHE
        .lock()
        .unwrap()
        .insert(db, (stamp, out.clone()));
    out
}

/// The status tray's per-session stats for a CLI whose usage lives in its own
/// store rather than a pollable transcript. Same fields the tray reads off
/// `ClaudeSessionStats`, plus the CLI's own billed cost — which is the only
/// figure that exists for a custom provider (an Azure deployment, say) whose
/// model the frontend price table cannot name.
#[derive(Serialize, Clone)]
pub struct StoreSessionStats {
    pub model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub turns: u64,
    pub cost: Option<f64>,
}

/// One opencode session's stats out of a profile root's store, riding the
/// same cached read as `agent_usage`.
fn opencode_stats_for(root: &str, session_id: &str) -> Option<StoreSessionStats> {
    let c = opencode_sessions(root)
        .into_iter()
        .find(|c| c.session_id == session_id)?;
    let u = c.usage?;
    Some(StoreSessionStats {
        model: u.model,
        input_tokens: u.input,
        output_tokens: u.output,
        cache_read_tokens: u.cache_read,
        cache_creation_tokens: u.cache_creation,
        turns: u.turns,
        cost: u.cost,
    })
}

/// Stats for the one opencode session a status tray is watching, from
/// whichever profile root's store holds it. `claude_session_stats` for a CLI
/// with no transcript to poll: the store read behind it is stamp-cached, so
/// the tray's 8s poll costs a metadata stat, not a query.
#[tauri::command]
pub async fn opencode_session_stats(
    session_id: String,
) -> Result<Option<StoreSessionStats>, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    for (_, root) in crate::profiles::roots(&home) {
        if let Some(s) = opencode_stats_for(&root.to_string_lossy(), &session_id) {
            return Ok(Some(s));
        }
    }
    Ok(None)
}

/// Keep the best candidate per (agent, session id): a resolved path beats none,
/// then newer beats older. Lets a hook digest and a disk-store scan of the same
/// session collapse to one row.
fn upsert(map: &mut HashMap<(String, String), Candidate>, c: Candidate) {
    let key = (c.agent.clone(), c.session_id.clone());
    let better = match map.get(&key) {
        None => true,
        Some(prev) => {
            (c.path.is_some() && prev.path.is_none())
                || (c.path.is_some() == prev.path.is_some() && c.updated > prev.updated)
        }
    };
    if better {
        map.insert(key, c);
    }
}

#[derive(serde::Deserialize)]
pub struct CodexUsageRequest {
    profile: String,
    session: String,
}

// The active tab polls every eight seconds. Resolve its rollout once, then
// let fold_usage read only the newly appended bytes. Never build a path from
// an IPC-supplied session ID or accept a hit from a different profile.
fn active_codex(cfg: &str, session: &str) -> Option<Candidate> {
    static LAST: std::sync::Mutex<Option<(String, Candidate)>> = std::sync::Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((root, c)) = last.as_ref() {
        if root == cfg && c.session_id == session {
            if let Some(meta) = c.path.as_ref().and_then(|p| p.metadata().ok()) {
                let mut current = c.clone();
                current.updated = secs_mtime(&meta);
                return Some(current);
            }
        }
    }
    let found = codex_sessions(cfg)
        .into_iter()
        .find(|c| c.session_id == session)?;
    *last = Some((cfg.to_owned(), found.clone()));
    Some(found)
}

/// Token + cost usage for every session Canopy currently knows, across all
/// supported CLIs. Powers the Statistics panel and the status-tray grand total.
/// "Known" = hook digests (Claude and any hook-reporting CLI) plus the most
/// recent sessions in omp's, Codex's, and opencode's own stores — not a
/// full-history scan.
#[tauri::command]
pub async fn agent_usage(
    codex: Option<CodexUsageRequest>,
) -> Result<Vec<AgentSessionUsage>, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let mut by_key: HashMap<(String, String), Candidate> = HashMap::new();
    if let Some(request) = codex {
        if let Some((_, root)) = crate::profiles::roots(&home)
            .into_iter()
            .find(|(id, _)| id == &request.profile)
        {
            if let Some(c) = active_codex(&root.to_string_lossy(), &request.session) {
                upsert(&mut by_key, c);
            }
        }
    } else {
        for c in canopy_digest_candidates(&home) {
            upsert(&mut by_key, c);
        }
        for c in omp_sessions(&home) {
            upsert(&mut by_key, c);
        }
        // Codex files rollouts under CODEX_HOME and opencode its SQLite store
        // under XDG_DATA_HOME, so each profile has its own.
        for (_, root) in crate::profiles::roots(&home) {
            let root = root.to_string_lossy();
            for c in codex_sessions(&root) {
                upsert(&mut by_key, c);
            }
            for c in opencode_sessions(&root) {
                upsert(&mut by_key, c);
            }
        }
    }
    let mut out = Vec::new();
    for c in by_key.into_values() {
        let supported = matches!(c.agent.as_str(), "claude" | "codex" | "omp" | "opencode");
        let usage = match (supported, c.path.as_deref()) {
            (true, Some(path)) => match c.agent.as_str() {
                "claude" => fold_usage(path, fold_claude),
                "omp" => fold_usage(path, fold_omp),
                "codex" => fold_usage(path, fold_codex),
                // Pre-summed on the candidate; nothing to fold.
                "opencode" => c.usage.clone().unwrap_or_default(),
                _ => Usage::default(),
            },
            _ => Usage::default(),
        };
        let profile = c
            .path
            .as_deref()
            .map(|p| crate::profiles::profile_of_path(&home, p))
            .unwrap_or_else(|| crate::profiles::DEFAULT_ID.to_string());
        out.push(AgentSessionUsage {
            session_id: c.session_id,
            agent: c.agent,
            profile,
            cwd: c.cwd,
            title: c.title,
            model: usage.model,
            input_tokens: usage.input,
            output_tokens: usage.output,
            cache_read_tokens: usage.cache_read,
            cache_creation_tokens: usage.cache_creation,
            // A transcript-derived cost (omp) beats a statusLine-derived one
            // only because omp has no statusLine; in practice at most one of
            // the two is ever set.
            cost: usage.cost.or(c.cost),
            turns: usage.turns,
            updated: c.updated,
            supported,
        });
    }
    // A supported session with no parsed turns spent nothing — drop it as noise.
    // Unsupported rows are kept so the panel can name what it can't measure.
    out.retain(|u| !u.supported || u.turns > 0);
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    Ok(out)
}

// ---------- subscription plan limits ----------
//
// Spend (above) and headroom (here) are different questions with different
// answers. No amount of token counting yields "you have used 18% of your
// 5-hour window" — only the provider knows the denominator, and it tells the
// CLI, not us. So each CLI needs its own route:
//
//   codex  — writes `rate_limits` into the rollout JSONL, right beside the
//            token counts we already fold. Free; nothing to install.
//   claude — exposes it only to a statusLine command, which is why canopy-hook
//            has a `--statusline` mode. It drops a snapshot in
//            ~/.canopy/plan-usage/claude.json and we read that here.
//
// Both share one caveat worth designing around: the numbers exist only after a
// *successful* API response. A request rejected for hitting the limit carries
// no limit headers, so the moment the user most wants the chip is the moment
// the live value goes missing. Snapshots are therefore persistent and stamped
// with `observed` — the frontend shows the last known value with its age
// rather than blanking.

/// One rolling limit window. `label` is pre-formatted ("5h", "7d") because the
/// providers disagree on how to express the period and the chip should not
/// carry that translation.
#[derive(Serialize, Clone)]
pub struct PlanWindow {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<u64>,
}

/// A CLI's subscription headroom. Absent entirely for CLIs that have no plan
/// concept or expose nothing — never synthesized as zeros, which would read as
/// "plenty left" when the truth is "unknown".
#[derive(Serialize, Clone)]
pub struct PlanUsage {
    pub agent: String,
    /// Which account these limits belong to — they are per subscription.
    pub profile: String,
    /// The subscription's name when we can name it ("default_claude_max_20x",
    /// "free"), for labelling only.
    pub plan: Option<String>,
    pub windows: Vec<PlanWindow>,
    /// Prepaid balance, where the provider bills that way rather than by window.
    pub credits: Option<f64>,
    /// When these numbers were true. Drives the staleness note in the UI.
    pub observed: u64,
}

/// Human label for a rolling window given its length in minutes.
fn window_label(minutes: u64) -> String {
    match minutes {
        60 => "1h".into(),
        300 => "5h".into(),
        1440 => "24h".into(),
        10080 => "7d".into(),
        43200 => "30d".into(),
        m if m % 1440 == 0 => format!("{}d", m / 1440),
        m if m % 60 == 0 => format!("{}h", m / 60),
        m => format!("{m}m"),
    }
}

/// Snapshots dropped by canopy-hook --statusline (currently Claude's only
/// route). One file per agent; unknown agents are passed through unread so a
/// future CLI needs no change here.
fn stored_plan_usage(home: &str) -> Vec<PlanUsage> {
    let dir = std::path::PathBuf::from(home).join(".canopy/plan-usage");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let windows: Vec<PlanWindow> = v["windows"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|w| {
                        Some(PlanWindow {
                            label: w["label"].as_str()?.to_string(),
                            used_percent: w["used_percent"].as_f64()?,
                            resets_at: w["resets_at"].as_u64(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        if windows.is_empty() {
            continue;
        }
        out.push(PlanUsage {
            agent: v["agent"].as_str().unwrap_or("").to_string(),
            // From the payload, not the file name.
            profile: v["profile"]
                .as_str()
                .unwrap_or(crate::profiles::DEFAULT_ID)
                .to_string(),
            plan: v["plan"].as_str().map(|s| s.to_string()),
            windows,
            credits: v["credits"].as_f64(),
            observed: v["observed"].as_u64().unwrap_or(0),
        });
    }
    out
}

/// Codex's limits, read from the requested session's rollout when one is active,
/// or from the newest rollout that carries them for account-wide callers.
///
/// Scans newest-first and stops at the first populated snapshot: a session that
/// only ever got rate-limited writes `primary: null`, so "newest file" and
/// "newest usable number" are not the same file. The schema has already
/// changed once in the field (`limit_id`/`plan_type` appeared, `primary` became
/// nullable), so every field is treated as optional.
fn codex_plan_usage(
    cfg: &str,
    profile: &str,
    preferred_session_id: Option<&str>,
) -> Option<PlanUsage> {
    use std::io::{BufRead, BufReader};
    const MAX_FILES: usize = 40;
    let root = std::path::PathBuf::from(cfg).join(".codex/sessions");
    let mut files: Vec<(u64, std::path::PathBuf)> = Vec::new();
    collect_jsonl(&root, 4, &mut files);
    // A rollout's UUID is the Codex session id. Filter before the global file
    // cap: a long-running active session can easily have more than forty newer
    // rollouts beside it, but its own percentage remains the one shown by
    // `codex /status` in that terminal.
    if let Some(session_id) = preferred_session_id.filter(|id| !id.is_empty()) {
        let suffix = format!("-{session_id}.jsonl");
        files.retain(|(_, path)| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(&suffix))
        });
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(MAX_FILES);

    for (mtime, path) in files {
        let Ok(f) = std::fs::File::open(&path) else {
            continue;
        };
        // Last populated snapshot in this file wins: within a session the
        // counters only move forward.
        let mut best: Option<PlanUsage> = None;
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            if !line.contains("\"rate_limits\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let rl = &v["payload"]["rate_limits"];
            if rl.is_null() {
                continue;
            }
            let mut windows = Vec::new();
            for slot in ["primary", "secondary"] {
                let w = &rl[slot];
                let (Some(used), Some(minutes)) =
                    (w["used_percent"].as_f64(), w["window_minutes"].as_u64())
                else {
                    continue;
                };
                windows.push(PlanWindow {
                    label: window_label(minutes),
                    used_percent: used,
                    resets_at: w["resets_at"].as_u64(),
                });
            }
            if windows.is_empty() {
                continue;
            }
            let credits = &rl["credits"];
            best = Some(PlanUsage {
                agent: "codex".into(),
                profile: profile.to_string(),
                plan: rl["plan_type"]
                    .as_str()
                    .or_else(|| rl["limit_id"].as_str())
                    .map(|s| s.to_string()),
                windows,
                credits: credits["has_credits"]
                    .as_bool()
                    .unwrap_or(false)
                    .then(|| credits["balance"].as_f64())
                    .flatten(),
                observed: mtime,
            });
        }
        if best.is_some() {
            return best;
        }
    }
    None
}

/// Subscription headroom per CLI, for the status-tray plan chip and the
/// Statistics panel. Only CLIs that actually report appear in the result.
#[tauri::command]
pub async fn plan_usage(session_id: Option<String>) -> Result<Vec<PlanUsage>, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let session_id = session_id.filter(|id| !id.is_empty());
    let mut out = stored_plan_usage(&home);
    // Codex is read live; drop any stale stored copy, per profile.
    for (id, root) in crate::profiles::roots(&home) {
        let codex = codex_plan_usage(&root.to_string_lossy(), &id, session_id.as_deref());
        // When a session was named, silence is safer than borrowing a cached
        // percentage from another session/profile and presenting it as this
        // tab's value.
        if session_id.is_some() || codex.is_some() {
            out.retain(|p| !(p.agent == "codex" && p.profile == id));
        }
        if let Some(codex) = codex {
            out.push(codex);
        }
    }
    out.sort_by(|a, b| (&a.agent, &a.profile).cmp(&(&b.agent, &b.profile)));
    Ok(out)
}

/// Single-quote a string for a POSIX shell. Airtight for arbitrary content:
/// inside single quotes the shell interprets nothing, and the only character
/// that can end the quoting is escaped by closing, escaping, and reopening.
pub(crate) fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Normalise a probe candidate, or None if it isn't one.
///
/// This replaced an `is_alphanumeric() || '-' || '_'` whitelist. That guard was
/// there because the name lands in a shell line unquoted — but it also silently
/// failed every binary override that is a path (`/opt/acme/bin/claude`) or has a
/// dot in it, reporting a CLI the user definitely has as not installed. Quoting
/// makes injection impossible, so the remaining checks are only about the value
/// being one sane token: control characters would corrupt the line-based output
/// parsing, and whitespace means arguments were smuggled into a field that must
/// name a single executable.
///
/// A leading `~/` is expanded here because it is inside quotes by the time the
/// shell sees it, where tilde expansion does not happen.
pub(crate) fn probe_target(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() || s.chars().any(char::is_control) {
        return None;
    }
    // The one-token rule applies to a bare command name, where whitespace can
    // only mean arguments were smuggled into a field that must name a single
    // executable. A *path* is different: `C:\Program Files\Acme\Claude.exe` is
    // the standard enterprise install location on Windows, and refusing it
    // reports a CLI the user definitely has as not installed — the same failure
    // the charset whitelist caused, moved one guard along.
    let path_shaped = s.contains('/') || s.contains('\\');
    if !path_shaped && s.split_whitespace().count() != 1 {
        return None;
    }
    match s.strip_prefix("~/") {
        Some(rest) => Some(format!("{}/{rest}", std::env::var("HOME").ok()?)),
        None => Some(s.to_string()),
    }
}

/// Check which commands exist on the user's login-shell PATH (GUI apps don't
/// inherit it). Used by the agent-CLI launcher to offer launch vs. install.
///
/// A command may also be an absolute or `~/`-relative path, which is how a
/// rebound CLI (Settings → Agents) names an enterprise build installed outside
/// PATH. `command -v` answers for both: given a path it reports it when it is
/// executable, and fails when it is not.
#[tauri::command]
pub async fn which_check(commands: Vec<String>) -> Result<HashMap<String, bool>, String> {
    // A login shell is a blocking child; keep it off the async runtime's
    // workers, which also serve every other command the webview is awaiting.
    tokio::task::spawn_blocking(move || which_installed(&commands))
        .await
        .map_err(|error| format!("install probe task failed: {error}"))?
}

/// Printed after every probe line. A probe that never reached it did not run
/// to completion, and its silence must not read as "nothing is installed".
/// It contains spaces and no slash, so no probed name can equal it:
/// `probe_target` refuses a bare name with whitespace.
const PROBE_DONE: &str = "canopy probe complete";

/// Backoff between attempts when the probe could not run at all. Admission is
/// refused only while the capture queue is full, which is a startup burst
/// (restored terminals, version probes); it drains in well under a second.
const PROBE_RETRY_DELAYS_MS: [u64; 3] = [150, 400, 1000];

/// The sync core: spawning a login shell is slow enough that the startup health
/// check wants to do it once, off the main thread, rather than per agent.
///
/// `Err` means the probe could not answer, not that the commands are missing.
/// Folding a failed probe into "all false" is what made installed tools show
/// install badges and a missing-Git banner whenever the capture queue was busy.
fn which_installed(commands: &[String]) -> Result<HashMap<String, bool>, String> {
    let mut attempt = 0;
    loop {
        match which_installed_once(commands) {
            Ok(result) => return Ok(result),
            Err(error) if attempt < PROBE_RETRY_DELAYS_MS.len() => {
                std::thread::sleep(std::time::Duration::from_millis(
                    PROBE_RETRY_DELAYS_MS[attempt],
                ));
                attempt += 1;
                log::debug!("install probe retry {attempt}: {error}");
            }
            Err(error) => {
                log::warn!("install probe failed for {commands:?}: {error}");
                return Err(error);
            }
        }
    }
}

fn which_installed_once(commands: &[String]) -> Result<HashMap<String, bool>, String> {
    let mut result: HashMap<String, bool> = commands.iter().map(|c| (c.clone(), false)).collect();
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let script = commands
            .iter()
            .filter_map(|c| probe_target(c).map(|t| (c, t)))
            // Echo the caller's original spelling, not the expanded target: it
            // is the key the caller looks the answer up under.
            .map(|(orig, target)| {
                format!(
                    "command -v {} >/dev/null 2>&1 && printf '%s\\n' {}",
                    sh_quote(&target),
                    sh_quote(orig)
                )
            })
            .chain(std::iter::once(format!(
                "printf '%s\\n' {}",
                sh_quote(PROBE_DONE)
            )))
            .collect::<Vec<_>>()
            .join("; ");
        let mut command = std::process::Command::new(shell);
        command.args(["-lc", &script]);
        let out = crate::process_capture::output(&mut command, 1024 * 1024)?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        // A profile that exits early, a shell killed mid-run, or a truncated
        // capture all end before the sentinel.
        if out.stdout_truncated || !stdout.lines().any(|line| line.trim() == PROBE_DONE) {
            return Err(format!(
                "login shell ended before the probe finished ({}): {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        for line in stdout
            .lines()
            .map(str::trim)
            .filter(|line| *line != PROBE_DONE)
        {
            if let Some(found) = result.get_mut(line) {
                *found = true;
            }
        }
    }
    #[cfg(windows)]
    {
        // No login shell on Windows; `where <cmd>` (where.exe on PATH) exits 0
        // when the command is found. No quoting needed and no charset guard:
        // the argument is passed to the process directly, never through a shell.
        // A command given as a path is answered by the filesystem instead —
        // `where` only searches PATH and would miss it.
        for c in commands {
            let Some(target) = probe_target(c) else {
                continue;
            };
            let ok = if target.contains('\\') || target.contains('/') {
                // PATHEXT, the way the shell that launches it would: an npm
                // shim is `claude.cmd`, so a path written without an extension
                // is on disk under a name `is_file` alone never sees, and the
                // probe would say "not installed" about something that launches
                // fine.
                std::path::Path::new(&target).is_file()
                    || std::env::var("PATHEXT")
                        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
                        .split(';')
                        .filter(|e| !e.is_empty())
                        .any(|ext| std::path::Path::new(&format!("{target}{ext}")).is_file())
            } else {
                let mut command = std::process::Command::new("where");
                command.no_console_window().arg(&target);
                // A capture that could not run is no answer; only `where`'s
                // own exit status says whether the command exists.
                crate::process_capture::output(&mut command, 1024 * 1024)?
                    .status
                    .success()
            };
            if let Some(found) = result.get_mut(c) {
                *found = ok;
            }
        }
    }
    Ok(result)
}

/// The donor CLIs whose model catalogue Canopy is allowed to read, and the
/// exact argv it may run for each. The frontend names a donor; it never names a
/// command. That is the whole point of the table: `model_catalog` is a shell-out
/// reachable from the webview, so the argv has to be fixed here rather than
/// travelling in from the caller, or the command becomes arbitrary execution
/// wearing a model-list costume.
///
/// `pty` marks a donor that aborts on a non-tty stdin. Nothing runs those yet —
/// see the guard in `model_catalog` — so the entry is a declaration of what the
/// donor needs, not a claim that it works.
const MODEL_DONORS: &[(&str, &[&[&str]], bool)] = &[
    // `omp models --json` — omp's own refreshed catalogue, with one entry per
    // model and a `provider` field to filter on. ~0.8s, no tty needed.
    ("omp", &[&["models", "--json"]], false),
    // CLIs that enumerate their own account-specific models without a PTY,
    // used by canopy_spawn_agent to match friendly names (e.g. "neon", "sonnet 5.5").
    ("agy", &[&["models"]], false),
    ("opencode", &[&["models"]], false),
    ("cursor", &[&["--list-models"]], false),
    ("kiro", &[&["chat", "--list-models"]], false),
    ("grok", &[&["models"]], false),
    // `aider --list-models <substr>` — LiteLLM's static registry, so it answers
    // for every vendor rather than only the ones the user holds a key for. It
    // exits with an uncaught OSError when stdin is not a terminal, and takes
    // several seconds even when it works.
    (
        "aider",
        &[
            &["--list-models", "claude"],
            &["--list-models", "gpt-5"],
            &["--list-models", "gemini-3"],
        ],
        true,
    ),
];

/// Read a donor CLI's model catalogue: stdout of one allowlisted command, or
/// None when the donor isn't installed, isn't allowlisted, needs a tty, or took
/// too long. Every one of those is "no catalogue today", and the caller draws
/// its checked-in seed instead — a donor must never be able to blank the menu.
#[tauri::command]
pub async fn model_catalog(donor: String, query: usize) -> Option<String> {
    let (_, argvs, needs_pty) = MODEL_DONORS.iter().find(|(a, _, _)| *a == donor)?;
    // Declared but not driven: collecting output from a pty donor means running
    // it through the pty subsystem, which is a different piece of work. Until
    // then, saying no is correct — a donor that reliably fails is not one to run
    // on every tray open.
    if *needs_pty {
        return None;
    }
    let argv: Vec<String> = argvs.get(query)?.iter().map(|s| s.to_string()).collect();
    let target = probe_target(&donor)?;
    tokio::task::spawn_blocking(move || run_donor(&target, &argv))
        .await
        .ok()
        .flatten()
}

/// Run one donor command and return its stdout, bounded in time. A donor that
/// hangs must not hold the tray open, so the wait is capped and a timeout is
/// reported the same way as "not installed".
fn run_donor(target: &str, argv: &[String]) -> Option<String> {
    /// Generous next to omp's measured 0.8s, tight enough that a wedged donor
    /// is noticed rather than waited on.
    const BUDGET: Duration = Duration::from_secs(10);
    let (tx, rx) = std::sync::mpsc::channel();
    let (t, a) = (target.to_string(), argv.to_vec());
    thread::spawn(move || {
        #[cfg(unix)]
        let out = {
            // A login shell, for the same reason which_installed uses one: a
            // GUI app does not inherit the user's PATH, so a donor installed by
            // homebrew or pipx is invisible without it.
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let line = std::iter::once(sh_quote(&t))
                .chain(a.iter().map(|s| sh_quote(s)))
                .collect::<Vec<_>>()
                .join(" ");
            let mut command = std::process::Command::new(shell);
            command.args(["-lc", &line]);
            crate::process_capture::output(&mut command, 1024 * 1024)
        };
        #[cfg(windows)]
        let out = {
            let mut command = std::process::Command::new(&t);
            command.no_console_window().args(&a);
            crate::process_capture::output(&mut command, 1024 * 1024)
        };
        let _ = tx.send(
            out.ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned()),
        );
    });
    rx.recv_timeout(BUDGET).ok().flatten()
}

/// One CLI's version pair: what's on disk vs what its registry publishes.
/// Either side is None when unknown — not installed, unparseable output, no
/// registry to ask, or the probe timed out.
#[derive(Serialize, Clone, Default)]
pub struct CliVersions {
    pub installed: Option<String>,
    pub latest: Option<String>,
    /// Package manager that owns the binary, when detectable ("homebrew"). The
    /// install source, not a hardcoded assumption, decides both where "latest"
    /// comes from and which upgrade command actually works.
    #[serde(rename = "managedBy", skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
    /// Upgrade command matched to the install source (e.g. `brew upgrade
    /// claude-code`); None falls back to the CLI's own updater.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<String>,
}

#[derive(serde::Deserialize)]
pub struct CliVersionQuery {
    pub bin: String,
    /// Canonical npm package for manager-specific upgrades. A resolved binary
    /// can belong to npm or pnpm even when the CLI's self-updater chooses the
    /// other store, leaving the PATH winner unchanged.
    #[serde(rename = "npmPackage")]
    pub npm_package: Option<String>,
    /// Registry JSON endpoint carrying the newest version (npm `/latest` doc
    /// or PyPI `/json`). None skips the network fetch — the frontend passes
    /// None both for registry-less CLIs and when its latest-cache is fresh.
    #[serde(rename = "latestUrl")]
    pub latest_url: Option<String>,
    /// PyPI distribution that ships the CLI (`aider-chat`), for a Python CLI.
    /// The console script names the interpreter that owns it, so the upgrade
    /// can target that environment instead of whatever `python3` is on PATH.
    #[serde(rename = "pythonPackage", default)]
    pub python_package: Option<String>,
}

/// First `x.y[.z…]` token in `s` where every dot-segment is numeric. Hand
/// rolled because it is the only pattern match in the codebase — not worth a
/// regex dependency. Splitting on anything that isn't a digit or a dot means
/// prerelease suffixes ("1.2.3-beta") yield their release core ("1.2.3").
fn first_version_token(s: &str) -> Option<String> {
    for tok in s.split(|c: char| !c.is_ascii_digit() && c != '.') {
        let tok = tok.trim_matches('.');
        if tok.is_empty() {
            continue;
        }
        let segs: Vec<&str> = tok.split('.').collect();
        if segs.len() >= 2
            && segs
                .iter()
                .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(tok.to_string());
        }
    }
    None
}

/// The Homebrew package name for a canonicalized binary path, and whether it
/// is a cask. `None` when the path isn't inside a Homebrew prefix — the binary
/// came from npm, pip, a native installer, or a manual build, so its own
/// updater (not `brew`) is the right upgrade route. A brew binary in `.../bin`
/// symlinks into `Cellar/<formula>/…` or `Caskroom/<cask>/…`; the segment right
/// after that marker is the package name.
fn brew_pkg(path: &str) -> Option<(String, bool)> {
    let (at, is_cask) = if let Some(i) = path.find("/Cellar/") {
        (i + "/Cellar/".len(), false)
    } else if let Some(i) = path.find("/Caskroom/") {
        (i + "/Caskroom/".len(), true)
    } else {
        return None;
    };
    let pkg = path[at..].split('/').next()?;
    // Names are conservative; anything odd must not reach the shell line below.
    if pkg.is_empty()
        || !pkg
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.@+".contains(c))
    {
        return None;
    }
    Some((pkg.to_string(), is_cask))
}

fn node_package_manager(path: &str) -> Option<&'static str> {
    let path = path.replace('\\', "/");
    if path.contains("/.pnpm/") || path.contains("/pnpm/global/") {
        Some("pnpm")
    } else if path.contains("/node_modules/") {
        Some("npm")
    } else {
        None
    }
}

/// The upgrade route for a Python console script, from where it lives and the
/// interpreter its shebang names. pipx and uv keep each tool in its own venv
/// and must do the upgrade themselves (pipx records the spec, uv pins the
/// interpreter); anything else is upgraded with the exact command aider's own
/// `--upgrade` runs — `<sys.executable> -m pip install --upgrade
/// --upgrade-strategy only-if-needed aider-chat` (aider/utils.py
/// get_pip_install, read from aider 0.86.2 on 2026-10-26) — minus aider's
/// interactive "Run pip install?" confirm. Using the shebang interpreter is
/// what keeps that inside the tool's venv rather than a system `python3`. A
/// relative shebang (`/usr/bin/env python3`) names no specific environment, so
/// it yields nothing rather than a guess.
pub(crate) fn python_update_command(
    path: &str,
    shebang: Option<&str>,
    package: &str,
) -> Option<(&'static str, String)> {
    if package.is_empty()
        || !package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return None;
    }
    let path = path.replace('\\', "/");
    if path.contains("/pipx/venvs/") {
        return Some(("pipx", format!("pipx upgrade {package}")));
    }
    if path.contains("/uv/tools/") {
        return Some(("uv", format!("uv tool upgrade {package}")));
    }
    let interpreter = shebang?.strip_prefix("#!")?.split_whitespace().next()?;
    let name = interpreter.rsplit('/').next().unwrap_or("");
    if !interpreter.starts_with('/') || !name.starts_with("python") {
        return None;
    }
    Some((
        "pip",
        format!(
            "{} -m pip install --upgrade --upgrade-strategy only-if-needed {package}",
            sh_quote(interpreter)
        ),
    ))
}

/// First line of a file when it is a `#!` line — read with a small cap, so a
/// native binary is never slurped just to learn it has no shebang.
fn read_shebang(path: &str) -> Option<String> {
    use std::io::Read;
    let mut head = [0u8; 512];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let text = String::from_utf8_lossy(&head[..n]);
    text.starts_with("#!")
        .then(|| text.lines().next().unwrap_or("").to_string())
}

fn node_update_command(manager: &str, package: &str) -> Option<String> {
    if package.is_empty()
        || !package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "@/._-".contains(c))
    {
        return None;
    }
    match manager {
        "npm" => Some(format!("npm install -g {package}")),
        "pnpm" => Some(format!("pnpm add -g {package}")),
        _ => None,
    }
}

/// Installed vs latest versions for the agent CLIs. Installed comes from
/// `<bin> --version` on the login-shell PATH (GUI apps don't inherit it);
/// latest from the CLI's registry via curl — the app deliberately has no HTTP
/// stack, and the webview CSP blocks registry origins, so the system curl is
/// the transport. Probes run concurrently and are individually timeboxed: one
/// hung `--version` must not wedge the whole launcher refresh.
#[tauri::command]
pub async fn cli_versions(queries: Vec<CliVersionQuery>) -> HashMap<String, CliVersions> {
    let mut out: HashMap<String, CliVersions> = queries
        .iter()
        .map(|q| (q.bin.clone(), CliVersions::default()))
        .collect();
    #[cfg(unix)]
    {
        let mut tasks = Vec::new();
        for q in queries {
            tasks.push(tokio::spawn(async move {
                let mut v = CliVersions::default();
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
                // Same normalisation as which_check — the name lands in a shell
                // line, where quoting (not a charset whitelist) makes it safe.
                if let Some(target) = probe_target(&q.bin) {
                    let qb = sh_quote(&target);
                    // One login shell (the costly part) yields both the version
                    // string and the resolved binary path, split on a sentinel —
                    // the path is how we learn who installed it.
                    let mut probe_command = tokio::process::Command::new(&shell);
                    probe_command
                        .args([
                            "-lc",
                            &format!(
                                "{qb} --version 2>&1; echo '@@P@@'; command -v {qb} 2>/dev/null"
                            ),
                        ])
                        .kill_on_drop(true);
                    let probe =
                        crate::process_capture::tokio_output(&mut probe_command, 1024 * 1024);
                    if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(10), probe).await {
                        let out = String::from_utf8_lossy(&o.stdout);
                        let (ver, path) = out.split_once("@@P@@").unwrap_or((out.as_ref(), ""));
                        v.installed = first_version_token(ver);
                        let canonical = std::fs::canonicalize(path.trim())
                            .ok()
                            .map(|c| c.to_string_lossy().to_string());
                        if let Some((pkg, is_cask)) = canonical.as_deref().and_then(brew_pkg) {
                            v.managed_by = Some("homebrew".into());
                            v.update = Some(if is_cask {
                                format!("brew upgrade --cask {pkg}")
                            } else {
                                format!("brew upgrade {pkg}")
                            });
                            // Latest from brew's tap (its notion of newest, which
                            // the install actually tracks), refreshed only when
                            // the frontend asks — same gate as the registry path.
                            if q.latest_url.is_some() {
                                let flag = if is_cask { "--cask " } else { "" };
                                let mut info_command = tokio::process::Command::new(&shell);
                                info_command
                                    .args([
                                        "-lc",
                                        &format!("brew info --json=v2 {flag}{pkg} 2>/dev/null"),
                                    ])
                                    .kill_on_drop(true);
                                let info = crate::process_capture::tokio_output(
                                    &mut info_command,
                                    4 * 1024 * 1024,
                                );
                                if let Ok(Ok(o)) =
                                    tokio::time::timeout(Duration::from_secs(10), info).await
                                {
                                    if let Ok(j) =
                                        serde_json::from_slice::<serde_json::Value>(&o.stdout)
                                    {
                                        v.latest = j
                                            .pointer("/formulae/0/versions/stable")
                                            .and_then(|x| x.as_str())
                                            .or_else(|| {
                                                j.pointer("/casks/0/version")
                                                    .and_then(|x| x.as_str())
                                            })
                                            .and_then(first_version_token);
                                    }
                                }
                            }
                        } else if let Some(manager) =
                            canonical.as_deref().and_then(node_package_manager)
                        {
                            v.managed_by = Some(manager.into());
                            v.update = q
                                .npm_package
                                .as_deref()
                                .and_then(|pkg| node_update_command(manager, pkg));
                        } else if let (Some(path), Some(pkg)) =
                            (canonical.as_deref(), q.python_package.as_deref())
                        {
                            if let Some((manager, update)) =
                                python_update_command(path, read_shebang(path).as_deref(), pkg)
                            {
                                v.managed_by = Some(manager.into());
                                v.update = Some(update);
                            }
                        }
                    }
                }
                // npm/pnpm installs still compare against npm's registry. Only
                // Homebrew has its own version stream, populated above.
                if v.managed_by.as_deref() != Some("homebrew") {
                    if let Some(url) = q.latest_url.filter(|u| u.starts_with("https://")) {
                        let mut fetch_command = tokio::process::Command::new("curl");
                        fetch_command
                            .args(["-fsSL", "-m", "8", url.as_str()])
                            .kill_on_drop(true);
                        let fetch = crate::process_capture::tokio_output(
                            &mut fetch_command,
                            4 * 1024 * 1024,
                        );
                        if let Ok(Ok(o)) =
                            tokio::time::timeout(Duration::from_secs(10), fetch).await
                        {
                            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&o.stdout)
                            {
                                // npm `/latest` → top-level "version"; PyPI → info.version.
                                v.latest = json
                                    .get("version")
                                    .and_then(|x| x.as_str())
                                    .or_else(|| {
                                        json.pointer("/info/version").and_then(|x| x.as_str())
                                    })
                                    .and_then(first_version_token);
                            }
                        }
                    }
                }
                (q.bin, v)
            }));
        }
        for t in tasks {
            if let Ok((bin, v)) = t.await {
                out.insert(bin, v);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = queries;
    out
}

/// Kill an arbitrary process (used by the Agents panel / runaway guard for
/// killing a specific process inside a session without tearing the session down).
#[tauri::command]
pub async fn kill_process(pid: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        if result == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error().to_string())
        }
    }
    #[cfg(windows)]
    {
        Err("not implemented on windows".into())
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    #[test]
    fn the_install_probe_is_reused_for_a_few_minutes_only() {
        let bins = vec!["claude".to_string()];
        let installed = HashMap::from([("claude".to_string(), true)]);
        let t0 = std::time::Instant::now();
        remember_installed(bins.clone(), installed.clone(), t0);
        let ttl = Some(INSTALLED_TTL);
        assert_eq!(
            cached_installed(&bins, t0 + INSTALLED_TTL / 2, ttl),
            Some(installed.clone())
        );
        assert_eq!(cached_installed(&bins, t0 + INSTALLED_TTL, ttl), None);
        // A failed probe falls back to the last good answer, however old.
        assert_eq!(
            cached_installed(&bins, t0 + INSTALLED_TTL * 10, None),
            Some(installed)
        );
        assert_eq!(cached_installed(&["codex".to_string()], t0, None), None);
    }

    /// A scratch home with the hook helper in place — every installer refuses
    /// to write without one. Named per test so the suite can run in parallel,
    /// and no test mutates the process's HOME.
    fn scratch_home(name: &str) -> std::path::PathBuf {
        let home =
            std::env::temp_dir().join(format!("canopy-integration-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".canopy/bin")).unwrap();
        std::fs::write(home.join(".canopy/bin/canopy-hook"), "#!/bin/sh\n").unwrap();
        // Antigravity's installer refuses to configure a CLI that has never
        // run, so its directory has to exist for agy to be a usable subject.
        // Its presence is not an integration — nothing here is set up yet.
        std::fs::create_dir_all(home.join(".gemini/antigravity-cli")).unwrap();
        home
    }

    fn write(path: &std::path::Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    // ---- read_json_config -------------------------------------------------

    /// The bug this whole hardening pass came from: Antigravity ships a 0-byte
    /// `~/.gemini/config/mcp_config.json`, and treating "exists but empty" as
    /// corruption made MCP setup fail on a machine where nothing was wrong.
    #[test]
    fn an_empty_config_file_reads_as_no_config_at_all() {
        let home = scratch_home("empty-read");
        let path = home.join("empty.json");
        for body in ["", "   ", "\n\n"] {
            write(&path, body);
            assert_eq!(
                read_json_config(&path).unwrap(),
                serde_json::json!({}),
                "{body:?} should read as an empty config"
            );
        }
        std::fs::remove_file(&path).unwrap();
        assert_eq!(read_json_config(&path).unwrap(), serde_json::json!({}));
    }

    /// Content we can't parse is a different thing entirely: somebody wrote it,
    /// and overwriting it would destroy their configuration.
    #[test]
    fn malformed_config_is_refused_rather_than_overwritten() {
        let home = scratch_home("bad-read");
        let path = home.join("bad.json");
        write(&path, "{ not json");
        let err = read_json_config(&path).unwrap_err();
        assert!(err.contains("is not valid JSON"), "{err}");
        assert!(
            err.contains("bad.json"),
            "the error must name the file: {err}"
        );
    }

    // ---- upsert_json_mcp --------------------------------------------------

    #[test]
    fn registering_into_an_empty_file_succeeds() {
        let home = scratch_home("empty-upsert");
        let path = home.join(".gemini/config/mcp_config.json");
        write(&path, "");
        let want = canopy_mcp_command(&helper_path_in(home.to_str().unwrap()));
        assert_eq!(
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry),
            Ok(true)
        );
        let cfg = read_json_config(&path).unwrap();
        assert!(is_canopy_mcp_entry(&cfg["mcpServers"]["canopy"]));
    }

    #[test]
    fn registering_twice_writes_once() {
        let home = scratch_home("idempotent");
        let path = home.join("cfg.json");
        let want = canopy_mcp_command(&helper_path_in(home.to_str().unwrap()));
        assert_eq!(
            upsert_json_mcp(
                path.clone(),
                "mcpServers",
                want.clone(),
                is_canopy_mcp_entry
            ),
            Ok(true)
        );
        assert_eq!(
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry),
            Ok(false),
            "an unchanged config must report no change"
        );
    }

    /// Other people's servers are not ours to move.
    #[test]
    fn sibling_servers_survive_registration() {
        let home = scratch_home("siblings");
        let path = home.join("cfg.json");
        write(
            &path,
            r#"{"mcpServers":{"docker":{"command":"docker","args":["mcp"]}},"theme":"dark"}"#,
        );
        let want = canopy_mcp_command(&helper_path_in(home.to_str().unwrap()));
        upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry).unwrap();
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(cfg["mcpServers"]["docker"]["command"], "docker");
        assert_eq!(cfg["theme"], "dark", "unrelated keys must survive");
        assert!(is_canopy_mcp_entry(&cfg["mcpServers"]["canopy"]));
    }

    /// Setup runs on every launch, so anything it overwrites it overwrites
    /// forever. `enabled: false` is OpenCode's documented way to switch a
    /// server off — turning it back on at each start is the app fighting the
    /// user, silently.
    #[test]
    fn the_users_own_keys_on_our_entry_survive_a_re_register() {
        let home = scratch_home("keeps-user-keys");
        let path = home.join("cfg.json");
        let helper = helper_path_in(home.to_str().unwrap());
        write(
            &path,
            &format!(
                r#"{{"mcpServers":{{"canopy":{{"command":"{}","args":["--mcp"],"enabled":false,"timeout":90}}}}}}"#,
                helper.to_string_lossy().replace('\\', "\\\\")
            ),
        );
        let want = canopy_mcp_command(&helper);
        assert_eq!(
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry),
            Ok(false),
            "nothing of ours changed, so nothing should be written"
        );
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(cfg["mcpServers"]["canopy"]["enabled"], false);
        assert_eq!(cfg["mcpServers"]["canopy"]["timeout"], 90);
    }

    /// The same rule when the helper *has* moved: our keys are refreshed, the
    /// user's are carried across.
    #[test]
    fn a_rewrite_refreshes_our_keys_and_keeps_theirs() {
        let home = scratch_home("rewrite-keeps-user-keys");
        let path = home.join("cfg.json");
        write(
            &path,
            r#"{"mcpServers":{"canopy":{"command":"/old/canopy-hook","args":["--mcp"],"enabled":false}}}"#,
        );
        let helper = helper_path_in(home.to_str().unwrap());
        let want = canopy_mcp_command(&helper);
        assert_eq!(
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry),
            Ok(true)
        );
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(
            cfg["mcpServers"]["canopy"]["command"].as_str(),
            helper.to_str()
        );
        assert_eq!(cfg["mcpServers"]["canopy"]["enabled"], false);
    }

    /// The CLI the "app fights me" report was actually about: OpenCode's own
    /// switch for turning a server off. It must survive a launch, which means
    /// `enabled` must not be a key setup writes.
    #[test]
    fn a_disabled_opencode_server_stays_disabled() {
        let home = scratch_home("opencode-disabled");
        let h = home.to_str().unwrap();
        let path = home.join(".config/opencode/opencode.json");
        setup_opencode_mcp(h, h).unwrap();
        // The user switches it off, the documented way.
        let mut cfg = read_json_config(&path).unwrap();
        cfg["mcp"]["canopy"]["enabled"] = serde_json::json!(false);
        write(&path, &serde_json::to_string_pretty(&cfg).unwrap());
        // Next launch.
        setup_opencode_mcp(h, h).unwrap();
        assert_eq!(
            read_json_config(&path).unwrap()["mcp"]["canopy"]["enabled"],
            false
        );
    }

    #[test]
    fn cursor_setup_preserves_foreign_hooks_and_registers_mcp() {
        let home = scratch_home("cursor-setup");
        let h = home.to_str().unwrap();
        let hooks = home.join(".cursor/hooks.json");
        write(
            &hooks,
            r#"{"version":1,"theme":"dark","hooks":{"stop":[{"command":"notify-me"}]}}"#,
        );

        let first = setup_agent_in("cursor", h, h).unwrap();
        let second = setup_agent_in("cursor", h, h).unwrap();
        assert!(first.ok && second.ok);
        let config = read_json_config(&hooks).unwrap();
        assert_eq!(config["theme"], "dark");
        assert!(config["hooks"]["stop"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["command"] == "notify-me"));
        assert!(hooks_are_ours_in("cursor", h, h));
        let mcp = read_json_config(&home.join(".cursor/mcp.json")).unwrap();
        assert!(is_canopy_mcp_entry(&mcp["mcpServers"]["canopy"]));
    }

    #[test]
    fn grok_setup_installs_grouped_hooks_and_toml_mcp() {
        let home = scratch_home("grok-setup");
        let h = home.to_str().unwrap();

        let first = setup_agent_in("grok", h, h).unwrap();
        let second = setup_agent_in("grok", h, h).unwrap();
        assert!(first.ok && second.ok);
        assert!(hooks_are_ours_in("grok", h, h));
        let hooks = read_json_config(&home.join(".grok/hooks/canopy.json")).unwrap();
        assert_eq!(hooks["hooks"]["Notification"][0]["matcher"], "idle_prompt");
        assert_eq!(
            hooks["hooks"]["Notification"][1]["matcher"],
            "permission_prompt"
        );
        let mcp = std::fs::read_to_string(home.join(".grok/config.toml")).unwrap();
        assert!(mcp.contains("[mcp_servers.canopy]"));
        assert!(mcp.contains("canopy-hook"));
    }

    #[test]
    fn kiro_setup_installs_a_canopy_agent_with_hooks_and_json_mcp() {
        let home = scratch_home("kiro-setup");
        let h = home.to_str().unwrap();

        let first = setup_agent_in("kiro", h, h).unwrap();
        let second = setup_agent_in("kiro", h, h).unwrap();
        assert!(first.ok && second.ok, "{first:?} {second:?}");
        assert!(hooks_are_ours_in("kiro", h, h));
        assert_eq!(mcp_state("kiro", h, h), "ours");
        let agent = read_json_config(&home.join(".kiro/agents/canopy.json")).unwrap();
        assert_eq!(agent["name"], "canopy");
        assert_eq!(agent["includeMcpJson"], true);
        for trigger in KIRO_HOOK_EVENTS {
            let command = agent["hooks"][*trigger][0]["command"].as_str().unwrap();
            assert!(command.contains("canopy-hook"), "{trigger}");
            assert!(command.ends_with("--agent kiro"), "{trigger}: {command}");
            assert!(
                !command.contains("--signal"),
                "a signal would replace the payload"
            );
        }
        assert_eq!(agent["hooks"]["preToolUse"][0]["matcher"], "*");
        let mcp = read_json_config(&home.join(".kiro/settings/mcp.json")).unwrap();
        assert_eq!(mcp["mcpServers"]["canopy"]["args"][0], "--mcp");

        // A server the user named `canopy` is theirs and is never overwritten.
        let other = scratch_home("kiro-mcp-foreign");
        let oh = other.to_str().unwrap();
        write(
            &other.join(".kiro/settings/mcp.json"),
            r#"{"mcpServers":{"canopy":{"command":"/opt/acme/canopy"}}}"#,
        );
        assert!(!setup_agent("kiro", oh).unwrap().ok);
        assert_eq!(mcp_state("kiro", oh, oh), "foreign");
    }

    /// `[mcp_servers."canopy"]` is the same table as the bare spelling. Missing
    /// it appended a second copy, and a duplicate key is a parse error that
    /// takes down every codex session.
    #[test]
    fn a_quoted_table_header_is_our_table() {
        let existing =
            "[mcp_servers.\"canopy\"]\ncommand = \"/old/canopy-hook\"\nargs = [\"--mcp\"]\n";
        let out = codex_toml_with_canopy(existing, "/new/canopy-hook")
            .unwrap()
            .expect("a moved helper path rewrites");
        assert_eq!(
            out.matches("mcp_servers").count(),
            1,
            "one table, not two: {out}"
        );
        assert!(out.contains("/new/canopy-hook"), "{out}");
    }

    /// Codex's own per-server options live in our table, and a launch that
    /// dropped them would drop them again on the next one.
    #[test]
    fn codex_keeps_the_options_the_user_added_to_our_table() {
        let existing = concat!(
            "[mcp_servers.canopy]\n",
            "command = \"/old/canopy-hook\"\n",
            "args = [\"--mcp\"]\n",
            "startup_timeout_ms = 30000\n",
            "\n",
            "[history]\n",
            "persistence = \"save-all\"\n",
        );
        let out = codex_toml_with_canopy(existing, "/new/canopy-hook")
            .unwrap()
            .expect("a moved helper path rewrites");
        assert!(out.contains("startup_timeout_ms = 30000"), "{out}");
        assert!(out.contains("[history]"), "{out}");
        // And now it settles: the same input twice is a no-op.
        assert_eq!(
            codex_toml_with_canopy(&out, "/new/canopy-hook").unwrap(),
            None
        );
    }

    /// A server called `canopy` that runs something else belongs to whoever
    /// wrote it. Refuse, and leave the file exactly as it was.
    #[test]
    fn a_foreign_canopy_server_is_refused_and_left_alone() {
        let home = scratch_home("foreign");
        let path = home.join("cfg.json");
        let before = r#"{"mcpServers":{"canopy":{"command":"/usr/local/bin/their-server"}}}"#;
        write(&path, before);
        let want = canopy_mcp_command(&helper_path_in(home.to_str().unwrap()));
        let err =
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry).unwrap_err();
        assert!(err.contains("does not own"), "{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
    }

    /// An older Canopy wrote the entry without `type`; a newer one owns it and
    /// may update it in place.
    #[test]
    fn our_own_older_entry_is_upgraded_in_place() {
        let home = scratch_home("upgrade-entry");
        let path = home.join("cfg.json");
        write(
            &path,
            r#"{"mcpServers":{"canopy":{"command":"/old/path/canopy-hook","args":["--mcp"]}}}"#,
        );
        let helper = helper_path_in(home.to_str().unwrap());
        let want = canopy_mcp_command(&helper);
        assert_eq!(
            upsert_json_mcp(path.clone(), "mcpServers", want, is_canopy_mcp_entry),
            Ok(true)
        );
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(
            cfg["mcpServers"]["canopy"]["command"],
            helper.to_string_lossy().as_ref()
        );
    }

    // ---- write_config_atomic ---------------------------------------------

    #[test]
    fn an_atomic_write_leaves_no_temp_file_behind() {
        let home = scratch_home("atomic");
        let path = home.join("nested/cfg.json");
        write_config_atomic(&path, "{\"a\":1}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":1}");
        let strays: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().to_string()))
            .filter(|n| n != "cfg.json")
            .collect();
        assert!(strays.is_empty(), "left behind: {strays:?}");
    }

    /// `~/.claude.json` can hold credentials. A rewrite must not widen its mode.
    #[cfg(unix)]
    #[test]
    fn an_atomic_write_keeps_the_original_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let home = scratch_home("perms");
        let path = home.join("secret.json");
        write(&path, "{}");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        write_config_atomic(&path, "{\"b\":2}").unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "0600 config came back as {mode:o}");
    }

    // ---- codex's TOML registry -------------------------------------------

    #[test]
    fn codex_registration_appends_and_then_no_ops() {
        let existing = "[mcp_servers]\n[mcp_servers.MCP_DOCKER]\ncommand = 'docker'\n";
        let out = codex_toml_with_canopy(existing, "/h/.canopy/bin/canopy-hook")
            .unwrap()
            .expect("first write registers");
        assert!(out.contains("[mcp_servers.MCP_DOCKER]"), "{out}");
        assert!(out.contains("[mcp_servers.canopy]"), "{out}");
        assert_eq!(
            codex_toml_with_canopy(&out, "/h/.canopy/bin/canopy-hook").unwrap(),
            None,
            "an unchanged config must not be rewritten"
        );
        assert_eq!(codex_mcp_state(&out), "ours");
    }

    /// Codex trusts each non-managed hook by content hash, and any change
    /// un-trusts it until the user runs `/hooks` again. Setup runs on every
    /// launch and on every upgrade, so two generations — and an upgrade pass —
    /// must leave the file byte-for-byte as it was, without touching it.
    #[test]
    fn codex_hooks_file_is_byte_stable_across_generations() {
        let home = scratch_home("codex-hooks-stable");
        let h = home.to_str().unwrap();
        let path = home.join(".codex/hooks.json");
        // The user's own hook sits before ours in one event.
        write(
            &path,
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}"#,
        );
        setup_agent("codex", h).unwrap();
        let first = std::fs::read(&path).unwrap();
        let first_mtime = std::fs::metadata(&path).unwrap().modified().unwrap();

        let second = setup_agent("codex", h).unwrap();
        assert!(
            second.steps[0].message.contains("already set up"),
            "{second:?}"
        );
        assert_eq!(
            std::fs::read(&path).unwrap(),
            first,
            "second generation drifted"
        );
        heal_integrations_in(h, "1.0.0", &HashMap::new());
        heal_integrations_in(h, "1.0.1", &HashMap::new());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            first,
            "an upgrade pass drifted"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            first_mtime,
            "an unchanged hooks file must not be rewritten"
        );
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(cfg["hooks"]["Stop"][0]["hooks"][0]["command"], "say done");
        assert!(cfg["hooks"]["Stop"][1].to_string().contains("canopy-hook"));
    }

    /// A stale entry of ours (an old helper path) is replaced where it stands,
    /// so the user's entries keep their order, and stacked copies collapse to
    /// one.
    #[test]
    fn a_stale_codex_hook_is_replaced_in_place() {
        let home = scratch_home("codex-hooks-in-place");
        let h = home.to_str().unwrap();
        let path = home.join(".codex/hooks.json");
        let stale = r#"{"hooks":[{"type":"command","command":"'/old/.canopy/bin/canopy-hook' --agent codex"}]}"#;
        write(
            &path,
            &format!(
                r#"{{"hooks":{{"Stop":[{stale},{{"hooks":[{{"type":"command","command":"say done"}}]}},{stale}]}}}}"#
            ),
        );
        setup_agent("codex", h).unwrap();
        let cfg = read_json_config(&path).unwrap();
        let stop = cfg["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2, "{stop:?}");
        assert!(stop[0]
            .to_string()
            .contains(&*helper_path_in(h).to_string_lossy()));
        assert_eq!(stop[1]["hooks"][0]["command"], "say done");
        // Ours and current; nothing here has been trusted through /hooks yet.
        assert_eq!(hooks_state("codex", h, h), "untrusted");
    }

    /// Codex hands a stdio MCP server none of the app's variables, so the
    /// registration names them. An existing registration from before this is
    /// upgraded once, keeps the user's own options, and then settles.
    #[test]
    fn codex_registration_forwards_the_bridge_environment() {
        let existing = concat!(
            "[mcp_servers.canopy]\n",
            "command = \"/h/.canopy/bin/canopy-hook\"\n",
            "args = [\"--mcp\"]\n",
            "tool_timeout_sec = 120\n",
        );
        let out = codex_toml_with_canopy(existing, "/h/.canopy/bin/canopy-hook")
            .unwrap()
            .expect("a registration without env_vars is upgraded");
        let line = out
            .lines()
            .find(|line| line.starts_with("env_vars = "))
            .unwrap_or_else(|| panic!("no env_vars: {out}"));
        for name in [
            "CANOPY_CTX_PORT",
            "CANOPY_CTX_TOKEN",
            "CANOPY_CTX_SOCKET",
            "CANOPY_COMPANION_POLICY",
        ] {
            assert!(line.contains(&format!("\"{name}\"")), "{line}");
        }
        assert_eq!(out.matches("env_vars").count(), 1, "{out}");
        assert!(out.contains("tool_timeout_sec = 120"), "{out}");
        assert_eq!(
            codex_toml_with_canopy(&out, "/h/.canopy/bin/canopy-hook").unwrap(),
            None
        );
    }

    /// The shape that stopped grok from starting: a one-line `env_vars`
    /// followed by the stranded items and closing bracket of an older
    /// multi-line one. Setup must repair it, keep the user's own keys
    /// (multi-line ones included), and stay byte-stable afterwards.
    #[test]
    fn a_stranded_multi_line_env_vars_is_repaired_not_carried_forward() {
        let broken = concat!(
            "[cli]\n",
            "theme = \"dark\"\n",
            "[mcp_servers.canopy]\n",
            "command = \"/h/.canopy/bin/canopy-hook\"\n",
            "args = [\"--mcp\"]\n",
            "env_vars = [\"CANOPY_PTY\"]\n",
            "  \"CANOPY_CTX_PORT\",\n",
            "  \"CANOPY_CTX_TOKEN\",\n",
            "]\n",
            "tool_timeout_sec = 120\n",
            "enabled_tools = [\n",
            "  \"canopy_project\",\n",
            "]\n",
            "[plugins]\n",
        );
        assert!(
            broken.parse::<toml::Table>().is_err(),
            "the fixture is the broken file"
        );
        let out = codex_toml_with_canopy(broken, "/h/.canopy/bin/canopy-hook")
            .unwrap()
            .expect("a broken section is rewritten");
        let parsed: toml::Table = out.parse().unwrap_or_else(|e| panic!("{e}\n{out}"));
        let canopy = &parsed["mcp_servers"]["canopy"];
        assert_eq!(canopy["tool_timeout_sec"].as_integer(), Some(120));
        assert_eq!(canopy["enabled_tools"].as_array().map(|a| a.len()), Some(1));
        assert!(canopy["env_vars"].as_array().unwrap().len() > 3);
        assert_eq!(parsed["cli"]["theme"].as_str(), Some("dark"));
        assert!(parsed.contains_key("plugins"));
        assert_eq!(out.matches("env_vars").count(), 1, "{out}");
        assert_eq!(
            codex_toml_with_canopy(&out, "/h/.canopy/bin/canopy-hook").unwrap(),
            None
        );

        // An older Canopy's own multi-line env_vars is replaced whole.
        let multi = concat!(
            "[mcp_servers.canopy]\n",
            "command = \"/h/.canopy/bin/canopy-hook\"\n",
            "env_vars = [\n",
            "  \"CANOPY_PTY\",\n",
            "]\n",
        );
        let out = codex_toml_with_canopy(multi, "/h/.canopy/bin/canopy-hook")
            .unwrap()
            .unwrap();
        out.parse::<toml::Table>()
            .unwrap_or_else(|e| panic!("{e}\n{out}"));
        assert_eq!(out.matches("env_vars").count(), 1, "{out}");
    }

    /// A section that points somewhere else is not ours to rewrite.
    #[test]
    fn a_foreign_codex_section_is_refused() {
        let existing = "[mcp_servers.canopy]\ncommand = \"/opt/theirs\"\n";
        assert!(codex_toml_with_canopy(existing, "/h/canopy-hook")
            .unwrap_err()
            .contains("does not own"));
        assert_eq!(codex_mcp_state(existing), "foreign");
    }

    /// The inline form is one Canopy never writes, and appending our section
    /// beside it would be a duplicate key — a TOML error that breaks every
    /// codex session. Refuse instead of corrupting.
    #[test]
    fn an_inline_canopy_key_is_refused_rather_than_duplicated() {
        let existing = "[mcp_servers]\ncanopy = { command = \"/opt/theirs\" }\n";
        let err = codex_toml_with_canopy(existing, "/h/canopy-hook").unwrap_err();
        assert!(err.contains("inline"), "{err}");
        assert_eq!(codex_mcp_state(existing), "foreign");
    }

    /// Our path moves when the app is reinstalled elsewhere; the section is
    /// ours, so it gets updated rather than refused.
    #[test]
    fn a_stale_helper_path_is_rewritten() {
        let existing = "[mcp_servers.canopy]\ncommand = \"/old/canopy-hook\"\nargs = [\"--mcp\"]\n";
        let out = codex_toml_with_canopy(existing, "/new/canopy-hook")
            .unwrap()
            .expect("a stale path is a change");
        assert!(out.contains("/new/canopy-hook"), "{out}");
        assert!(!out.contains("/old/canopy-hook"), "{out}");
    }

    #[test]
    fn codex_state_reads_missing_when_nothing_is_registered() {
        assert_eq!(codex_mcp_state(""), "missing");
        assert_eq!(codex_mcp_state("[projects]\nfoo = 1\n"), "missing");
    }

    // ---- setup dispatch ---------------------------------------------------

    /// The failure that shipped: agy's MCP step erroring took the hooks step's
    /// result with it, so a half-succeeding setup reported only a parse error.
    /// Now both are reported, whatever each did.
    #[test]
    fn a_failing_step_does_not_erase_the_other_ones_result() {
        let home = scratch_home("partial");
        let h = home.to_str().unwrap();
        // Malformed (not merely empty) MCP registry: this one really can't be
        // written, and the hooks step knows nothing about it.
        write(&home.join(".gemini/config/mcp_config.json"), "{ oops");
        let report = setup_agent("agy", h).unwrap();
        assert!(!report.ok);
        assert_eq!(report.steps.len(), 2);
        assert!(report.steps[0].ok, "hooks should still install: {report:?}");
        assert!(!report.steps[1].ok);
        assert!(
            report.summary.contains("mcp failed"),
            "the summary must name the failing step: {}",
            report.summary
        );
        assert!(
            home.join(".gemini/config/hooks.json").exists(),
            "the hooks step's side effects must have happened"
        );
    }

    #[test]
    fn a_clean_setup_reports_every_step_ok() {
        let home = scratch_home("clean");
        let report = setup_agent("agy", home.to_str().unwrap()).unwrap();
        assert!(report.ok, "{report:?}");
        assert_eq!(
            mcp_state("agy", home.to_str().unwrap(), home.to_str().unwrap()),
            "ours"
        );
        assert!(hooks_are_ours("agy", home.to_str().unwrap()));
    }

    #[test]
    fn an_unknown_agent_is_an_error_not_an_empty_report() {
        assert!(setup_agent("emacs", "/nowhere").is_err());
    }

    // ---- the research harness reaches the CLIs that can carry it ----------

    #[test]
    fn claude_is_woken_for_writes_so_the_research_gate_can_run() {
        // The gate in bin/canopy_hook.rs can only refuse a stray findings file
        // before it lands, and a hook that is not registered never runs. This
        // shipped once with PreToolUse registered for AskUserQuestion alone,
        // which meant the gate was dead code in every real Claude session —
        // so what is asserted here is the registration, not the predicate.
        let home = scratch_home("claude-writes");
        setup_agent("claude", home.to_str().unwrap()).unwrap();
        let raw = std::fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let pre = cfg["hooks"]["PreToolUse"].as_array().unwrap();

        let matchers: Vec<&str> = pre.iter().filter_map(|e| e["matcher"].as_str()).collect();
        assert!(
            matchers.contains(&WRITE_TOOLS_MATCHER),
            "no write-tool matcher registered: {matchers:?}"
        );
        // The questionnaire hook is a separate concern and must survive.
        assert!(matchers.contains(&"AskUserQuestion"), "{matchers:?}");
        // Narrow on purpose: a bare PreToolUse would spawn the helper on every
        // Read, Grep and Bash, which is the cost the rest of the event list is
        // written to avoid.
        assert!(
            !pre.iter().any(|e| e["matcher"].is_null()),
            "an unmatched PreToolUse puts the helper in front of every tool call"
        );
    }

    #[test]
    fn claude_is_woken_for_shell_and_reads_so_gates_can_run() {
        let home = scratch_home("claude-gates");
        setup_agent("claude", home.to_str().unwrap()).unwrap();
        let raw = std::fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let pre = cfg["hooks"]["PreToolUse"].as_array().unwrap();
        let matchers: Vec<&str> = pre.iter().filter_map(|e| e["matcher"].as_str()).collect();
        assert!(matchers.contains(&GATE_TOOLS_MATCHER), "{matchers:?}");
        for tool in ["Bash", "Read", "WebFetch"] {
            assert!(GATE_TOOLS_MATCHER.split('|').any(|m| m == tool), "{tool}");
        }
        // No tool is woken twice, and the hot read-only tools are not woken.
        for tool in GATE_TOOLS_MATCHER.split('|') {
            assert!(!WRITE_TOOLS_MATCHER.split('|').any(|m| m == tool), "{tool}");
        }
        assert!(!GATE_TOOLS_MATCHER
            .split('|')
            .any(|m| m == "Grep" || m == "Glob"));
        // Installing twice is stable: the retain/extend in setup must not stack.
        setup_agent("claude", home.to_str().unwrap()).unwrap();
        let again: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(home.join(".claude/settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            again["hooks"]["PreToolUse"].as_array().unwrap().len(),
            pre.len()
        );
    }

    #[test]
    fn the_write_matcher_names_the_tools_the_gate_acts_on() {
        // canopy_hook decides what to do with the event; this decides whether
        // the event arrives. If they disagree, the gate is either dead for a
        // tool or woken for nothing.
        for tool in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
            assert!(
                WRITE_TOOLS_MATCHER.split('|').any(|m| m == tool),
                "{tool} is an edit tool in canopy_hook but not in the matcher"
            );
        }
        assert!(!WRITE_TOOLS_MATCHER.split('|').any(|m| m == "Read"));
        assert!(!WRITE_TOOLS_MATCHER.split('|').any(|m| m == "Bash"));
    }

    #[test]
    fn opencodes_plugin_refuses_stray_prose_and_costs_nothing_otherwise() {
        let home = scratch_home("opencode-gate");
        setup_agent("opencode", home.to_str().unwrap()).unwrap();
        let src = std::fs::read_to_string(home.join(".config/opencode/plugin/canopy.ts")).unwrap();
        // Throwing is how an OpenCode plugin refuses a tool.
        assert!(src.contains("tool.execute.before"));
        assert!(src.contains("Canopy research harness:"));
        assert!(src.contains("canopy_research_write"));
        // The env check has to come before any work, or every tool call in
        // every session pays for a feature it is not using.
        let hook = src.split("tool.execute.before").nth(1).unwrap();
        let env_at = hook.find("CANOPY_RESEARCH_DIR").unwrap();
        let throw_at = hook.find("throw new Error").unwrap();
        assert!(env_at < throw_at);
    }

    #[test]
    fn opencodes_plugin_confines_a_read_only_workflow_step() {
        let home = scratch_home("opencode-write-root");
        setup_agent("opencode", home.to_str().unwrap()).unwrap();
        let src = std::fs::read_to_string(home.join(".config/opencode/plugin/canopy.ts")).unwrap();
        let hook = src.split("tool.execute.before").nth(1).unwrap();
        assert!(hook.contains("CANOPY_WRITE_ROOT"));
        assert!(hook.contains("Canopy workflow:"));
        // Both env reads come before any work, so an unconfined session pays
        // for nothing.
        let root_at = hook.find("CANOPY_WRITE_ROOT").unwrap();
        let early_return = hook.find("if (!entry && !root) return").unwrap();
        assert!(root_at < early_return);
        // The refusal has to escape the catch-all that protects the session.
        assert!(hook.contains(r#"e.message.startsWith("Canopy workflow:")"#));
    }

    #[test]
    fn opencodes_plugin_reports_turn_start_and_model() {
        let home = scratch_home("opencode-turn-start");
        setup_agent("opencode", home.to_str().unwrap()).unwrap();
        let src = std::fs::read_to_string(home.join(".config/opencode/plugin/canopy.ts")).unwrap();
        assert!(src.contains("chat.message"));
        assert!(src.contains("UserPromptSubmit"));
        assert!(src.contains("input.model.providerID"));
        assert!(src.contains("input.model.modelID"));
        assert!(src.contains("canopy_signal: \"turn-start\""));
        assert!(src.contains("canopy_signal: \"turn-progress\""));
        assert!(src.contains("canopy_signal: \"turn-end\""));
    }

    /// `chat.message` is absent from OpenCode's plugin docs, so the prompt
    /// boundary also comes from the documented `message.updated` bus event,
    /// role "user" — once per message id, whichever of the two lands first.
    #[test]
    fn opencodes_plugin_falls_back_to_message_updated_for_the_prompt() {
        let home = scratch_home("opencode-message-updated");
        let h = home.to_str().unwrap();
        setup_agent("opencode", h).unwrap();
        let src = std::fs::read_to_string(home.join(".config/opencode/plugin/canopy.ts")).unwrap();
        assert!(src.contains("case \"message.updated\""));
        assert!(src.contains("info?.role !== \"user\""));
        assert!(src.contains("if (!firstSight(output?.message?.id ?? input?.messageID)) return"));
        assert!(src.contains("if (!firstSight(info.id)) return"));
        assert!(hooks_are_ours("opencode", h));
        // A plugin from before the fallback reads as missing, so it is rewritten.
        let path = home.join(".config/opencode/plugin/canopy.ts");
        let old = src
            .replace("case \"message.updated\"", "case \"x\"")
            .replace("firstSight(", "seen(");
        std::fs::write(&path, old).unwrap();
        assert!(!hooks_are_ours("opencode", h));
    }

    #[test]
    fn opencodes_session_bearing_tool_event_reports_canonical_edits() {
        let home = scratch_home("opencode-edits");
        setup_agent("opencode", home.to_str().unwrap()).unwrap();
        let src = std::fs::read_to_string(home.join(".config/opencode/plugin/canopy.ts")).unwrap();

        // file.edited has a path but no session id in OpenCode's event schema.
        // tool.execute.after has both the session and the original args, so it
        // is the only event that can safely attribute a shared-checkout edit.
        assert!(src.contains("session_id: input?.sessionID"));
        assert!(src.contains("tool_name: canonicalTool(input?.tool)"));
        assert!(src.contains("tool_input: normalizeToolInput(input?.args)"));
        assert!(src.contains("input.file_path = args?.filePath"));
        assert!(src.contains("input.old_string = args?.oldString"));
        assert!(src.contains("input.new_string = args?.newString"));

        // Health must reject an older plugin that reports lifecycle but still
        // drops edit arguments, otherwise setup will never repair this bug.
        assert!(hooks_are_ours("opencode", home.to_str().unwrap()));
        let stale = src.replace(
            "tool_input: normalizeToolInput(input?.args),",
            "tool_input: {},",
        );
        std::fs::write(home.join(".config/opencode/plugin/canopy.ts"), stale).unwrap();
        assert!(!hooks_are_ours("opencode", home.to_str().unwrap()));
    }

    #[test]
    fn omp_installs_a_current_extension_with_user_turn_boundaries() {
        let home = scratch_home("omp-extension");
        let legacy = home.join(".omp/agent/hooks/canopy.ts");
        write(&legacy, "const HELPER = '/old/.canopy/bin/canopy-hook'\n");
        setup_agent("omp", home.to_str().unwrap()).unwrap();
        let path = home.join(".omp/agent/extensions/canopy.ts");
        let src = std::fs::read_to_string(path).unwrap();
        assert!(src.contains("before_agent_start"));
        assert!(src.contains("systemPrompt:"));
        let encoded_context = src
            .lines()
            .find_map(|line| line.strip_prefix("const CANOPY_CONTEXT = "))
            .expect("generated extension carries its Canopy context");
        let context: String = serde_json::from_str(encoded_context).unwrap();
        assert_eq!(context, crate::agent_instructions::SESSION_CONTEXT);
        assert!(src.contains("agent_end"));
        assert!(!src.contains("agent_settled"));
        assert!(src.contains("event?.willContinue"));
        assert!(!src.contains("model_select"));
        assert!(src.contains("ctx.model.provider"));
        assert!(src.contains("session_shutdown"));
        assert!(src.contains("event?.toolName"));
        assert!(src.contains("canopy_signal: \"turn-start\""));
        assert!(src.contains("canopy_signal: \"turn-end\""));
        // omp waits for a handler's promise before it exits; under `omp -p` the
        // last turn-end and session-end were lost when nothing was returned.
        assert!(src.contains("return pending"));
        assert!(src.contains("return send({ ...base(ctx), hook_event_name: \"Stop\""));
        // The system prompt arrives as an array of blocks.
        assert!(src.contains("Array.isArray(prompt)"));
        assert!(!legacy.exists());
    }

    #[test]
    fn omp_migration_leaves_a_foreign_legacy_hook_alone() {
        let home = scratch_home("omp-foreign-hook");
        let legacy = home.join(".omp/agent/hooks/canopy.ts");
        write(&legacy, "export default function mine() {}\n");
        setup_agent("omp", home.to_str().unwrap()).unwrap();
        assert_eq!(
            std::fs::read_to_string(legacy).unwrap(),
            "export default function mine() {}\n"
        );
    }

    /// omp's native MCP client reads ~/.omp/agent/mcp.json. Registering there
    /// is a sibling-preserving, idempotent upsert like every other JSON
    /// registry, and the health check reads the same file.
    #[test]
    fn omp_gets_the_native_mcp_registration_it_never_had() {
        let home = scratch_home("omp-mcp");
        let h = home.to_str().unwrap();
        let path = home.join(".omp/agent/mcp.json");
        write(
            &path,
            r#"{"$schema":"x","mcpServers":{"github":{"command":"gh-mcp"}},"disabledServers":["noisy"]}"#,
        );
        assert_eq!(mcp_state("omp", h, h), "missing");
        let report = setup_agent("omp", h).unwrap();
        assert!(report.ok, "{report:?}");
        assert_eq!(report.steps.len(), 2);
        assert_eq!(mcp_state("omp", h, h), "ours");
        let cfg = read_json_config(&path).unwrap();
        assert_eq!(cfg["mcpServers"]["github"]["command"], "gh-mcp");
        assert_eq!(cfg["disabledServers"][0], "noisy");
        assert_eq!(cfg["mcpServers"]["canopy"]["args"][0], "--mcp");
        let before = std::fs::read_to_string(&path).unwrap();
        setup_agent("omp", h).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);

        // A `canopy` server the user wrote is theirs.
        let other = scratch_home("omp-mcp-foreign");
        let oh = other.to_str().unwrap();
        write(
            &other.join(".omp/agent/mcp.json"),
            r#"{"mcpServers":{"canopy":{"command":"/opt/acme/canopy"}}}"#,
        );
        let report = setup_agent("omp", oh).unwrap();
        assert!(!report.ok);
        assert_eq!(mcp_state("omp", oh, oh), "foreign");
    }

    /// Every CLI with a blocking pre-tool hook gets one registered for the
    /// Rules panel's gates, in its own config shape.
    #[test]
    fn pre_tool_gates_are_registered_for_every_hooked_cli() {
        let home = scratch_home("gate-hooks");
        let h = home.to_str().unwrap();
        for agent in ["codex", "cursor", "grok", "kiro", "opencode", "omp", "amp"] {
            let report = setup_agent(agent, h).unwrap();
            assert!(report.ok, "{agent}: {report:?}");
            assert!(hooks_are_ours(agent, h), "{agent}");
        }
        let codex = read_json_config(&home.join(".codex/hooks.json")).unwrap();
        assert_eq!(
            codex["hooks"]["PreToolUse"][0]["matcher"],
            CODEX_GATE_MATCHER
        );
        assert!(codex["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .ends_with("--agent codex"));
        let cursor = read_json_config(&home.join(".cursor/hooks.json")).unwrap();
        let pre = &cursor["hooks"]["preToolUse"][0];
        assert_eq!(pre["matcher"], CURSOR_GATE_MATCHER);
        let command = pre["command"].as_str().unwrap();
        assert!(command.ends_with("--agent cursor --gate"), "{command}");
        assert!(
            !command.contains("--signal"),
            "a signal would replace the payload"
        );
        let grok = read_json_config(&home.join(".grok/hooks/canopy.json")).unwrap();
        let pre = &grok["hooks"]["PreToolUse"][0];
        assert_eq!(pre["matcher"], GATE_TOOLS_ANY_MATCHER);
        assert!(!pre["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("--signal"));
        for (file, refusal) in [
            (
                ".config/opencode/plugin/canopy.ts",
                "refusal.canopyGate = true",
            ),
            (
                ".omp/agent/extensions/canopy.ts",
                "{ block: true, reason: denied }",
            ),
            (
                ".config/amp/plugins/canopy.ts",
                "action: \"reject-and-continue\"",
            ),
        ] {
            let src = std::fs::read_to_string(home.join(file)).unwrap();
            assert!(src.contains("const gate = (obj)"), "{file}");
            assert!(
                src.contains("process.env.CANOPY !== \"1\" || !GATE_TOOLS.test"),
                "{file}"
            );
            assert!(src.contains(refusal), "{file}");
            assert!(src.contains("hook_event_name: \"PreToolUse\""), "{file}");
        }
        // Re-running changes nothing: Codex re-asks for trust on any change.
        let before = std::fs::read_to_string(home.join(".codex/hooks.json")).unwrap();
        setup_agent("codex", h).unwrap();
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/hooks.json")).unwrap(),
            before
        );
        let before = std::fs::read_to_string(home.join(".cursor/hooks.json")).unwrap();
        setup_agent("cursor", h).unwrap();
        assert_eq!(
            std::fs::read_to_string(home.join(".cursor/hooks.json")).unwrap(),
            before
        );
    }

    #[test]
    fn amp_plugin_reads_current_event_fields_and_signals_progress() {
        let home = scratch_home("amp-events");
        setup_agent("amp", home.to_str().unwrap()).unwrap();
        let src = std::fs::read_to_string(home.join(".config/amp/plugins/canopy.ts")).unwrap();
        assert!(src.contains("event?.thread?.id"));
        assert!(src.contains("event?.message"));
        assert!(src.contains("canopy_signal: \"turn-start\""));
        assert!(src.contains("canopy_signal: \"turn-progress\""));
        assert!(src.contains("canopy_signal: \"turn-end\""));
        // Amp runs plugins from its plugin folder: process.cwd() is not the
        // project, so gate rules (found by cwd) never applied.
        assert!(src.contains("amp?.system?.workspaceRoot"));
        assert!(src.contains("process.env.PWD"));
        assert!(src.contains("filePathFromURI"));
        assert!(!src.contains("workingDirectory"));
    }

    #[test]
    fn antigravity_uses_grouped_tool_hooks_and_flat_lifecycle_hooks() {
        let home = scratch_home("agy-shapes");
        setup_agent("agy", home.to_str().unwrap()).unwrap();
        let raw = std::fs::read_to_string(home.join(".gemini/config/hooks.json")).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let canopy = &cfg["canopy"];
        // The Rules panel's gate: grouped by agy's own tool names, and always
        // answering (`--gate`) so an empty verdict never reaches agy.
        let pre = &canopy["PreToolUse"][0];
        assert_eq!(pre["matcher"], AGY_GATE_MATCHER);
        assert!(pre["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .ends_with("--agent agy --gate"));
        assert!(canopy["PostToolUse"][0]["hooks"].is_array());
        for flat in ["SessionStart", "PreInvocation", "PostInvocation", "Stop"] {
            assert_eq!(canopy[flat][0]["type"], "command", "{flat}");
            assert!(canopy[flat][0].get("hooks").is_none(), "{flat}");
        }
    }

    /// Codex runs a hook only once `/hooks` has trusted it. On the machine this
    /// was found on, every Canopy hook was trusted except the PreToolUse gate,
    /// which sat after the user's own hook in that event: the gate never ran.
    #[test]
    fn codex_hooks_read_as_untrusted_until_codex_trusts_each_one() {
        let home = scratch_home("codex-trust");
        let h = home.to_str().unwrap();
        setup_agent("codex", h).unwrap();
        let hooks_path = home.join(".codex/hooks.json");
        let file = read_json_config(&hooks_path).unwrap();
        let shown = hooks_path.to_string_lossy().to_string();
        // Trust every Canopy hook but the gate, the way the live config had it.
        let mut toml = String::new();
        for (event, groups) in file["hooks"].as_object().unwrap() {
            if event == "PreToolUse" {
                continue;
            }
            for (g, _) in groups.as_array().unwrap().iter().enumerate() {
                toml.push_str(&format!(
                    "[hooks.state.\"{shown}:{}:{g}:0\"]\ntrusted_hash = \"sha256:abc\"\n",
                    codex_event_key(event)
                ));
            }
        }
        let config = home.join(".codex/config.toml");
        let existing = std::fs::read_to_string(&config).unwrap_or_default();
        write(&config, &format!("{existing}\n{toml}"));
        assert_eq!(codex_untrusted_hooks(h), vec!["PreToolUse".to_string()]);
        assert_eq!(hooks_state("codex", h, h), "untrusted");

        let gate = format!(
            "{existing}\n{toml}[hooks.state.\"{shown}:pre_tool_use:0:0\"]\ntrusted_hash = \"sha256:def\"\n"
        );
        write(&config, &gate);
        assert!(codex_untrusted_hooks(h).is_empty());
        assert_eq!(hooks_state("codex", h, h), "ours");
        assert_eq!(codex_event_key("UserPromptSubmit"), "user_prompt_submit");
        assert_eq!(codex_event_key("Interrupt"), "interrupt");
    }

    /// An install written before agy 1.5's `write_file`/`edit_file`/`read_file`
    /// tools has every event but the old matcher. It must read as not set up,
    /// so the integration check offers setup and the gate starts seeing them.
    #[test]
    fn antigravity_install_with_an_older_gate_matcher_reads_as_stale() {
        let home = scratch_home("agy-old-matcher");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        assert!(hooks_are_ours("agy", h));
        let shared = home.join(".gemini/config/hooks.json");
        let mut cfg = read_json_config(&shared).unwrap();
        cfg["canopy"]["PreToolUse"][0]["matcher"] = serde_json::json!(
            "run_command|write_to_file|replace_file_content|multi_replace_file_content|view_file|read_url_content|.*canopy_vault.*|.*browser_.*"
        );
        write(&shared, &serde_json::to_string(&cfg).unwrap());
        assert!(!hooks_are_ours("agy", h));
        setup_agent("agy", h).unwrap();
        assert!(hooks_are_ours("agy", h));
        for tool in ["write_file", "edit_file", "read_file"] {
            assert!(AGY_GATE_MATCHER.split('|').any(|m| m == tool), "{tool}");
        }
    }

    /// agy reads global hooks from ~/.gemini/config/hooks.json — a file the
    /// user's own `/hooks` edits and plugins share. Our named hook goes in
    /// beside theirs; the old antigravity-cli file is still written while agy
    /// has created that directory, and its absence is not an error.
    #[test]
    fn antigravity_hooks_land_in_the_shared_config_file_beside_the_users() {
        let home = scratch_home("agy-shared-hooks");
        let h = home.to_str().unwrap();
        let shared = home.join(".gemini/config/hooks.json");
        write(
            &shared,
            r#"{"lint-checker":{"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"./lint.sh"}]}]},
                "canopy":{"enabled":false,"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"/old/canopy-hook --agent agy"}]}]}}"#,
        );
        let report = setup_agent("agy", h).unwrap();
        assert!(report.ok, "{report:?}");
        let cfg = read_json_config(&shared).unwrap();
        assert_eq!(
            cfg["lint-checker"]["PostToolUse"][0]["hooks"][0]["command"], "./lint.sh",
            "a user's named hook must survive"
        );
        assert_eq!(
            cfg["canopy"]["enabled"], false,
            "the user's switch-off is theirs"
        );
        assert_eq!(
            cfg["canopy"]["PreToolUse"][0]["matcher"], AGY_GATE_MATCHER,
            "an older Canopy's catch-all PreToolUse is replaced by the gate"
        );
        assert!(hooks_are_ours("agy", h));
        let legacy = read_json_config(&home.join(".gemini/antigravity-cli/hooks.json")).unwrap();
        for event in AGY_HOOK_EVENTS {
            assert_eq!(legacy["canopy"][*event], cfg["canopy"][*event], "{event}");
        }

        // A second pass rewrites neither file.
        let before = std::fs::read_to_string(&shared).unwrap();
        let again = setup_agent("agy", h).unwrap();
        assert!(
            again.steps[0].message.contains("already set up"),
            "{again:?}"
        );
        assert_eq!(std::fs::read_to_string(&shared).unwrap(), before);

        // No legacy directory: nothing is created there and the step still succeeds.
        let fresh = scratch_home("agy-no-legacy");
        std::fs::remove_dir_all(fresh.join(".gemini/antigravity-cli")).unwrap();
        let report = setup_agent("agy", fresh.to_str().unwrap()).unwrap();
        assert!(report.ok, "{report:?}");
        assert!(fresh.join(".gemini/config/hooks.json").exists());
        assert!(!fresh.join(".gemini/antigravity-cli").exists());
    }

    /// A machine set up by a build that only wrote the deprecated file reads as
    /// "hooks missing", and the launch repair writes the shared one.
    #[test]
    fn a_legacy_only_antigravity_install_is_moved_to_the_shared_file() {
        let home = scratch_home("agy-migrate");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        heal_integrations_in(h, "1.0.0", &only_agy_installed());
        std::fs::remove_file(home.join(".gemini/config/hooks.json")).unwrap();
        assert_eq!(hooks_state("agy", h, h), "missing");

        let report = heal_integrations_in(h, "1.0.0", &only_agy_installed());
        assert!(
            report.repaired.iter().any(|r| r.contains("hooks missing")),
            "{:?}",
            report.repaired
        );
        assert_eq!(hooks_state("agy", h, h), "ours");
    }

    #[test]
    fn amp_gets_the_mcp_registration_it_never_had() {
        // mcp.rs has described ~/.config/amp/settings.json since before this,
        // but nothing wrote to it — so Amp could see Canopy's tools listed and
        // never actually have them.
        let home = scratch_home("amp-mcp");
        let report = setup_agent("amp", home.to_str().unwrap()).unwrap();
        assert!(report.ok, "{report:?}");
        let raw = std::fs::read_to_string(home.join(".config/amp/settings.json")).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&raw).unwrap();
        // A dotted key, not a path: "amp.mcpServers" is one key.
        let server = &cfg["amp.mcpServers"]["canopy"];
        assert_eq!(server["args"][0], "--mcp");
        assert!(server["command"].as_str().unwrap().contains("canopy-hook"));
    }

    #[test]
    fn amps_mcp_setup_is_idempotent_and_leaves_a_stranger_alone() {
        let home = scratch_home("amp-mcp-twice");
        let h = home.to_str().unwrap();
        setup_agent("amp", h).unwrap();
        let first = std::fs::read_to_string(home.join(".config/amp/settings.json")).unwrap();
        setup_agent("amp", h).unwrap();
        assert_eq!(
            first,
            std::fs::read_to_string(home.join(".config/amp/settings.json")).unwrap(),
            "setup runs on every launch; it must not churn the file"
        );

        // Someone else's "canopy" is theirs — reported, never overwritten.
        let path = home.join(".config/amp/settings.json");
        std::fs::write(
            &path,
            r#"{"amp.mcpServers":{"canopy":{"command":"/usr/bin/somethingelse"}}}"#,
        )
        .unwrap();
        assert!(setup_amp_mcp(h, h).is_err());
    }

    #[test]
    fn amp_setup_preserves_the_rest_of_the_settings_file() {
        let home = scratch_home("amp-preserve");
        let path = home.join(".config/amp/settings.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            r#"{"amp.theme":"dark","amp.mcpServers":{"mine":{}}}"#,
        )
        .unwrap();
        setup_amp_mcp(home.to_str().unwrap(), home.to_str().unwrap()).unwrap();
        let cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(cfg["amp.theme"], "dark");
        assert!(
            cfg["amp.mcpServers"]["mine"].is_object(),
            "clobbered a peer"
        );
        assert!(cfg["amp.mcpServers"]["canopy"].is_object());
    }

    // ---- health + startup repair -----------------------------------------

    #[test]
    fn health_reports_missing_foreign_and_ours_apart() {
        let home = scratch_home("health");
        let h = home.to_str().unwrap();
        let none: HashMap<String, bool> = HashMap::new();

        let before = integration_health(h, h, &none);
        let agy = before.iter().find(|x| x.agent == "agy").unwrap();
        assert_eq!((agy.hooks, agy.mcp), ("missing", "missing"));

        setup_agent("agy", h).unwrap();
        let after = integration_health(h, h, &none);
        let agy = after.iter().find(|x| x.agent == "agy").unwrap();
        assert_eq!((agy.hooks, agy.mcp), ("ours", "ours"));

        write(
            &home.join(".config/opencode/opencode.json"),
            r#"{"mcp":{"canopy":{"command":["/opt/not-ours"]}}}"#,
        );
        let mixed = integration_health(h, h, &none);
        let oc = mixed.iter().find(|x| x.agent == "opencode").unwrap();
        assert_eq!(oc.mcp, "foreign");

        // aider has hooks but no MCP integration point at all — a different
        // thing from one that is missing.
        let aider = mixed.iter().find(|x| x.agent == "aider").unwrap();
        assert_eq!(aider.mcp, "unsupported");
    }

    #[test]
    fn codex_notify_is_not_mistaken_for_native_hooks() {
        let home = scratch_home("codex-hook-health");
        let h = home.to_str().unwrap();
        setup_agent("codex", h).unwrap();
        assert!(hooks_are_ours("codex", h));
        std::fs::remove_file(home.join(".codex/hooks.json")).unwrap();
        assert!(home.join(".codex/config.toml").exists());
        assert!(!hooks_are_ours("codex", h));
    }

    #[test]
    fn claude_statusline_alone_does_not_prove_hooks_are_installed() {
        let home = scratch_home("claude-hook-health");
        let h = home.to_str().unwrap();
        setup_agent("claude", h).unwrap();
        let path = home.join(".claude/settings.json");
        let mut cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        cfg.as_object_mut().unwrap().remove("hooks");
        std::fs::write(&path, serde_json::to_string(&cfg).unwrap()).unwrap();
        assert!(cfg["statusLine"].to_string().contains("canopy-hook"));
        assert!(!hooks_are_ours("claude", h));
    }

    #[test]
    fn amp_mcp_health_matches_the_registry_setup_writes() {
        let home = scratch_home("amp-health");
        let h = home.to_str().unwrap();
        assert_eq!(mcp_state("amp", h, h), "missing");
        setup_amp_mcp(h, h).unwrap();
        assert_eq!(mcp_state("amp", h, h), "ours");
        write(
            &home.join(".config/amp/settings.json"),
            r#"{"amp.mcpServers":{"canopy":{"command":"/opt/not-canopy"}}}"#,
        );
        assert_eq!(mcp_state("amp", h, h), "foreign");
    }

    /// The vibe e2e harness once paired its throwaway helper home with the
    /// user's real config root. That stamped the temporary helper into both
    /// Claude and Codex's real files. The two-root profile seam must reject the
    /// pair before any per-agent writer runs, while normal setup remains fully
    /// contained in the overridden home.
    #[test]
    fn an_e2e_home_cannot_write_in_the_real_config_root() {
        let real = scratch_home("e2e-real-home");
        let e2e = scratch_home("e2e-overridden-home");
        let real_codex = real.join(".codex/config.toml");
        let real_claude = real.join(".claude/settings.json");
        let codex_before = "model = \"user-choice\"\n";
        let claude_before = r#"{"theme":"dark"}"#;
        write(&real_codex, codex_before);
        write(&real_claude, claude_before);

        for agent in ["codex", "claude"] {
            let error =
                setup_agent_in(agent, real.to_str().unwrap(), e2e.to_str().unwrap()).unwrap_err();
            assert!(error.contains("outside the selected home"), "{error}");
            let report = setup_agent(agent, e2e.to_str().unwrap()).unwrap();
            assert!(report.ok, "{}", report.summary);
        }

        assert_eq!(std::fs::read_to_string(&real_codex).unwrap(), codex_before);
        assert_eq!(
            std::fs::read_to_string(&real_claude).unwrap(),
            claude_before
        );
        let e2e_helper = helper_path_in(e2e.to_str().unwrap());
        assert!(e2e_helper.exists(), "setup must only stamp a live helper");
        for path in [
            e2e.join(".codex/config.toml"),
            e2e.join(".codex/hooks.json"),
            e2e.join(".claude/settings.json"),
        ] {
            let body = std::fs::read_to_string(&path).unwrap();
            assert!(
                body.contains(&e2e_helper.to_string_lossy().to_string()),
                "{}",
                path.display()
            );
            assert!(
                !body.contains(&real.to_string_lossy().to_string()),
                "{}",
                path.display()
            );
        }
    }

    /// The PATH probe, as a launch would hand it over. Only agy, so a test's
    /// result never depends on which CLIs the machine running it happens to
    /// have installed.
    fn only_agy_installed() -> HashMap<String, bool> {
        crate::agent_cli::integrated_clis()
            .map(|cli| (cli.bin.to_string(), cli.id == "agy"))
            .collect()
    }

    /// The repair exists for exactly this: a machine set up by a version that
    /// only wrote hooks, then updated to one that also registers MCP.
    #[test]
    fn a_launch_fills_in_a_step_an_older_version_never_wrote() {
        let home = scratch_home("heal-missing");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        std::fs::remove_file(home.join(".gemini/config/mcp_config.json")).unwrap();

        let report = heal_integrations_in(h, "9.9.9", &only_agy_installed());
        assert_eq!(mcp_state("agy", h, h), "ours", "the hole should be filled");
        assert!(
            report.repaired.iter().any(|r| r.starts_with("agy")),
            "{:?}",
            report.repaired
        );
        assert!(report.failed.is_empty(), "{:?}", report.failed);
    }

    /// The renderer loop this replaces wrote hooks and MCP entries for all
    /// seven CLIs whether or not you had them. Configuring a CLI that isn't
    /// installed helps nobody and leaves files behind in a home that never
    /// asked for them.
    #[test]
    fn a_launch_leaves_uninstalled_clis_alone() {
        let home = scratch_home("heal-uninstalled");
        let h = home.to_str().unwrap();
        let report = heal_integrations_in(h, "9.9.9", &only_agy_installed());
        assert!(
            report.repaired.iter().all(|r| r.starts_with("agy")),
            "{:?}",
            report.repaired
        );
        assert!(!home.join(".claude/settings.json").exists());
        assert!(!home.join(".codex/hooks.json").exists());
        assert!(!home.join(".claude.json").exists());
        assert!(!home.join(".config/opencode/plugin/canopy.ts").exists());
    }

    /// An installed CLI does get wired up on first sight — that is the
    /// behaviour the renderer loop had, and the one users expect from an IDE
    /// whose whole point is watching agents work.
    #[test]
    fn a_launch_sets_up_an_installed_cli_it_has_never_seen() {
        let home = scratch_home("heal-first-run");
        let h = home.to_str().unwrap();
        let report = heal_integrations_in(h, "1.0.0", &only_agy_installed());
        assert!(
            report.repaired.iter().any(|r| r.contains("not set up yet")),
            "{:?}",
            report.repaired
        );
        assert!(hooks_are_ours("agy", h));
        assert_eq!(mcp_state("agy", h, h), "ours");
    }

    /// Same version, nothing missing: the pass is a no-op that rewrites
    /// nothing, so a launch can't churn files the user is watching.
    #[test]
    fn a_second_launch_on_the_same_version_changes_nothing() {
        let home = scratch_home("heal-stable");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        heal_integrations_in(h, "1.2.3", &only_agy_installed());
        let hooks = home.join(".gemini/config/hooks.json");
        let before = std::fs::metadata(&hooks).unwrap().modified().unwrap();

        let report = heal_integrations_in(h, "1.2.3", &only_agy_installed());
        assert!(!report.upgraded);
        assert!(report.repaired.is_empty(), "{:?}", report.repaired);
        assert_eq!(
            std::fs::metadata(&hooks).unwrap().modified().unwrap(),
            before,
            "an unchanged integration must not be rewritten"
        );
    }

    /// A cleaned e2e home leaves syntactically valid, Canopy-owned entries
    /// behind. Version-only healing treated those as healthy forever. A normal
    /// restart on the same version must repoint hooks, notify, status line and
    /// MCP registrations to the live helper installed for this home.
    #[test]
    fn a_same_version_launch_repoints_stale_helper_paths() {
        let home = scratch_home("heal-stale-helper");
        let h = home.to_str().unwrap();
        for agent in ["codex", "claude", "aider"] {
            setup_agent(agent, h).unwrap();
        }
        heal_integrations_in(h, "1.2.3", &HashMap::new());

        let old = "/tmp/canopy-vibe-e2e-home/.canopy/bin/canopy-hook";
        let current = helper_path_in(h).to_string_lossy().to_string();
        for path in [
            home.join(".codex/config.toml"),
            home.join(".codex/hooks.json"),
            home.join(".claude/settings.json"),
            home.join(".claude.json"),
            home.join(".aider.conf.yml"),
        ] {
            let body = std::fs::read_to_string(&path).unwrap();
            write(&path, &body.replace(&current, old));
        }
        assert_eq!(mcp_state("codex", h, h), "stale");
        assert_eq!(mcp_state("claude", h, h), "stale");
        assert_eq!(hooks_state("codex", h, h), "stale");
        assert_eq!(hooks_state("claude", h, h), "stale");
        assert_eq!(hooks_state("aider", h, h), "stale");

        let report = heal_integrations_in(h, "1.2.3", &HashMap::new());
        assert!(!report.upgraded);
        for agent in ["codex", "claude", "aider"] {
            assert!(
                report
                    .repaired
                    .iter()
                    .any(|line| line.starts_with(agent) && line.contains("stale helper path")),
                "{agent} was not repaired: {:?}",
                report.repaired
            );
            // Codex's hooks are current but not yet trusted through /hooks.
            let want = if agent == "codex" {
                "untrusted"
            } else {
                "ours"
            };
            assert_eq!(hooks_state(agent, h, h), want);
        }
        assert_eq!(
            mcp_state("codex", h, h),
            "ours",
            "expected {current:?} in {}",
            std::fs::read_to_string(home.join(".codex/config.toml")).unwrap()
        );
        assert_eq!(mcp_state("claude", h, h), "ours");
        assert!(helper_path_in(h).exists(), "repaired commands must resolve");
        for path in [
            home.join(".codex/config.toml"),
            home.join(".codex/hooks.json"),
            home.join(".claude/settings.json"),
            home.join(".claude.json"),
            home.join(".aider.conf.yml"),
        ] {
            let body = std::fs::read_to_string(&path).unwrap();
            assert!(
                body.contains(&current),
                "{} still lacks live helper",
                path.display()
            );
            assert!(
                !body.contains(old),
                "{} still points at dead helper",
                path.display()
            );
        }
    }

    #[test]
    fn a_stale_codex_notify_is_healed_even_when_native_hooks_and_mcp_are_current() {
        let home = scratch_home("heal-stale-notify-only");
        let h = home.to_str().unwrap();
        setup_agent("codex", h).unwrap();
        heal_integrations_in(h, "1.2.3", &HashMap::new());

        let config = home.join(".codex/config.toml");
        let current = helper_path_in(h).to_string_lossy().to_string();
        let old = "/tmp/cleaned-e2e-home/.canopy/bin/canopy-hook";
        let body = std::fs::read_to_string(&config).unwrap();
        let stale = body
            .lines()
            .map(|line| {
                if line.trim_start().starts_with("notify") {
                    line.replace(&current, old)
                } else {
                    line.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        write(&config, &format!("{stale}\n"));

        assert_eq!(mcp_state("codex", h, h), "ours");
        assert_eq!(hooks_state("codex", h, h), "stale");
        let report = heal_integrations_in(h, "1.2.3", &HashMap::new());
        assert!(
            report
                .repaired
                .iter()
                .any(|line| line.starts_with("codex") && line.contains("stale helper path")),
            "{:?}",
            report.repaired
        );
        let healed = std::fs::read_to_string(config).unwrap();
        assert!(healed.contains(&current));
        assert!(!healed.contains(old));
        assert_eq!(hooks_state("codex", h, h), "untrusted");
    }

    /// A version bump re-applies owned integrations, because that is when a
    /// generated hook file's contents can have changed underneath them.
    #[test]
    fn an_upgrade_re_applies_what_it_owns() {
        let home = scratch_home("heal-upgrade");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        heal_integrations_in(h, "1.0.0", &only_agy_installed());
        // Something (an older template, a user edit) left a stale hook file.
        write(&home.join(".gemini/config/hooks.json"), "{}");

        let report = heal_integrations_in(h, "1.0.1", &only_agy_installed());
        assert!(report.upgraded);
        assert!(
            hooks_are_ours("agy", h),
            "the upgrade should have rewritten the stale file"
        );
        assert!(report
            .repaired
            .iter()
            .any(|r| r.contains("upgraded to 1.0.1")));
    }

    /// An MCP server somebody else registered under our name survives the
    /// launch untouched, and the refusal is reported against the step it
    /// belongs to rather than swallowing the hooks step's success with it.
    #[test]
    fn a_launch_does_not_touch_a_foreign_registration() {
        let home = scratch_home("heal-foreign");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        let path = home.join(".gemini/config/mcp_config.json");
        let theirs = r#"{"mcpServers":{"canopy":{"command":"/opt/theirs"}}}"#;
        write(&path, theirs);

        let report = heal_integrations_in(h, "1.0.0", &only_agy_installed());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            theirs,
            "their config must come back byte for byte"
        );
        assert!(
            report.failed.iter().any(|f| f.contains("agy mcp:")),
            "{:?}",
            report.failed
        );
        assert!(
            !report.failed.iter().any(|f| f.contains("agy hooks:")),
            "the hooks step succeeded and must not be reported as failed: {:?}",
            report.failed
        );
        let agy = report.agents.iter().find(|a| a.agent == "agy").unwrap();
        assert_eq!(agy.mcp, "foreign", "and it is visible in the report");
    }

    /// An owned integration is still maintained when the PATH probe comes back
    /// empty — a GUI launch that can't reproduce the login shell must not
    /// orphan hooks we already wrote.
    #[test]
    fn an_owned_integration_survives_a_failed_path_probe() {
        let home = scratch_home("heal-nopath");
        let h = home.to_str().unwrap();
        setup_agent("agy", h).unwrap();
        std::fs::remove_file(home.join(".gemini/config/mcp_config.json")).unwrap();

        let report = heal_integrations_in(h, "1.0.0", &HashMap::new());
        assert_eq!(mcp_state("agy", h, h), "ours");
        assert!(
            report.repaired.iter().any(|r| r.starts_with("agy")),
            "{:?}",
            report.repaired
        );
    }

    // ---------- setup into an account profile ----------

    /// A profile's agents are hooked like the default's, in its own config
    /// root, pointing at the one helper binary in the real home.
    #[test]
    fn setting_up_a_profile_writes_into_its_root_and_leaves_the_default_alone() {
        let home = scratch_home("profile-root");
        let h = home.to_str().unwrap();
        let root = home.join(".canopy/profiles/work");
        std::fs::create_dir_all(root.join(".claude")).unwrap();

        let report = setup_agent_in("claude", root.to_str().unwrap(), h).unwrap();
        assert!(report.ok, "{}", report.summary);

        let settings = root.join(".claude/settings.json");
        assert!(settings.exists(), "profile hooks not written");
        assert!(
            !home.join(".claude/settings.json").exists(),
            "setting up a profile wrote into the default login's config"
        );
        // The hook command must name the helper in the *real* home: a profile
        // has no .canopy/bin of its own, and a hook pointing into one would
        // silently never run.
        let raw = std::fs::read_to_string(&settings).unwrap();
        assert!(
            raw.contains(
                &home
                    .join(".canopy/bin/canopy-hook")
                    .to_string_lossy()
                    .to_string()
            ),
            "profile hooks do not point at the installed helper"
        );
    }

    /// `.claude.json` lives inside CLAUDE_CONFIG_DIR when it is set.
    #[test]
    fn a_profiles_mcp_registration_lands_where_claude_actually_reads_it() {
        let home = scratch_home("profile-mcp");
        let h = home.to_str().unwrap();
        let root = home.join(".canopy/profiles/work");
        std::fs::create_dir_all(root.join(".claude")).unwrap();

        setup_agent_in("claude", root.to_str().unwrap(), h).unwrap();
        assert!(
            root.join(".claude/.claude.json").exists(),
            "MCP registration missing from the profile's state file"
        );
        assert!(
            !root.join(".claude.json").exists(),
            "MCP registration written beside the config dir instead of inside it"
        );
        // The default profile keeps the home-level path it always had.
        assert_eq!(claude_state_path(h, h), home.join(".claude.json"));
    }

    /// A session under a second login writes inside that profile's config dir.
    #[test]
    fn transcripts_are_found_inside_profile_roots_too() {
        let home = scratch_home("profile-transcript");
        let h = home.to_str().unwrap();
        crate::profiles::create(h, "work").unwrap();
        let bucket = crate::profiles::root_for(h, "work").join(".claude/projects/-tmp-app");
        std::fs::create_dir_all(&bucket).unwrap();
        let id = "11111111-2222-3333-4444-555555555555";
        std::fs::write(bucket.join(format!("{id}.jsonl")), "{}\n").unwrap();

        let found = claude_transcript_path(h, id).expect("profile transcript not found");
        assert!(found.starts_with(crate::profiles::root_for(h, "work")));
        // And it is attributed to the account that produced it.
        assert_eq!(crate::profiles::profile_of_path(h, &found), "work");
    }

    /// Not gated on $CANOPY, so the account cannot come from the environment:
    /// a `claude` started outside Canopy carries no CANOPY_PROFILE. The id
    /// belongs to the file the hook lives in.
    #[test]
    fn a_profiles_statusline_names_its_account_in_the_command() {
        let home = scratch_home("statusline-account");
        let h = home.to_str().unwrap();
        let root = crate::profiles::root_for(h, "work");
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        crate::profiles::create(h, "work").unwrap();

        setup_agent_in("claude", root.to_str().unwrap(), h).unwrap();
        let raw = std::fs::read_to_string(root.join(".claude/settings.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let cmd = settings["statusLine"]["command"].as_str().unwrap();
        assert!(
            cmd.contains("--statusline") && cmd.contains("--profile 'work'"),
            "{cmd}"
        );

        // The default account names nothing: its readings already land in the
        // unsuffixed file, and a flag there would be a second way to say so.
        setup_agent("claude", h).unwrap();
        let raw = std::fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let cmd = settings["statusLine"]["command"].as_str().unwrap();
        assert!(
            cmd.contains("--statusline") && !cmd.contains("--profile"),
            "{cmd}"
        );
    }

    /// The tray reads the transcript named by a hook event, behind a whitelist
    /// of directories we installed. `$HOME/.claude` alone refused every session
    /// run under a second account.
    #[test]
    fn a_profiles_transcript_is_readable_and_a_stranger_is_still_refused() {
        let home = scratch_home("transcript-guard");
        let h = home.to_str().unwrap();
        crate::profiles::create(h, "work").unwrap();

        let in_profile =
            crate::profiles::root_for(h, "work").join(".claude/projects/-tmp-app/a.jsonl");
        std::fs::create_dir_all(in_profile.parent().unwrap()).unwrap();
        std::fs::write(&in_profile, "{}\n").unwrap();
        assert!(is_claude_transcript(h, &in_profile));

        let in_default = home.join(".claude/projects/-tmp-app/b.jsonl");
        std::fs::create_dir_all(in_default.parent().unwrap()).unwrap();
        std::fs::write(&in_default, "{}\n").unwrap();
        assert!(is_claude_transcript(h, &in_default));

        // Still a whitelist.
        assert!(!is_claude_transcript(h, &home.join("secrets.jsonl")));
        assert!(!is_claude_transcript(
            h,
            std::path::Path::new("/etc/passwd")
        ));
        // And the extension check survives the widening.
        assert!(!is_claude_transcript(
            h,
            &home.join(".claude/projects/-tmp-app/notes.txt")
        ));
    }

    /// Each login has its own rollout store and its own limits.
    #[test]
    fn codex_plan_limits_are_reported_per_profile() {
        let home = scratch_home("profile-plan");
        let h = home.to_str().unwrap();
        crate::profiles::create(h, "work").unwrap();
        let rollout = |root: &std::path::Path, used: f64| {
            let dir = root.join(".codex/sessions/2026/07/31");
            std::fs::create_dir_all(&dir).unwrap();
            let line = serde_json::json!({
                "payload": { "rate_limits": {
                    "primary": { "used_percent": used, "window_minutes": 300 }
                }}
            });
            std::fs::write(dir.join("r.jsonl"), format!("{line}\n")).unwrap();
        };
        rollout(&home, 10.0);
        rollout(&crate::profiles::root_for(h, "work"), 90.0);

        let default = codex_plan_usage(h, "default", None).unwrap();
        let work = codex_plan_usage(
            &crate::profiles::root_for(h, "work").to_string_lossy(),
            "work",
            None,
        )
        .unwrap();
        assert_eq!(default.windows[0].used_percent, 10.0);
        assert_eq!(work.windows[0].used_percent, 90.0);
        assert_eq!(work.profile, "work");
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{
        clear_stale_stats, http_readiness_status, http_readiness_url, update_working_on_in_dir,
        SessionStats, StatsCache,
    };

    #[cfg(target_os = "linux")]
    #[test]
    fn monitor_counts_processes_once_even_with_worker_threads() {
        use sysinfo::{Pid, ProcessesToUpdate, System};

        let worker = std::thread::spawn(|| {
            let tid = std::fs::read_link("/proc/thread-self").unwrap();
            let tid = tid.file_name().unwrap().to_str().unwrap();
            let tid = Pid::from_u32(tid.parse().unwrap());
            let mut sys = System::new();
            sys.refresh_processes(ProcessesToUpdate::All, true);
            let pids: Vec<_> = super::monitored_processes(&sys)
                .map(|(pid, _)| *pid)
                .collect();
            assert!(pids.contains(&Pid::from_u32(std::process::id())));
            assert!(!pids.contains(&tid));
        });
        worker.join().unwrap();
    }

    #[test]
    fn live_status_updates_the_current_digest_without_rewriting_the_initial_prompt() {
        let dir = std::env::temp_dir().join(format!("canopy-working-on-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.json");
        let current = dir.join("current.json");
        std::fs::write(
            &old,
            serde_json::json!({
                "session_id": "old", "instance": "app", "surface": "7",
                "updated": 1, "working_on": "old focus"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            &current,
            serde_json::json!({
                "session_id": "current", "instance": "app", "surface": "7",
                "updated": 2, "first_prompt": "build the panel",
                "prompts": ["build the panel", "keep going"]
            })
            .to_string(),
        )
        .unwrap();

        assert_eq!(
            update_working_on_in_dir(&dir, "app", 7, "  Wiring the status\nthrough the digest  ",)
                .unwrap(),
            Some(current.clone())
        );
        let changed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(current).unwrap()).unwrap();
        assert_eq!(
            changed["working_on"],
            "Wiring the status through the digest"
        );
        assert_eq!(changed["first_prompt"], "build the panel");
        assert_eq!(
            changed["prompts"],
            serde_json::json!(["build the panel", "keep going"])
        );
        let untouched: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(old).unwrap()).unwrap();
        assert_eq!(untouched["working_on"], "old focus");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn http_readiness_is_pinned_to_localhost_and_the_declared_path() {
        assert_eq!(
            http_readiness_url(4173, "/health/ready?deep=1").unwrap(),
            "http://127.0.0.1:4173/health/ready?deep=1"
        );
        for path in ["", "health", "//example.com/", "/ok\r\nHost: example.com"] {
            assert!(http_readiness_url(4173, path).is_err(), "accepted {path:?}");
        }
        assert!(http_readiness_status(reqwest::StatusCode::NO_CONTENT));
        assert!(http_readiness_status(
            reqwest::StatusCode::TEMPORARY_REDIRECT
        ));
        assert!(!http_readiness_status(reqwest::StatusCode::NOT_FOUND));
        assert!(!http_readiness_status(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_process_memory_uses_a_real_physical_footprint() {
        let measured = super::process_memory_bytes(std::process::id(), 1);
        assert!(
            measured > 1,
            "own process footprint should replace fallback RSS"
        );
    }

    #[test]
    fn final_pty_clears_cached_stats_and_ports_once() {
        let cache = StatsCache(std::sync::Mutex::new(vec![SessionStats {
            id: 7,
            name: "Ember".into(),
            title: "agent".into(),
            cwd: "/tmp/project".into(),
            total_cpu: 1.0,
            total_mem_bytes: 1024,
            procs: Vec::new(),
            ports: vec![4321],
            agent_hint: None,
            quiet_ms: None,
            since_input_ms: None,
            output_bytes: 0,
            desktop_attached: false,
            desktop_outstanding_bytes: 0,
            replay_bytes: 0,
            dropped_output_bytes: 0,
            desktop_delivery_chunks: 0,
            desktop_delivery_bytes: 0,
            desktop_acked_bytes: 0,
            desktop_delivery_chunk_bytes_max: 0,
            desktop_ack_latency_last_ms: 0,
            desktop_ack_latency_max_ms: 0,
            desktop_ack_latency_total_ms: 0,
            desktop_ack_latency_samples: 0,
        }]));
        let mut ports = HashMap::from([(7, vec![4321])]);

        assert!(clear_stale_stats(Some(&cache), &mut ports));
        assert!(cache.0.lock().unwrap().is_empty());
        assert!(ports.is_empty());
        assert!(!clear_stale_stats(Some(&cache), &mut ports));
    }

    /// The manifest must name every CLI we know how to set up. A supported CLI
    /// missing from it declares nothing, which is safe — it falls through to
    /// the process rungs — but silently: its hooks would stop being read and
    /// nothing would say so.
    #[test]
    fn the_fidelity_manifest_covers_every_supported_agent() {
        let declared = crate::agent_life::all_fidelity();
        for cli in crate::agent_cli::integrated_clis() {
            assert!(
                declared.iter().any(|c| c.id == cli.id),
                "{} has an integration adapter but is absent from shared/agentLife/fidelity.json",
                cli.id,
            );
        }
    }
    use super::claude_bucket;
    use super::first_version_token;
    use super::node_package_manager;
    use super::node_update_command;
    use super::probe_target;
    use super::sh_quote;

    // ---------- statusLine wrapping ----------
    //
    // Claude has exactly one statusLine slot. Canopy needs it (the only source
    // of subscription rate limits) but does not get to cost the user theirs,
    // and setup runs again on every upgrade — so these cover the two ways that
    // goes wrong: losing what was there, and nesting inside ourselves.

    const HELPER: &str = "/opt/canopy/canopy-hook";

    fn statusline_command(settings: &serde_json::Value) -> String {
        settings["statusLine"]["command"].as_str().unwrap().into()
    }

    #[test]
    fn claiming_an_empty_slot_installs_a_bare_wrapper() {
        let mut s = serde_json::json!({});
        assert_eq!(
            super::install_claude_statusline(&mut s, HELPER, "default"),
            1
        );
        let cmd = statusline_command(&s);
        assert!(cmd.contains("--statusline"), "{cmd}");
        assert!(
            !cmd.contains("--passthrough"),
            "nothing to pass through: {cmd}"
        );
    }

    #[test]
    fn an_existing_status_line_is_preserved_not_replaced() {
        let mut s = serde_json::json!({
            "statusLine": { "type": "command", "command": "~/.claude/mine.sh" }
        });
        super::install_claude_statusline(&mut s, HELPER, "default");
        assert!(statusline_command(&s).contains("--passthrough '~/.claude/mine.sh'"));
    }

    #[test]
    fn reinstalling_is_idempotent_and_never_nests() {
        let mut s = serde_json::json!({
            "statusLine": { "type": "command", "command": "~/.claude/mine.sh" }
        });
        super::install_claude_statusline(&mut s, HELPER, "default");
        let once = statusline_command(&s);

        // The upgrade path: setup runs again over settings we already wrote.
        assert_eq!(
            super::install_claude_statusline(&mut s, HELPER, "default"),
            0,
            "no change means no needless settings.json write"
        );
        assert_eq!(statusline_command(&s), once);
        assert_eq!(
            once.matches("--statusline").count(),
            1,
            "wrapper must not wrap itself: {once}"
        );
    }

    #[test]
    fn a_quote_in_the_users_command_survives_a_round_trip() {
        // sh_quote escapes it on the way in; unwrap_passthrough must undo that
        // exactly, or each upgrade adds a layer of backslashes.
        let original = r#"sh -c 'echo it'\''s fine'"#;
        let mut s = serde_json::json!({
            "statusLine": { "type": "command", "command": original }
        });
        super::install_claude_statusline(&mut s, HELPER, "default");
        let wrapped = statusline_command(&s);
        assert_eq!(
            super::unwrap_passthrough(&wrapped).as_deref(),
            Some(original)
        );

        super::install_claude_statusline(&mut s, HELPER, "default");
        assert_eq!(
            statusline_command(&s),
            wrapped,
            "escaping must not accumulate"
        );
    }

    // ---------- codex plan limits ----------

    /// Write a rollout under `home`, dated by `day` so filename order matches
    /// the order the test means.
    fn write_rollout_for(
        home: &std::path::Path,
        day: &str,
        session_id: Option<&str>,
        rate_limits: &str,
    ) -> std::path::PathBuf {
        let dir = home.join(".codex/sessions/2026/07").join(day);
        std::fs::create_dir_all(&dir).unwrap();
        let suffix = session_id.map(|id| format!("-{id}")).unwrap_or_default();
        let path = dir.join(format!("rollout-{day}{suffix}.jsonl"));
        // JSONL is one record per line; the fixtures above are wrapped for
        // readability, so collapse them back. Safe here because none of these
        // JSON values contain a literal space.
        let rate_limits: String = rate_limits.split_whitespace().collect();
        let line = format!(
            r#"{{"type":"event_msg","payload":{{"type":"token_count","info":null,"rate_limits":{rate_limits}}}}}"#
        );
        std::fs::write(&path, format!("{line}\n")).unwrap();
        path
    }

    fn write_rollout(home: &std::path::Path, day: &str, rate_limits: &str) -> std::path::PathBuf {
        write_rollout_for(home, day, None, rate_limits)
    }

    fn tmp_home(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("canopy-plan-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn codex_limits_are_read_from_the_rollout() {
        let home = tmp_home("read");
        write_rollout(
            &home,
            "20",
            r#"{"primary":{"used_percent":58.0,"window_minutes":10080,"resets_at":1785291145},
                "secondary":null,"credits":{"has_credits":false},"plan_type":"free"}"#,
        );
        let plan =
            super::codex_plan_usage(home.to_str().unwrap(), "default", None).expect("limits");
        assert_eq!(plan.agent, "codex");
        assert_eq!(plan.plan.as_deref(), Some("free"));
        assert_eq!(plan.windows.len(), 1, "a null secondary is not a window");
        assert_eq!(plan.windows[0].label, "7d");
        assert_eq!(plan.windows[0].used_percent, 58.0);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn active_codex_session_does_not_borrow_a_newer_sessions_percentage() {
        let home = tmp_home("active-session");
        let active_id = "019fe3a6-5c29-7d62-a51d-9803afc76843";
        write_rollout_for(
            &home,
            "20",
            Some(active_id),
            r#"{"primary":{"used_percent":39.0,"window_minutes":10080,"resets_at":1},
                "secondary":null,"credits":{"has_credits":false},"plan_type":"pro"}"#,
        );
        let other = write_rollout_for(
            &home,
            "29",
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
            r#"{"primary":{"used_percent":2.0,"window_minutes":10080,"resets_at":2},
                "secondary":null,"credits":{"has_credits":false},"plan_type":"pro"}"#,
        );
        filetime_bump(&other);

        let global = super::codex_plan_usage(home.to_str().unwrap(), "default", None)
            .expect("newest account snapshot");
        assert_eq!(global.windows[0].used_percent, 2.0);

        let active = super::codex_plan_usage(home.to_str().unwrap(), "default", Some(active_id))
            .expect("active session snapshot");
        assert_eq!(active.windows[0].label, "7d");
        assert_eq!(active.windows[0].used_percent, 39.0);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn unknown_codex_session_does_not_borrow_another_sessions_percentage() {
        let home = tmp_home("unknown-session");
        write_rollout_for(
            &home,
            "29",
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
            r#"{"primary":{"used_percent":2.0,"window_minutes":10080,"resets_at":2}}"#,
        );
        assert!(super::codex_plan_usage(
            home.to_str().unwrap(),
            "default",
            Some("019fe3a6-5c29-7d62-a51d-9803afc76843"),
        )
        .is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    /// The trap this feature actually hits in the wild: a request rejected for
    /// hitting the limit carries no limit headers, so Codex writes
    /// `primary: null` — and that is the NEWEST file. Reading only the newest
    /// rollout reports "no data" exactly when the user is blocked; the last
    /// real reading is still on disk one file back.
    #[test]
    fn a_rate_limited_session_falls_back_to_the_last_real_reading() {
        let home = tmp_home("fallback");
        write_rollout(
            &home,
            "20",
            r#"{"primary":{"used_percent":58.0,"window_minutes":10080,"resets_at":1},
                "secondary":null,"credits":{"has_credits":false},"plan_type":"free"}"#,
        );
        // Newer, and useless: this is what a 429 leaves behind.
        let newer = write_rollout(
            &home,
            "29",
            r#"{"limit_id":"premium","primary":null,"secondary":null,
                "credits":{"has_credits":false,"unlimited":false,"balance":null},"plan_type":null}"#,
        );
        filetime_bump(&newer);

        let plan = super::codex_plan_usage(home.to_str().unwrap(), "default", None)
            .expect("last good reading");
        assert_eq!(plan.windows[0].used_percent, 58.0);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_codex_install_that_never_reported_limits_yields_nothing() {
        let home = tmp_home("empty");
        write_rollout(&home, "29", r#"{"primary":null,"secondary":null}"#);
        // Not zeros: a 0% chip would read as "plenty left" when the truth is
        // that we do not know.
        assert!(super::codex_plan_usage(home.to_str().unwrap(), "default", None).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn both_codex_windows_become_chips_when_both_are_present() {
        let home = tmp_home("two");
        write_rollout(
            &home,
            "20",
            r#"{"primary":{"used_percent":0.0,"window_minutes":300,"resets_at":1},
                "secondary":{"used_percent":10.0,"window_minutes":10080,"resets_at":2},
                "credits":{"has_credits":false},"plan_type":null}"#,
        );
        let plan =
            super::codex_plan_usage(home.to_str().unwrap(), "default", None).expect("limits");
        let labels: Vec<&str> = plan.windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, vec!["5h", "7d"]);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Make a file unambiguously the newest, without sleeping.
    fn filetime_bump(path: &std::path::Path) {
        let now = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        let f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(now).unwrap();
    }

    #[test]
    fn window_labels_read_as_humans_write_them() {
        assert_eq!(super::window_label(300), "5h");
        assert_eq!(super::window_label(10080), "7d");
        // Unknown periods still have to render as something sane.
        assert_eq!(super::window_label(2880), "2d");
        assert_eq!(super::window_label(180), "3h");
        assert_eq!(super::window_label(90), "90m");
    }

    /// The whole point of the rewrite, against a real pty: the terminal's
    /// foreground program is the candidate — not the shell that is idling, and
    /// not a grandchild the program spawned.
    #[cfg(unix)]
    #[test]
    fn the_foreground_program_is_the_candidate() {
        use super::{
            candidate_pid, HashMap, Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind,
        };
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};

        let pty = native_pty_system().openpty(PtySize::default()).unwrap();
        // Interactive, so the shell turns on job control and hands the terminal
        // to what it runs — which is what tcgetpgrp reports.
        let mut cmd = CommandBuilder::new("bash");
        cmd.arg("-i");
        cmd.env("PS1", "$ ");
        let mut child = pty.slave.spawn_command(cmd).unwrap();
        drop(pty.slave);
        let root = child.process_id().unwrap();
        let mut writer = pty.master.take_writer().unwrap();
        // Drain the master: a full buffer would block the shell.
        let mut reader = pty.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0_u8; 4096];
            while reader.read(&mut buf).map(|n| n > 0).unwrap_or(false) {}
        });

        let scan = |sys: &mut System| {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
            );
            let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
            for (pid, proc_) in super::monitored_processes(sys) {
                if let Some(parent) = proc_.parent() {
                    children
                        .entry(parent.as_u32())
                        .or_default()
                        .push(pid.as_u32());
                }
            }
            children
        };
        let settle = |pty: &Box<dyn portable_pty::MasterPty + Send>, want_root: bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let fg = pty.process_group_leader().map(|p| p as u32);
                if (fg == Some(root)) == want_root && fg.is_some() {
                    return fg;
                }
                assert!(Instant::now() < deadline, "pty foreground never settled");
                std::thread::sleep(Duration::from_millis(50));
            }
        };

        let mut sys = System::new();
        // Idle at its prompt: the shell holds its own terminal, and a shell is
        // not something to put in the Agents panel.
        let fg = settle(&pty.master, true);
        let children = scan(&mut sys);
        assert_eq!(candidate_pid(&sys, root, fg, &children), None);

        // Now run something that itself spawns a child. The candidate must be
        // the program the shell started, never the grandchild underneath it —
        // that is the failure mode where an MCP server or a `git` named the row.
        writeln!(writer, "bash -c 'sleep 30 & wait' ").unwrap();
        writer.flush().unwrap();
        let fg = settle(&pty.master, false);
        let children = scan(&mut sys);
        let candidate = candidate_pid(&sys, root, fg, &children).expect("a foreground program");
        assert_eq!(
            sys.process(Pid::from_u32(candidate))
                .and_then(|p| p.parent())
                .map(|p| p.as_u32()),
            Some(root),
            "the candidate must be the shell's own child"
        );
        let _ = child.kill();
    }

    /// Real `--version` output shapes from the registered CLIs, plus the
    /// noise cases: a bare CLI name has no version, and a prerelease suffix
    /// yields its release core.
    #[test]
    fn version_token_matches_real_cli_output() {
        assert_eq!(
            first_version_token("2.1.217 (Claude Code)").as_deref(),
            Some("2.1.217")
        );
        assert_eq!(
            first_version_token("codex-cli 0.98.0").as_deref(),
            Some("0.98.0")
        );
        assert_eq!(
            first_version_token("aider 0.86.1").as_deref(),
            Some("0.86.1")
        );
        assert_eq!(first_version_token("v1.2").as_deref(), Some("1.2"));
        assert_eq!(
            first_version_token("1.2.3-beta.4").as_deref(),
            Some("1.2.3")
        );
        assert_eq!(first_version_token("opencode"), None);
        assert_eq!(first_version_token(""), None);
        // A lone integer (an exit code, a count) must not read as a version.
        assert_eq!(first_version_token("exit 1"), None);
    }

    #[test]
    fn node_install_source_updates_the_path_winner() {
        assert_eq!(
            node_package_manager(
                "/opt/homebrew/lib/node_modules/@sourcegraph/amp/node_modules/@ampcode/cli/bin/amp.exe"
            ),
            Some("npm")
        );
        assert_eq!(
            node_package_manager(
                "/Users/dev/Library/pnpm/global/5/.pnpm/@ampcode+cli@1/node_modules/@ampcode/cli/bin/amp"
            ),
            Some("pnpm")
        );
        assert_eq!(
            node_update_command("npm", "@ampcode/cli").as_deref(),
            Some("npm install -g @ampcode/cli")
        );
        assert_eq!(
            node_update_command("pnpm", "@ampcode/cli").as_deref(),
            Some("pnpm add -g @ampcode/cli")
        );
        assert_eq!(node_update_command("npm", "bad; rm -rf /"), None);
    }

    /// Mirrors the encoding claude applies to bucket directories under
    /// ~/.claude/projects. The `.claude/worktrees` case is the isolation model,
    /// and `/` -> `-` alone gets all three cases wrong.
    #[test]
    fn bucket_encodes_every_non_alphanumeric() {
        assert_eq!(
            claude_bucket("/Users/dev/Projects/my-app/backend/.claude/worktrees/feat"),
            "-Users-dev-Projects-my-app-backend--claude-worktrees-feat",
            "a dot must encode to '-', giving '--claude' where '/.' was"
        );
        assert_eq!(
            claude_bucket("/private/var/folders/d1/2vxk8gl_1mxz/T/scratch"),
            "-private-var-folders-d1-2vxk8gl-1mxz-T-scratch",
            "an underscore must encode to '-'"
        );
        assert_eq!(
            claude_bucket("/Users/dev/Projects/my-demo"),
            "-Users-dev-Projects-my-demo",
            "an existing hyphen survives unchanged"
        );
    }

    /// Where a resume has to run, given the two directories a session reports.
    /// The worktree case is the one that was broken: Canopy moves an agent from
    /// the repo root down into `.claude/worktrees/<name>`, claude re-files the
    /// transcript there, and walking up from the launch dir can never reach it.
    #[test]
    fn resume_dir_finds_the_bucket_below_the_launch_dir() {
        use super::resume_dir;
        let root = "/Users/dev/Projects/app";
        let tree = "/Users/dev/Projects/app/.claude/worktrees/fix+thing";

        // Moved down into a worktree: resume from the worktree.
        assert_eq!(
            resume_dir(root, tree, &claude_bucket(tree)).as_deref(),
            Some(tree)
        );
        // The ordinary case still resolves to the launch dir, even though the
        // agent has since cd'd into a subdirectory.
        assert_eq!(
            resume_dir(
                root,
                "/Users/dev/Projects/app/src/api",
                &claude_bucket(root)
            )
            .as_deref(),
            Some(root)
        );
        // An agent that cd'd somewhere unrelated: the launch dir's own bucket
        // is what a resume needs, and it is still reachable by walking up.
        assert_eq!(
            resume_dir("/Users/dev/Projects/app/src", "/tmp", &claude_bucket(root)).as_deref(),
            Some(root)
        );
        // A transcript filed under neither chain — nothing to offer.
        assert_eq!(resume_dir(root, tree, &claude_bucket("/other/repo")), None);
    }

    /// The case no walk can reach: a session relocated into a worktree whose
    /// digest has since had its `cwd` overwritten from somewhere else entirely
    /// — which is what a failed resume run in the wrong directory does to it.
    /// Neither reported chain touches the worktree any more, and the only
    /// surviving record of where the conversation lives is the transcript.
    #[test]
    fn transcript_dir_recovers_a_relocated_worktree() {
        let dir =
            std::env::temp_dir().join(format!("canopy-transcript-dir-{}", std::process::id()));
        let tree = dir.join(".claude/worktrees/wt-fix");
        std::fs::create_dir_all(&tree).unwrap();
        let file = dir.join("session.jsonl");
        let tree_s = tree.to_string_lossy().to_string();
        let root_s = dir.to_string_lossy().to_string();
        std::fs::write(
            &file,
            format!(
                "{}\n{}\n{}\n",
                serde_json::json!({ "type": "user", "cwd": root_s }),
                serde_json::json!({ "type": "assistant", "cwd": root_s }),
                serde_json::json!({ "type": "relocated", "relocatedCwd": tree_s }),
            ),
        )
        .unwrap();

        // Filed under the worktree's bucket: that is where it resumes from,
        // even though every `cwd` entry in the file says the repo root.
        assert_eq!(
            super::transcript_dir(&file, &claude_bucket(&tree_s)).as_deref(),
            Some(tree_s.as_str())
        );
        // Filed under the root's bucket — the session moved back, or never
        // moved: the entries' own cwd answers, not the relocation.
        assert_eq!(
            super::transcript_dir(&file, &claude_bucket(&root_s)).as_deref(),
            Some(root_s.as_str())
        );
        // A bucket nothing in the file maps to is never guessed at.
        assert_eq!(
            super::transcript_dir(&file, &claude_bucket("/somewhere/else")),
            None
        );
        // Nor is a directory the file names that is no longer on disk — a
        // resume there fails exactly as if it were never recorded.
        std::fs::remove_dir_all(&tree).unwrap();
        assert_eq!(super::transcript_dir(&file, &claude_bucket(&tree_s)), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The encoding is many-to-one, which is why a bucket name is never decoded
    /// back into a path — candidates are encoded and compared instead.
    #[test]
    fn bucket_encoding_is_lossy() {
        assert_eq!(claude_bucket("/a/b-c"), claude_bucket("/a/b_c"));
        assert_eq!(claude_bucket("/a/b.c"), claude_bucket("/a/b-c"));
    }

    #[test]
    #[cfg(unix)]
    fn which_installed_answers_for_present_and_absent_commands() {
        let installed = super::which_installed(&[
            "sh".to_string(),
            "definitely-not-a-real-binary-xyzzy".to_string(),
            super::PROBE_DONE.to_string(),
        ])
        .expect("a login shell is available in tests");
        assert_eq!(installed.get("sh"), Some(&true));
        assert_eq!(
            installed.get("definitely-not-a-real-binary-xyzzy"),
            Some(&false)
        );
        // The sentinel is not a command, even when someone names one after it.
        assert_eq!(installed.get(super::PROBE_DONE), Some(&false));
    }

    #[test]
    fn sh_quote_neutralises_embedded_quotes() {
        assert_eq!(sh_quote("claude"), "'claude'");
        // The POSIX '\'' idiom: close, escaped quote, reopen. Anything that
        // tried to break out ends up as literal text inside the quotes.
        assert_eq!(
            sh_quote("a'; rm -rf /; echo '"),
            r"'a'\''; rm -rf /; echo '\'''"
        );
    }

    /// The whole point of replacing the old charset whitelist: these are the
    /// shapes a rebound enterprise CLI actually takes, and every one of them
    /// used to report "not installed" no matter what was on disk.
    #[test]
    fn probe_target_accepts_the_shapes_an_override_takes() {
        assert_eq!(probe_target("claude").as_deref(), Some("claude"));
        assert_eq!(probe_target("acme-claude").as_deref(), Some("acme-claude"));
        assert_eq!(
            probe_target("/opt/acme/bin/claude").as_deref(),
            Some("/opt/acme/bin/claude")
        );
        assert_eq!(probe_target("claude.sh").as_deref(), Some("claude.sh"));
        // Surrounding whitespace is the user's, not the value's.
        assert_eq!(probe_target("  claude  ").as_deref(), Some("claude"));
    }

    #[test]
    fn probe_target_expands_a_leading_tilde() {
        // Tilde expansion doesn't happen inside the quotes the value lands in,
        // so it has to happen here or `~/bin/claude` never resolves.
        let home = std::env::var("HOME").unwrap();
        assert_eq!(
            probe_target("~/bin/claude").as_deref(),
            Some(format!("{home}/bin/claude").as_str())
        );
    }

    /// `Program Files` is *the* enterprise install location on Windows, and
    /// spaced application paths are ordinary on macOS too. Rejecting them left
    /// the row saying "install" forever — the exact symptom rebinding exists to
    /// end, and the shape the identity-folding test already uses as its fixture.
    #[test]
    fn probe_target_keeps_the_spaces_in_a_path() {
        assert_eq!(
            probe_target(r"C:\Program Files\Acme\Claude.exe").as_deref(),
            Some(r"C:\Program Files\Acme\Claude.exe")
        );
        assert_eq!(
            probe_target("/Applications/Acme CLI/bin/claude").as_deref(),
            Some("/Applications/Acme CLI/bin/claude")
        );
    }

    #[test]
    fn probe_target_rejects_non_candidates() {
        assert_eq!(probe_target(""), None);
        assert_eq!(probe_target("   "), None);
        // Arguments belong to a launch command, not to a field naming one
        // executable — and `command -v` would answer about the wrong thing.
        assert_eq!(probe_target("acme run claude"), None);
        // A newline would corrupt the line-based parse of the probe's output.
        assert_eq!(probe_target("claude\necho pwned"), None);
    }

    // ---------- opencode usage capture ----------
    //
    // opencode keeps running token totals and its own billed cost on `session`
    // rows in a SQLite store, not in an appendable transcript, so its reader
    // is a query rather than a fold. These pin the row → Usage mapping.

    fn opencode_db(tag: &str) -> std::path::PathBuf {
        let root = tmp_home(&format!("oc-{tag}"));
        let dir = root.join(".local/share/opencode");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = rusqlite::Connection::open(dir.join("opencode.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
                cost REAL DEFAULT 0, tokens_input INTEGER DEFAULT 0,
                tokens_output INTEGER DEFAULT 0, tokens_reasoning INTEGER DEFAULT 0,
                tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0,
                time_updated INTEGER);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
             INSERT INTO session VALUES
                ('ses_a', '/w', 'Fix the build',
                 '{\"id\":\"gpt-5.6-sol\",\"providerID\":\"azure\"}',
                 0.25, 100, 200, 50, 9000, 300, 1785898400000),
                ('ses_b', '/w', 'Free ride', 'gpt-5.6-sol',
                 0.0, 10, 20, 0, 0, 0, 1785898300000);
             INSERT INTO message VALUES
                ('m1', 'ses_a', '{\"role\":\"user\"}'),
                ('m2', 'ses_a', '{\"role\":\"assistant\"}'),
                ('m3', 'ses_a', '{\"role\":\"assistant\"}'),
                ('m4', 'ses_b', '{\"role\":\"assistant\"}');",
        )
        .unwrap();
        root
    }

    #[test]
    fn opencode_session_rows_become_usage_candidates() {
        let root = opencode_db("rows");
        let out = super::opencode_sessions(root.to_str().unwrap());
        assert_eq!(out.len(), 2);
        let a = &out[0];
        assert_eq!(a.agent, "opencode");
        assert_eq!(a.session_id, "ses_a");
        assert_eq!(a.cwd, "/w");
        assert_eq!(a.title.as_deref(), Some("Fix the build"));
        // Milliseconds on disk, seconds on the wire.
        assert_eq!(a.updated, 1785898400);
        let u = a.usage.as_ref().expect("usage rides the candidate");
        assert_eq!(u.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(u.input, 100);
        // Reasoning tokens are billed as output.
        assert_eq!(u.output, 250);
        assert_eq!(u.cache_read, 9000);
        assert_eq!(u.cache_creation, 300);
        assert_eq!(u.cost, Some(0.25));
        assert_eq!(u.turns, 2, "turns counts assistant messages only");
        // A bare-string model still resolves, and a zero cost stays None so
        // the frontend can fall back to its estimate.
        let b = &out[1];
        let u = b.usage.as_ref().unwrap();
        assert_eq!(u.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(u.cost, None);
    }

    #[test]
    fn opencode_reader_is_absent_not_empty_without_a_store() {
        let root = tmp_home("oc-none");
        assert!(super::opencode_sessions(root.to_str().unwrap()).is_empty());
    }

    // The status tray's lookup: one session out of the store, billed cost
    // riding along. This is the whole path for a custom provider (Azure) —
    // the frontend has no price row for it, so the CLI's own figure is the
    // only cost that can ever show.
    #[test]
    fn opencode_tray_stats_carry_the_billed_cost() {
        let root = opencode_db("tray");
        let root = root.to_str().unwrap();
        let s = super::opencode_stats_for(root, "ses_a").expect("session is in the store");
        assert_eq!(s.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(s.input_tokens, 100);
        assert_eq!(s.output_tokens, 250);
        assert_eq!(s.cache_read_tokens, 9000);
        assert_eq!(s.cache_creation_tokens, 300);
        assert_eq!(s.turns, 2);
        assert_eq!(s.cost, Some(0.25));
        // Zero-cost rows stay None so the frontend estimate applies; a session
        // the store has never heard of is None, not zeros.
        assert_eq!(super::opencode_stats_for(root, "ses_b").unwrap().cost, None);
        assert!(super::opencode_stats_for(root, "ses_zz").is_none());
    }
}

#[cfg(test)]
mod digest_cache_tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;
    use std::time::{Instant, SystemTime};

    const TTL: Duration = Duration::from_secs(60);

    fn stamp(len: u64, secs: u64) -> FileStamp {
        (
            len,
            Some(SystemTime::UNIX_EPOCH + Duration::from_secs(secs)),
        )
    }

    #[test]
    fn active_rollout_is_scoped_to_profile_and_removed_files_are_evicted() {
        let root = std::env::temp_dir().join(format!(
            "canopy-usage-{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let session = "active";
        for name in ["home", "work"] {
            let cfg = root.join(name);
            let dir = cfg.join(".codex/sessions");
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("rollout.jsonl");
            std::fs::write(
                &path,
                json!({"type":"session_meta","payload":{"id":session,"cwd":name}}).to_string(),
            )
            .unwrap();
            let cfg = cfg.to_string_lossy();
            assert_eq!(active_codex(&cfg, session).unwrap().cwd, name);
            assert_eq!(active_codex(&cfg, session).unwrap().cwd, name);
            assert!(active_codex(&cfg, "other").is_none());
        }
        std::fs::remove_dir_all(&root).unwrap();
        assert!(active_codex(&root.join("work").to_string_lossy(), session).is_none());
    }

    #[test]
    fn concurrent_views_share_a_scan_until_change_or_expiry() {
        let mut slot = None;
        let now = Instant::now();
        let mut scans = 0;
        for (dir, revision, ms, expected) in [
            ("a", 1, 0, 1),
            ("a", 1, 250, 1),
            ("a", 1, 1999, 1),
            ("a", 2, 1999, 2),
            ("a", 2, 3999, 3),
            ("b", 2, 4000, 4),
        ] {
            let (rows, _) = digest_snapshot(
                &mut slot,
                Path::new(dir),
                revision,
                now + Duration::from_millis(ms),
                || {
                    scans += 1;
                    (vec![json!(scans)], Default::default())
                },
            );
            assert_eq!(rows, vec![json!(expected)]);
            assert_eq!(scans, expected);
        }
    }

    #[test]
    fn an_unchanged_file_is_loaded_once() {
        let mut cache = DigestFileCache::default();
        let path = Path::new("/s/a.json");
        let now = Instant::now();
        let mut loads = 0;
        for _ in 0..5 {
            let v = cache.get_or_load(path, stamp(10, 1), now, TTL, || {
                loads += 1;
                Some(json!({"session_id": "a"}))
            });
            assert_eq!(v, Some(json!({"session_id": "a"})));
        }
        assert_eq!(loads, 1);
    }

    #[test]
    fn a_changed_file_is_loaded_again_at_once() {
        let mut cache = DigestFileCache::default();
        let path = Path::new("/s/a.json");
        let now = Instant::now();
        cache.get_or_load(path, stamp(10, 1), now, TTL, || Some(json!({"v": 1})));
        // Same size, newer mtime: still a change.
        let v = cache.get_or_load(path, stamp(10, 2), now, TTL, || Some(json!({"v": 2})));
        assert_eq!(v, Some(json!({"v": 2})));
        let v = cache.get_or_load(path, stamp(11, 2), now, TTL, || Some(json!({"v": 3})));
        assert_eq!(v, Some(json!({"v": 3})));
    }

    #[test]
    fn the_resume_check_is_redone_after_the_ttl() {
        let mut cache = DigestFileCache::default();
        let path = Path::new("/s/a.json");
        let t0 = Instant::now();
        let loads = std::cell::Cell::new(0);
        let mut ask = |at: Instant| {
            cache.get_or_load(path, stamp(10, 1), at, TTL, || {
                loads.set(loads.get() + 1);
                Some(json!({}))
            })
        };
        ask(t0);
        ask(t0 + TTL - Duration::from_secs(1));
        assert_eq!(loads.get(), 1);
        ask(t0 + TTL);
        assert_eq!(loads.get(), 2);
    }

    #[test]
    fn an_unreadable_file_is_dropped_and_tried_again() {
        let mut cache = DigestFileCache::default();
        let path = Path::new("/s/a.json");
        let now = Instant::now();
        cache.get_or_load(path, stamp(10, 1), now, TTL, || Some(json!({"ok": true})));
        // It changed and no longer parses.
        assert_eq!(
            cache.get_or_load(path, stamp(5, 2), now, TTL, || None),
            None
        );
        assert!(cache.entries.is_empty());
        let v = cache.get_or_load(path, stamp(5, 2), now, TTL, || Some(json!({"ok": 2})));
        assert_eq!(v, Some(json!({"ok": 2})));
    }

    #[test]
    fn a_deleted_file_leaves_the_cache() {
        let mut cache = DigestFileCache::default();
        let now = Instant::now();
        for name in ["a", "b"] {
            let path = std::path::PathBuf::from(format!("/s/{name}.json"));
            cache.get_or_load(&path, stamp(1, 1), now, TTL, || Some(json!({})));
        }
        let present: std::collections::HashSet<std::path::PathBuf> =
            [std::path::PathBuf::from("/s/a.json")].into();
        cache.retain_present(&present);
        assert_eq!(cache.entries.len(), 1);
        assert!(cache.entries.contains_key(Path::new("/s/a.json")));
    }
}
