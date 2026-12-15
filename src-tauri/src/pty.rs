//! PTY management: spawn, stream, resize, kill.
//!
//! Design:
//! - One reader thread per session does blocking reads from the PTY master into a
//!   shared `pending` buffer.
//! - One flusher thread per session drains `pending` every FLUSH_INTERVAL (coalescing
//!   many small reads into one IPC message) and sends raw bytes over a `Channel`.
//! - One writer thread per session owns the master's write end and is the only
//!   thread that ever blocks in `write()`. Callers enqueue and return.
//! - Backpressure belongs to the current renderer attachment, not the process.
//!   Acks carry an attachment generation, so a late ack from a destroyed page
//!   cannot release a replacement page's window. While no renderer is attached,
//!   the PTY keeps draining into the bounded Rust scrollback ring instead of
//!   wedging the child behind an abandoned WebView channel.
//! - Teardown: kill the child's whole process group, reader hits EOF, flusher drains,
//!   reaps the child, removes the session, emits `pty:exit`. No zombies, no leaks.

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::broadcast;

pub(crate) mod handover;
#[path = "../../crates/canopy-pty-host/src/modes.rs"]
mod modes;

const FLUSH_INTERVAL: Duration = Duration::from_millis(10);
const PENDING_ACK_BATCHES_MAX: usize = 256;
/// How long the flusher polls for the child's exit status once its output has
/// ended, before reporting the exit without one. Long enough for a normally
/// exiting process (the status is usually there on the first poll), short enough
/// that a process wedged mid-exit can't keep a dead terminal on screen.
const REAP_WAIT: Duration = Duration::from_millis(1000);
const READ_BUF_SIZE: usize = 64 * 1024;
/// One IPC/output-ring delivery. Time coalescing still happens every 10ms, but
/// a burst can never become one multi-megabyte allocation copied through Rust,
/// Tauri and JavaScript at once.
const OUTPUT_CHUNK_MAX: usize = 64 * 1024;
const EXIT_EVENTS_MAX: usize = 1_024;
const DEFAULT_HIGH_WATER: usize = 2 * 1024 * 1024;
/// How much unwritten input a session may queue before writes are refused.
/// A child that has stopped reading its stdin fills the kernel's tty buffer in
/// about a kilobyte, after which every further byte just accumulates here — so
/// this is the point at which we say the terminal is not taking input rather
/// than buffering forever. Far above any realistic paste or agent prompt.
const INPUT_HIGH_WATER: usize = 1024 * 1024;
/// How often the writer thread re-checks for teardown while its queue is empty.
const WRITER_POLL: Duration = Duration::from_millis(250);

/// Input longer than this is typed in pieces of at most this size, `PACE_GAP`
/// apart. An agent TUI (Claude Code) reads a long burst as several pastes, one
/// per kernel read, and on submit kept only the typed tail: an eight-answer
/// reply reached the agent as its last 222 characters. Pieces this size,
/// spaced, read as typing and arrive whole.
const PACE_BYTES: usize = 512;
const PACE_GAP: Duration = Duration::from_millis(30);
/// After a paced write, the next input (the submitting return, sent a beat
/// later) waits this long, so it never joins the burst.
const PACE_SETTLE: Duration = Duration::from_millis(150);

/// Where to cut `bytes` into typed pieces: one piece when short or already a
/// bracketed paste (the app reads that as one paste however it is read),
/// otherwise pieces of at most `PACE_BYTES`, never inside a UTF-8 character.
fn paced_pieces(bytes: &[u8]) -> Vec<&[u8]> {
    if bytes.len() <= PACE_BYTES || bytes.starts_with(b"\x1b[200~") {
        return vec![bytes];
    }
    let mut pieces = Vec::new();
    let mut rest = bytes;
    while rest.len() > PACE_BYTES {
        let mut cut = PACE_BYTES;
        while cut > 0 && (rest[cut] & 0xC0) == 0x80 {
            cut -= 1;
        }
        if cut == 0 {
            cut = PACE_BYTES;
        }
        pieces.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    if !rest.is_empty() {
        pieces.push(rest);
    }
    pieces
}
/// Replay retained while no desktop or remote viewer is attached.
const SCROLLBACK_CAP: usize = 4 * 1024 * 1024;
/// How long the output clock ignores the repaint a redraw nudge provokes.
const NUDGE_QUIET_MS: u64 = 1500;
/// The most time adoption may spend at launch across all sessions; sessions it
/// does not reach stay in the host (their linger still applies).
const ADOPT_BUDGET: Duration = Duration::from_secs(10);
/// Bounded fan-out queue to remote subscribers. Lossy on lag by design: a slow
/// phone is dropped to a resync, never allowed to stall the agent.
const BROADCAST_CAP: usize = 512;
/// Raw desktop channel envelope: magic, flags, reserved bytes, absolute output
/// offset, then PTY bytes. The offset lets a hidden xterm detach and request
/// only what arrived after it stopped, preserving its older 5,000-line buffer.
const DESKTOP_CHUNK_HEADER: usize = 16;
const DESKTOP_CHUNK_MAGIC: &[u8; 4] = b"CPTY";
const DESKTOP_CHUNK_GAP: u8 = 1;

fn desktop_chunk(start: u64, gap: bool, data: &[u8]) -> Vec<u8> {
    let mut framed = Vec::with_capacity(DESKTOP_CHUNK_HEADER + data.len());
    framed.extend_from_slice(DESKTOP_CHUNK_MAGIC);
    framed.push(if gap { DESKTOP_CHUNK_GAP } else { 0 });
    framed.extend_from_slice(&[0, 0, 0]);
    framed.extend_from_slice(&start.to_le_bytes());
    framed.extend_from_slice(data);
    framed
}

/// What a remote subscriber receives off a session's fan-out: coalesced output
/// bytes, or a size change so a remote terminal can render the TUI at the same
/// grid the PTY is actually using (not the phone's width).
#[derive(Clone)]
pub enum PtyEvent {
    Data(Arc<[u8]>),
    Resize(u16, u16),
}
/// How long a terminal's process group gets to exit on SIGTERM before we force
/// it. Agent CLIs use this window to flush their conversation transcript and run
/// their stop hooks — the difference between a session you can resume later and
/// one whose history never existed. Long enough for that, short enough that
/// quitting the app never feels stuck.
const GRACE: Duration = Duration::from_millis(2500);
/// After SIGKILL the job has nothing left to do but be reaped by its shell.
const FORCE_WAIT: Duration = Duration::from_millis(3000);

enum Signal {
    Stop,
    Force,
}

fn signal_group(group: u32, signal: Signal) {
    #[cfg(unix)]
    unsafe {
        let number = match signal {
            Signal::Stop => libc::SIGTERM,
            Signal::Force => libc::SIGKILL,
        };
        libc::killpg(group as libc::pid_t, number);
    }
    #[cfg(not(unix))]
    let _ = (group, signal);
}

fn group_alive(group: u32) -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::killpg(group as libc::pid_t, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = group;
        false
    }
}

/// A tag unique to this app launch, stamped onto every terminal it spawns
/// (env `CANOPY_INSTANCE`) and recorded in each session digest. Pid distinguishes
/// concurrent instances; the launch timestamp distinguishes a restart that reuses
/// a pid. Used to pair a session digest with the terminal it actually belongs to,
/// since the pty id alone is not unique across instances or restarts.
pub fn instance_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        // With the host on and a previous launch's terminals still running, this
        // launch carries their token, so the agents inside keep pairing: their
        // env, digests and sidecars already name it.
        if let Some(token) = crate::pty_hosted::reused_instance() {
            return token;
        }
        launch_token().to_string()
    })
}

/// A tag unique to this app launch and never reused. Equal to `instance_token()`
/// except when this launch adopted a previous launch's hosted terminals (the
/// token is then theirs). What marks "which launch started this task": the stale
/// sweep must see every earlier launch's runs as stale even when the pairing
/// token is carried over.
pub fn launch_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        let pid = std::process::id();
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("{pid:x}-{ms:x}")
    })
}

/// This launch's instance tag, for the frontend to match against digests.
#[tauri::command]
pub fn instance_id() -> String {
    instance_token().to_string()
}

/// This launch's own tag, for stamping tasks and sweeping the previous launch's.
#[tauri::command]
pub fn launch_id() -> String {
    launch_token().to_string()
}

/// Whether terminals are hosted in this launch, so Quit leaves them running.
/// Fixed at startup (env, then the saved setting, then the platform default);
/// Windows never hosts.
#[tauri::command]
pub fn pty_host_enabled() -> bool {
    cfg!(unix) && crate::pty_hosted::enabled()
}

/// The saved "Keep terminals running after quit" choice, for Settings.
#[tauri::command]
pub fn pty_host_setting() -> crate::pty_hosted::HostSetting {
    crate::pty_hosted::host_setting()
}

/// Save the choice. It is read at the next launch, not this one.
#[tauri::command]
pub fn pty_host_set_setting(on: bool) -> Result<(), String> {
    let path = crate::pty_hosted::setting_path().ok_or("no home folder to save to")?;
    crate::pty_hosted::write_setting(&path, on)
}

/// Quit the app. `stop_all` is "Quit and Stop All": first the host is asked to
/// stop what this app does not hold (an earlier launch's terminals nobody is
/// attached to, this launch's strays); a failure there is returned for the
/// dialog to show, and nothing quits. Then exit stops this app's terminals,
/// hosted ones included. Teardown itself stays in `RunEvent::Exit`, so both
/// quits share one path. Async: the host calls must not block the main thread.
#[tauri::command(async)]
pub fn app_quit(app: AppHandle, stop_all: bool) -> Result<(), String> {
    if stop_all {
        let pty = app.state::<PtyManager>();
        pty.stop_left_running(STOP_ALL_HOST_WAIT)?;
        pty.stop_all_on_quit();
    }
    app.exit(0);
    Ok(())
}

/// What "Quit and Stop All" would stop beyond the terminals this app holds:
/// the host's sessions nobody is attached to (an earlier launch's agents that
/// could not be adopted, say). The dialog counts these with the app's own
/// terminals, so it asks whenever an agent would die, not only when one is in
/// a tab. An unreachable host is an error, not "nothing".
#[tauri::command(async)]
pub fn pty_stop_all_preview(app: AppHandle) -> Result<Vec<crate::pty_hosted::StopTarget>, String> {
    app.state::<PtyManager>()
        .stop_all_preview(STOP_ALL_HOST_WAIT)
}

/// What the user should know about hosted terminals this launch: it fell back
/// to in-process terminals (which die on Quit), or some sessions could not be
/// adopted.
#[tauri::command]
pub fn pty_host_notice() -> crate::pty_hosted::HostNotice {
    crate::pty_hosted::host_notice()
}

/// How long "Quit and Stop All" waits for the host to list its sessions: the
/// user asked, so longer than the launch path's one second.
const STOP_ALL_HOST_WAIT: Duration = Duration::from_secs(5);

/// What `PtyManager::start_session` needs once a child and its master exist.
struct SessionParts {
    id: u32,
    session_generation: u64,
    pid: Option<u32>,
    kind: SessionKind,
    execution_context: Option<crate::execution::ExecutionContext>,
    recovered_run: bool,
    recovered_command: Option<String>,
    run_command_id: Option<String>,
    shell: String,
    cwd: String,
    child: Box<dyn Child + Send + Sync>,
    master_box: Box<dyn MasterPty + Send>,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    desktop: Option<DesktopSink>,
    high_water: Option<usize>,
    cols: u16,
    rows: u16,
    /// Output the session produced before this app attached (an adopted
    /// session's replay from the host). It goes straight into the replay ring so
    /// a new tab can show it, without stamping "last output" or waking the
    /// attention machinery as if the agent had just spoken. Empty for a spawn.
    history: Vec<u8>,
    /// Absolute offset of `history[0]` in the session's output stream.
    history_start: u64,
    /// Escape sequences restoring terminal modes evicted before `history[0]`.
    history_mode_preamble: Option<String>,
    /// See `Session::survives_quit`.
    survives_quit: bool,
}

pub struct Session {
    pub id: u32,
    /// Rust-owned lifetime identity, independent of renderer and attachment
    /// generations. It never changes for this child process.
    pub session_generation: u64,
    pub pid: Option<u32>,
    pub kind: SessionKind,
    pub execution_context: Option<crate::execution::ExecutionContext>,
    pub run: bool,
    pub command: Option<String>,
    pub run_command_id: Option<String>,
    /// Canopy's stable, human-facing name for this terminal. This is display
    /// metadata only: bridge credentials and every privileged operation remain
    /// keyed by the PTY id + private token.
    pub name: Mutex<String>,
    /// The generated name restored when the user clears a rename.
    default_name: String,
    pub title: Mutex<String>,
    pub cwd: String,
    /// Input queued for the writer thread, and the signal that wakes it. The
    /// PTY master's write end lives on that thread and nowhere else, so a child
    /// that has stopped reading can only ever block the writer thread — never
    /// the caller, which for `pty_write` is the main/IPC thread.
    input: Mutex<Vec<u8>>,
    input_ready: Condvar,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
    shutdown: AtomicBool,
    eof: AtomicBool,
    pending: Mutex<VecDeque<u8>>,
    /// The one desktop renderer currently consuming this session. Kept behind
    /// a replaceable attachment so a WebView reload can discard the old channel
    /// and its unacked-byte count without touching the child process.
    desktop: Mutex<Option<DesktopAttachment>>,
    /// Shared/read while evaluating a desktop Channel frame; native renderer
    /// reload takes the write side before detaching streams and destroying the
    /// WebView, so an eval can never begin against a renderer being replaced.
    desktop_delivery_gate: Arc<RwLock<()>>,
    next_attachment: AtomicU64,
    high_water: usize,
    /// Recent output kept for remote (Canopy Remote) attach — a catch-up
    /// snapshot only, independent of the WebView's own scrollback.
    scrollback: Mutex<VecDeque<u8>>,
    /// Terminal modes active at the start of `scrollback` (accumulated from
    /// bytes evicted from the front of the ring, or carried over from a hosted
    /// session on adoption). Always locked only while `scrollback` is held.
    evicted_modes: Mutex<modes::TerminalModeTracker>,
    /// The PTY's current grid, so a remote viewer can size its terminal to match
    /// what the desktop set (the pty is the authority — see PtyGeometry).
    size: Mutex<(u16, u16)>,
    /// Fans output + resize events out to remote subscribers, alongside the
    /// WebView `Channel`. Bounded + lossy so remote lag never touches PTY
    /// backpressure.
    subscribers: broadcast::Sender<PtyEvent>,
    /// When this terminal last painted, and how much it has painted in total.
    ///
    /// The decisive signal for "is this agent working". A turn in flight is
    /// silent in hook events by construction — nothing fires between the last
    /// tool call and the end of the turn — and near-zero in CPU while the model
    /// responds, so the two signals the lifecycle used to lean on go quiet
    /// together over exactly the window that matters. A CLI redrawing a spinner
    /// is neither: it is writing bytes.
    ///
    /// Stamped in `record_remote`, which already runs on every flush with the
    /// bytes in hand, so this costs no syscall and no extra wakeup. The byte
    /// counter is here because a terminal repainting the same frame is still
    /// output — diffing rendered text would call that silence.
    last_output_ms: AtomicU64,
    /// Quitting the app leaves this terminal running in the PTY host instead of
    /// stopping it: a hosted terminal that a later launch can adopt (not a
    /// micro-task or run-bound one, which are never adopted).
    survives_quit: bool,
    /// Output before this time does not stamp `last_output_ms`: the repaint a
    /// redraw nudge provokes is not the agent speaking.
    stamp_quiet_until_ms: AtomicU64,
    output_bytes: AtomicU64,
    /// Bytes evicted from the front of the replay ring. A reattaching terminal
    /// gets an explicit marker instead of silently presenting a partial history
    /// as though it were complete.
    dropped_output_bytes: AtomicU64,
    /// Content-free delivery counters for soak tests and incident telemetry.
    /// These are cumulative for the PTY lifetime and never retain a chunk.
    desktop_delivery_chunks: AtomicU64,
    desktop_delivery_bytes: AtomicU64,
    desktop_acked_bytes: AtomicU64,
    desktop_delivery_chunk_bytes_max: AtomicU64,
    desktop_ack_latency_last_ms: AtomicU64,
    desktop_ack_latency_max_ms: AtomicU64,
    desktop_ack_latency_total_ms: AtomicU64,
    desktop_ack_latency_samples: AtomicU64,
    /// When the human last typed, so the CLI's echo of a keystroke is not read
    /// as the agent working.
    last_input_ms: AtomicU64,
    /// Set when this app gave the terminal to a native window on purpose
    /// (`handover.rs`): its output ending is then not an exit, so the flusher
    /// drops the session quietly instead of reporting the terminal gone.
    handed_over: AtomicBool,
}

struct DesktopAttachment {
    renderer_generation: u64,
    generation: u64,
    channel: Option<Channel<InvokeResponseBody>>,
    replay: Option<DesktopRead>,
    queued: VecDeque<(u64, Vec<u8>)>,
    outstanding: usize,
    pending_acks: PendingAckLedger,
}

#[derive(Default)]
struct PendingAckLedger {
    batches: VecDeque<(usize, u64)>,
}

impl PendingAckLedger {
    fn record(&mut self, bytes: usize, sent_ms: u64) {
        if bytes == 0 {
            return;
        }
        if self.batches.len() >= PENDING_ACK_BATCHES_MAX {
            if let Some((pending, _oldest_sent_ms)) = self.batches.back_mut() {
                *pending = pending.saturating_add(bytes);
            }
        } else {
            self.batches.push_back((bytes, sent_ms));
        }
    }

    fn acknowledge(&mut self, bytes: usize, now_ms: u64) -> Option<u64> {
        if bytes == 0 {
            return None;
        }
        let latency = self
            .batches
            .front()
            .map(|(_, sent)| now_ms.saturating_sub(*sent))?;
        let mut remaining = bytes;
        while remaining > 0 {
            let Some((pending, _)) = self.batches.front_mut() else {
                break;
            };
            let consumed = remaining.min(*pending);
            *pending -= consumed;
            remaining -= consumed;
            if *pending == 0 {
                self.batches.pop_front();
            }
        }
        Some(latency)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.batches.len()
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    /// Spawned by a visible desktop tab. Recreate the tab after a renderer
    /// replacement and kill the process only when the user explicitly closes it.
    Desktop,
    /// Spawned by Canopy Remote. A desktop tab is only a viewer and closing it
    /// must leave the remotely-owned process alive.
    Remote,
    /// A task surface with no tab. Never manufacture a terminal tab for it.
    Detached,
}

pub(crate) struct DesktopSink {
    renderer_generation: u64,
    channel: Channel<InvokeResponseBody>,
}

#[derive(Clone, Copy)]
pub struct DesktopDeliveryMetrics {
    pub attached: bool,
    pub outstanding_bytes: u64,
    pub replay_bytes: u64,
    pub dropped_output_bytes: u64,
    pub delivery_chunks: u64,
    pub delivery_bytes: u64,
    pub acked_bytes: u64,
    pub delivery_chunk_bytes_max: u64,
    pub ack_latency_last_ms: u64,
    pub ack_latency_max_ms: u64,
    pub ack_latency_total_ms: u64,
    pub ack_latency_samples: u64,
}

/// Wall-clock milliseconds. Only ever differenced against itself.
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// How long an exited session's output stays readable, and how many such
/// sessions are kept. Bounded on both axes because this is memory held for
/// processes that are already gone: at SCROLLBACK_CAP each, the ceiling is
/// REAPED_SESSIONS × 256 KB.
const REAPED_TTL: Duration = Duration::from_secs(60);
const REAPED_SESSIONS: usize = 8;
/// Cap retained output for exited sessions at 256 KiB (matching the doc
/// comment above) instead of retaining up to 8 × 4 MiB = 32 MiB of dead rings.
const REAPED_SCROLLBACK_CAP: usize = 256 * 1024;

type ReapedOutput = Arc<Mutex<VecDeque<(u32, Vec<u8>, std::time::Instant)>>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KillAllReport {
    pub requested: u64,
    pub force_signals: u64,
}

/// Keep an exited session's output readable for a short while. Called once,
/// immediately before the session leaves the live map.
fn reap_output(reaped: &ReapedOutput, id: u32, session: &Session) {
    let bytes: Vec<u8> = {
        let guard = session.scrollback.lock().unwrap();
        let skip = guard.len().saturating_sub(REAPED_SCROLLBACK_CAP);
        guard.iter().skip(skip).copied().collect()
    };
    let mut reaped = reaped.lock().unwrap();
    reaped.push_back((id, bytes, std::time::Instant::now()));
    let now = std::time::Instant::now();
    while reaped
        .front()
        .is_some_and(|(_, _, at)| now.duration_since(*at) > REAPED_TTL)
    {
        reaped.pop_front();
    }
    while reaped.len() > REAPED_SESSIONS {
        reaped.pop_front();
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<u32, Arc<Session>>>>,
    /// Renderer-pulled exit records. Event-plugin listener registration can
    /// outlive a WebKit page being replaced and wedge the following page's IPC
    /// bridge, so exits use the same bounded pull model as recovered output.
    exits: Arc<Mutex<VecDeque<(u64, PtyExit)>>>,
    next_exit_sequence: Arc<AtomicU64>,
    spawns: Arc<Mutex<VecDeque<(u64, PtySpawned)>>>,
    next_spawn_sequence: Arc<AtomicU64>,
    /// Output of sessions that have exited, kept briefly.
    ///
    /// Teardown removes the session and then emits `pty:exit`, so every
    /// consumer that waits for the exit and *then* reads the output — which is
    /// the only correct order, since output is not complete until the process
    /// is — used to find the session already gone and get nothing. That is how
    /// a one-shot check or a package install loses the very output it ran for.
    ///
    /// Emitting the event before the removal would only narrow the race, not
    /// close it, and would briefly advertise a live session that is not. So the
    /// bytes outlive the session instead.
    reaped: Arc<Mutex<VecDeque<(u32, Vec<u8>, std::time::Instant)>>>,
    next_id: AtomicU32,
    next_session_generation: AtomicU64,
    /// Monotonic identity of the currently authoritative JavaScript page.
    /// Registering a new page detaches every channel held by the previous one.
    renderer_generation: AtomicU64,
    /// Serializes the small generation-sensitive parts of register, attach and
    /// session insertion. Without it, a stale page could pass validation, pause,
    /// then insert its channel just after the replacement detached everything.
    renderer_gate: Mutex<()>,
    /// Serializes native WebView destruction with Channel evaluation. Tauri's
    /// macOS `Channel::send` calls `Webview::eval`; allowing that call to race a
    /// reload can wedge WebKit's dispatcher beyond the lifetime of either page.
    desktop_delivery_gate: Arc<RwLock<()>>,
    /// Set by "Quit and Stop All": this quit stops hosted terminals too,
    /// instead of leaving them running for a later launch to adopt.
    stop_hosted_on_quit: AtomicBool,
    /// Sessions that are only a window onto a terminal on another machine
    /// (tailnet_client.rs). Keyed by session id; an entry goes when its session
    /// ends. Such a session has no local process, so it is kept out of every
    /// listing and lookup that would treat its working directory or output as
    /// something on this machine.
    proxies: Arc<Mutex<HashMap<u32, Arc<dyn ProxyLink>>>>,
    /// Terminals a native window holds right now (`handover.rs`), by pty id.
    /// They are out of `sessions`, because this app has no connection to them,
    /// but they are still this app's terminals: what it keeps here is what it
    /// needs to take one back.
    handed: Mutex<HashMap<u32, handover::Handed>>,
}

/// The control surface of a proxy session's link to another machine. Closing
/// only lets go of the link: the process over there is never touched.
pub trait ProxyLink: Send + Sync {
    /// Drop the link. The session ends with it.
    fn close(&self);
    /// Try again after the link gave up ("lost").
    fn reconnect(&self);
}

/// What a proxy session is made of, built by `tailnet_client` (the same pattern
/// as a hosted session's `HostMaster`: a `MasterPty` that is not a local tty).
pub(crate) struct ProxyParts {
    pub child: Box<dyn Child + Send + Sync>,
    pub master: Box<dyn MasterPty + Send>,
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    pub link: Arc<dyn ProxyLink>,
    pub cols: u16,
    pub rows: u16,
    pub cwd: String,
    pub title: String,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self {
            sessions: Default::default(),
            exits: Default::default(),
            next_exit_sequence: Default::default(),
            spawns: Default::default(),
            next_spawn_sequence: Default::default(),
            reaped: Default::default(),
            next_id: AtomicU32::new(0),
            next_session_generation: AtomicU64::new(0),
            renderer_generation: AtomicU64::new(0),
            renderer_gate: Mutex::new(()),
            desktop_delivery_gate: Arc::new(RwLock::new(())),
            stop_hosted_on_quit: AtomicBool::new(false),
            proxies: Default::default(),
            handed: Default::default(),
        }
    }
}

#[derive(Serialize, Clone)]
pub struct PtyExit {
    pub id: u32,
    pub session_generation: u64,
    pub exit_code: Option<u32>,
    pub requested: bool,
}

#[derive(Serialize)]
pub struct PtyEventBatch {
    pub exit_cursor: u64,
    pub exits: Vec<PtyExit>,
    pub spawn_cursor: u64,
    pub spawns: Vec<PtySpawned>,
}

/// Emitted (`pty:spawned`) when a headless PTY is opened remotely, so the
/// desktop can open a tab attached to it.
#[derive(Serialize, Clone)]
pub struct PtySpawned {
    pub id: u32,
    pub session_generation: u64,
    pub cwd: String,
    pub name: String,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub project_id: Option<String>,
    pub execution_context: Option<crate::execution::ExecutionContext>,
    pub run: bool,
    pub command: Option<String>,
    pub run_command_id: Option<String>,
}

/// A live PTY session, minimally: enough for a remote client to know which
/// agent digests are currently attachable (correlated by id == digest.surface).
#[derive(Serialize, Clone)]
pub struct PtySummary {
    pub id: u32,
    pub session_generation: u64,
    pub pid: Option<u32>,
    pub cwd: String,
    pub name: String,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub kind: SessionKind,
    pub project_id: Option<String>,
    pub execution_context: Option<crate::execution::ExecutionContext>,
    pub run: bool,
    pub command: Option<String>,
    pub run_command_id: Option<String>,
    pub replay_start: u64,
    pub replay_end: u64,
}

#[derive(Serialize, Clone)]
pub struct SpawnResult {
    pub id: u32,
    pub session_generation: u64,
    pub pid: Option<u32>,
    pub name: String,
    /// The size the pty was actually opened at — see PtyGeometry.
    pub cols: u16,
    pub rows: u16,
    /// Present only when output is attached to the desktop renderer.
    pub generation: Option<u64>,
}

/// The size a pty agreed to, which is not always the size that was asked for.
///
/// The pty is the authority here, not the webview. The shell lays out its line
/// against the winsize we set via TIOCSWINSZ, so a terminal rendering at a width
/// the pty never agreed to wraps every redraw against the wrong column and
/// smears the line. Callers set their grid from what the pty confirms.
#[derive(Serialize, Clone)]
pub struct PtyGeometry {
    pub cols: u16,
    pub rows: u16,
}

impl PtyManager {
    fn allocate_session_identity(&self) -> Result<(u32, u64), String> {
        let id = self
            .next_id
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |value| {
                value.checked_add(1)
            })
            .map(|previous| previous + 1)
            .map_err(|_| "terminal session id space exhausted".to_string())?;
        let generation = self
            .next_session_generation
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |value| {
                value.checked_add(1)
            })
            .map(|previous| previous + 1)
            .map_err(|_| "terminal session generation space exhausted".to_string())?;
        Ok((id, generation))
    }

    /// Take over terminals a previous launch left running in the PTY host, before
    /// the renderer registers, so the existing recovery path routes them to tabs
    /// like any surviving session. Same id, generation and instance as before;
    /// history goes into the replay ring without counting as fresh output.
    /// Returns how many were adopted. A session that cannot be taken is left in
    /// the host untouched (its linger still applies).
    #[cfg(unix)]
    pub fn adopt_hosted<R: tauri::Runtime>(&self, app: AppHandle<R>) -> usize {
        // Only a launch that found a previous launch's terminals has anything to
        // do; otherwise starting the app must not start a host just to ask it.
        let Some(instance) = crate::pty_hosted::reused_instance() else {
            return 0;
        };
        // Raise the id and generation floor before anything can fail below: a
        // session that cannot be adopted is still running, and its id must not
        // be handed to a new terminal under the same token. Asked with a
        // non-launching client, so it holds even when hosting is unavailable.
        self.seed_identity_floor(&instance);
        let Some(client) = crate::pty_hosted::client() else {
            return 0;
        };
        self.adopt_from(app, &client, &instance)
    }

    #[cfg(unix)]
    fn seed_identity_floor(&self, instance: &str) {
        if let Some((id, generation)) = crate::pty_hosted::identity_floor(instance) {
            self.next_id.fetch_max(id, Ordering::SeqCst);
            self.next_session_generation
                .fetch_max(generation, Ordering::SeqCst);
        }
    }

    #[cfg(unix)]
    fn adopt_from<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        client: &crate::pty_hosted::Client,
        instance: &str,
    ) -> usize {
        let client = client.clone();
        let mut adopted = 0;
        let deadline = std::time::Instant::now() + ADOPT_BUDGET;
        for found in crate::pty_hosted::adoptable(&client, instance) {
            if std::time::Instant::now() >= deadline {
                crate::pty_hosted::note_left_behind(
                    Some(found.meta.id),
                    "adoption took too long and it was left in the host",
                );
                continue;
            }
            if self.sessions.lock().unwrap().contains_key(&found.meta.id) {
                continue;
            }
            let taken = match crate::pty_hosted::adopt(&client, &found) {
                Ok(taken) => taken,
                Err(error) => {
                    crate::pty_hosted::note_left_behind(
                        Some(found.meta.id),
                        format!("could not adopt it: {error}"),
                    );
                    continue;
                }
            };
            let (reader, writer) = match taken
                .master
                .try_clone_reader()
                .and_then(|r| taken.master.take_writer().map(|w| (r, w)))
            {
                Ok(pair) => pair,
                Err(error) => {
                    crate::pty_hosted::note_left_behind(
                        Some(found.meta.id),
                        format!("could not adopt it: {error}"),
                    );
                    continue;
                }
            };
            let meta = taken.meta;
            let meta_id = meta.id;
            // The agent still holds the credential the previous launch minted,
            // and its hooks reach this launch through the stable socket.
            // Recognise that credential under the identity it had, spawn-tree
            // position included, but only from sealed metadata: anything else
            // may have been written by any process of this user, and is adopted
            // as a terminal with no credential.
            let readopted = readopt_credential(&app, &meta, found.info.id);
            self.next_id.fetch_max(meta.id, Ordering::SeqCst);
            self.next_session_generation
                .fetch_max(meta.generation, Ordering::SeqCst);
            let kind = if meta.kind == "remote" {
                SessionKind::Remote
            } else {
                SessionKind::Desktop
            };
            let shell = meta.command.clone().unwrap_or_else(default_shell);
            let parts = SessionParts {
                id: meta.id,
                session_generation: meta.generation,
                pid: Some(taken.pid),
                kind,
                execution_context: meta.execution_context,
                recovered_run: meta.run,
                recovered_command: meta.command,
                run_command_id: meta.run_command_id,
                shell,
                cwd: meta.cwd,
                child: taken.child,
                master_box: taken.master,
                reader,
                writer,
                desktop: None,
                high_water: None,
                cols: taken.cols,
                rows: taken.rows,
                history: taken.history,
                history_start: taken.history_start,
                history_mode_preamble: taken.mode_preamble,
                survives_quit: true,
            };
            match self.start_session(app.clone(), parts) {
                Ok(_) => {
                    adopted += 1;
                    if let Some(session) = self.get(meta_id) {
                        // Off the launch path: it sleeps between the two sizes.
                        thread::spawn(move || session.nudge_redraw());
                    }
                }
                Err(error) => {
                    undo_readopt(&app, meta_id, readopted);
                    eprintln!("canopy: could not start adopted terminal: {error}");
                }
            }
        }
        adopted
    }

    #[cfg(not(unix))]
    pub fn adopt_hosted<R: tauri::Runtime>(&self, _app: AppHandle<R>) -> usize {
        0
    }
}

/// Register an adopted terminal's credential from its sealed metadata.
/// Returns whether this call registered it, which is the only case in which a
/// failed adoption may retire it again.
#[cfg(unix)]
fn readopt_credential<R: tauri::Runtime>(
    app: &AppHandle<R>,
    meta: &crate::pty_hosted::HostedMeta,
    host_id: u32,
) -> bool {
    let Some(ctx) = app.try_state::<crate::context::ContextBridge>() else {
        return false;
    };
    if meta.bridge.is_none() {
        // Spawned before verifiers existed: terminal only, as before.
        return false;
    }
    let key = crate::adoption_seal::key();
    let Some((verifier, lineage)) =
        crate::pty_hosted::trusted_credential(meta, key.as_ref(), host_id)
    else {
        eprintln!(
            "canopy: adopted terminal {} has unsealed or invalid metadata; it keeps no bridge credential",
            meta.id
        );
        return false;
    };
    let identity = crate::context::AgentIdentity {
        pty_id: meta.id,
        instance: meta.instance.clone(),
        cwd: meta.cwd.clone(),
        run_id: meta.run_id.clone(),
        attempt_id: meta.attempt_id.clone(),
        spawn_depth: 0,
        parent_pty_id: None,
    };
    let registered = ctx.readopt_agent(&verifier, identity, lineage);
    if !registered {
        eprintln!(
            "canopy: adopted terminal {} keeps no bridge credential",
            meta.id
        );
    }
    registered
}

/// Hand back a credential `readopt_credential` registered, when the adoption it
/// was for failed. A refused readopt registered nothing, and retiring by pty id
/// then would remove a live terminal's credential instead.
#[cfg(unix)]
fn undo_readopt<R: tauri::Runtime>(app: &AppHandle<R>, pty_id: u32, readopted: bool) {
    if !readopted {
        return;
    }
    if let Some(ctx) = app.try_state::<crate::context::ContextBridge>() {
        ctx.retire_agent(pty_id);
    }
}

impl PtyManager {
    pub fn sessions(&self) -> Arc<Mutex<HashMap<u32, Arc<Session>>>> {
        self.sessions.clone()
    }

    /// Look up a live session by id.
    pub fn get(&self, id: u32) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(&id).cloned()
    }

    pub fn live_count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    /// Where every live terminal is working. Just the directories — `summaries`
    /// answers the same question but builds a whole record per session, and the
    /// mesh gate calls this on an HTTP path.
    pub fn live_cwds(&self) -> Vec<String> {
        let proxies = self.proxy_ids();
        self.sessions
            .lock()
            .unwrap()
            .values()
            .filter(|s| !proxies.contains(&s.id))
            .map(|s| s.cwd.clone())
            .collect()
    }

    /// Every session live right now, so a remote client can determine which
    /// agents are attachable authoritatively — without waiting on (or trusting)
    /// the periodic `pty:stats` event.
    pub fn summaries(&self) -> Vec<PtySummary> {
        // A window onto another machine's terminal is not a terminal of this
        // one: listing it would have a reloaded page rebuild its tab without
        // the link, and would offer it to anyone this machine shares with.
        let proxies = self.proxy_ids();
        let mut summaries = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter(|s| !proxies.contains(&s.id))
            .map(|s| {
                let (cols, rows) = *s.size.lock().unwrap();
                let execution_context = s.execution_context.clone();
                PtySummary {
                    id: s.id,
                    session_generation: s.session_generation,
                    pid: s.pid,
                    cwd: s.cwd.clone(),
                    name: s.name.lock().unwrap().clone(),
                    title: s.title.lock().unwrap().clone(),
                    cols,
                    rows,
                    kind: s.kind,
                    project_id: execution_context
                        .as_ref()
                        .map(|context| context.project_id.clone()),
                    execution_context,
                    run: s.run,
                    command: s.command.clone(),
                    run_command_id: s.run_command_id.clone(),
                    replay_start: s.dropped_output_bytes.load(Ordering::Relaxed),
                    replay_end: s.output_bytes.load(Ordering::Relaxed),
                }
            })
            .collect::<Vec<_>>();
        summaries.sort_by_key(|s| s.id);
        summaries
    }

    /// Copied out so the sessions lock is never taken while this one is held.
    fn proxy_ids(&self) -> std::collections::HashSet<u32> {
        self.proxies.lock().unwrap().keys().copied().collect()
    }

    /// Whether `id` is a window onto a terminal on another machine.
    pub fn is_proxy(&self, id: u32) -> bool {
        self.proxies.lock().unwrap().contains_key(&id)
    }

    /// Test only: treat the live session `id` as a window onto another machine,
    /// without a real link.
    #[cfg(test)]
    pub(crate) fn mark_proxy_for_test(&self, id: u32) {
        struct NoLink;
        impl ProxyLink for NoLink {
            fn close(&self) {}
            fn reconnect(&self) {}
        }
        self.proxies.lock().unwrap().insert(id, Arc::new(NoLink));
    }

    /// The link behind a proxy session.
    pub fn proxy(&self, id: u32) -> Option<Arc<dyn ProxyLink>> {
        self.proxies.lock().unwrap().get(&id).cloned()
    }

    /// Let go of every link to another machine (a replaced page has lost the
    /// tabs that showed them). The processes over there keep running.
    pub fn close_proxies(&self) {
        let links: Vec<Arc<dyn ProxyLink>> =
            self.proxies.lock().unwrap().values().cloned().collect();
        for link in links {
            link.close();
        }
    }

    pub(crate) fn allocate_proxy_identity(&self) -> Result<(u32, u64), String> {
        self.allocate_session_identity()
    }

    /// Register a session whose terminal lives on another machine. It starts
    /// exactly like a spawned one (reader, writer and flusher threads, replay
    /// ring) but has no local process: `pid` is None, so no signal is ever sent
    /// from here and the process monitor skips it. It is never announced as
    /// `pty:spawned`; the caller opens the tab itself.
    pub(crate) fn start_proxy_session<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        id: u32,
        session_generation: u64,
        parts: ProxyParts,
    ) -> Result<SpawnResult, String> {
        let ProxyParts {
            child,
            master,
            reader,
            writer,
            link,
            cols,
            rows,
            cwd,
            title,
        } = parts;
        // Before the session can exist, so its end always finds the entry.
        self.proxies.lock().unwrap().insert(id, link);
        let started = self.start_session(
            app,
            SessionParts {
                id,
                session_generation,
                pid: None,
                kind: SessionKind::Remote,
                execution_context: None,
                recovered_run: false,
                recovered_command: None,
                run_command_id: None,
                shell: title,
                cwd,
                child,
                master_box: master,
                reader,
                writer,
                desktop: None,
                high_water: None,
                cols,
                rows,
                history: Vec::new(),
                history_start: 0,
                history_mode_preamble: None,
                survives_quit: false,
            },
        );
        if started.is_err() {
            self.proxies.lock().unwrap().remove(&id);
        }
        started
    }

    /// Make this JavaScript page authoritative and cut every stream still
    /// pointing at its predecessor. The PTYs themselves remain alive and keep
    /// draining into their bounded rings until this page reattaches.
    pub fn register_renderer(&self) -> RendererRegistration {
        let _delivery = self.desktop_delivery_gate.write().unwrap();
        let _gate = self.renderer_gate.lock().unwrap();
        let generation = self.renderer_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let sessions = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for session in sessions {
            session.detach_desktop();
        }
        RendererRegistration {
            generation,
            sessions: self.summaries(),
        }
    }

    pub fn current_renderer_generation(&self) -> u64 {
        self.renderer_generation.load(Ordering::SeqCst)
    }

    /// Invalidate every desktop stream before native code destroys the main
    /// WebView, excluding Channel evaluation for the whole reload call. A send
    /// that was waiting for the read side rechecks its attachment afterwards
    /// and drops the stale frame instead of evaluating it into the new page.
    pub fn reload_renderer<T>(&self, reload: impl FnOnce() -> T) -> Result<T, &'static str> {
        // Never make WebKit's UI thread wait for a worker that may itself be
        // waiting for that thread to execute an eval. The caller can queue the
        // reload again after the in-flight frame completes.
        let _delivery = self
            .desktop_delivery_gate
            .try_write()
            .map_err(|_| "desktop channel delivery is still in flight")?;
        let _renderer = self.renderer_gate.lock().unwrap();
        self.renderer_generation.fetch_add(1, Ordering::SeqCst);
        let sessions = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for session in sessions {
            session.detach_desktop();
        }
        Ok(reload())
    }

    fn require_renderer(&self, generation: u64) -> Result<(), String> {
        let current = self.renderer_generation.load(Ordering::SeqCst);
        if generation == 0 || generation != current {
            return Err(format!(
                "renderer generation {generation} is stale (current {current})"
            ));
        }
        Ok(())
    }

    fn attach_desktop(
        &self,
        id: u32,
        renderer_generation: u64,
        after: Option<u64>,
    ) -> Result<DesktopAttachResult, String> {
        let _gate = self.renderer_gate.lock().unwrap();
        self.require_renderer(renderer_generation)?;
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        Ok(session.prepare_desktop(renderer_generation, after))
    }

    fn read_desktop(
        &self,
        id: u32,
        renderer_generation: u64,
        generation: u64,
    ) -> Result<Option<DesktopRead>, String> {
        let _gate = self.renderer_gate.lock().unwrap();
        self.require_renderer(renderer_generation)?;
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        session.read_desktop(renderer_generation, generation)
    }

    /// Queue bytes for a session's PTY stdin. Shared by the `pty_write` command
    /// and the remote portal so both drive agent input through one path.
    ///
    /// Returns once the bytes are queued, not once the child has taken them.
    /// That distinction is the whole point: `pty_write` is a synchronous Tauri
    /// command, so it runs on the main/IPC thread, and writing to the master
    /// there froze the entire app whenever a child stopped draining its stdin —
    /// the kernel tty buffer fills after ~1KB and `write(2)` sleeps until the
    /// child reads or dies. The blocking write now happens on the session's own
    /// writer thread; a child that never reads costs us a full queue and an
    /// error, not the UI.
    pub fn write(&self, id: u32, data: &str) -> Result<(), String> {
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        session.enqueue_input(data.as_bytes())
    }

    /// Queue raw input bytes (not necessarily UTF-8) for the session's writer
    /// thread. Same bounded queue as `write`.
    pub fn write_bytes(&self, id: u32, data: &[u8]) -> Result<(), String> {
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        session.enqueue_input(data)
    }

    /// Resize a session's pty and tell its viewers. Sizes are clamped to at
    /// least 1x1, as in `pty_resize`, which delegates here.
    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(u16, u16), String> {
        let (cols, rows) = (cols.max(1), rows.max(1));
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        session
            .master
            .lock()
            .unwrap()
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        // Mirror the new grid to any remote viewers so they re-size to match.
        session.record_resize(cols, rows);
        Ok((cols, rows))
    }

    /// Tear a session down (SIGTERM, grace, SIGKILL) on a detached thread, as
    /// `pty_kill` does. Shared with the remote portal's kill/restart controls.
    pub fn kill(&self, id: u32) -> Result<(), String> {
        // A terminal a native window holds is not this app's to stop from a
        // stale close (a tab that was showing it, torn down, says kill): the
        // window owns it until it is taken back or forgotten.
        if self.handed.lock().unwrap().contains_key(&id) {
            return Err(format!(
                "terminal {id} is open in a native window; take it back first"
            ));
        }
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        // Mark intent before yielding to the teardown thread. A fast child can
        // exit in this gap; the pty:exit consumer must still know it was asked.
        session.shutdown.store(true, Ordering::SeqCst);
        thread::spawn(move || session.terminate());
        Ok(())
    }

    /// Stop only what is running in the terminal, leaving its shell and tab
    /// alive, and return once the shell has the terminal back. That handover is
    /// the proof: the kernel gives the foreground back only after the job left,
    /// so a conversation file read after this has no writer. Cached stats and
    /// the session map cannot say the same.
    pub fn stop_foreground(&self, id: u32) -> Result<(), String> {
        let session = self.get(id).ok_or("The agent's terminal has closed")?;
        let root = session.pid.ok_or("The agent's terminal has no shell")?;
        // Not knowing is not the same as nothing running: without the terminal's
        // answer there is no proof, so the conversation stays untouched.
        let job = session
            .foreground_pid()
            .ok_or("Canopy cannot tell what is running in this terminal")?;
        if job == root {
            return Ok(());
        }
        let back = |grace: Duration| {
            let deadline = std::time::Instant::now() + grace;
            loop {
                if session.foreground_pid() == Some(root) && !group_alive(job) {
                    return true;
                }
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(Duration::from_millis(25));
            }
        };
        signal_group(job, Signal::Stop);
        if back(GRACE) {
            return Ok(());
        }
        signal_group(job, Signal::Force);
        if back(FORCE_WAIT) {
            return Ok(());
        }
        Err("The agent did not stop, so its conversation was left alone".into())
    }

    /// Whether something other than the shell owns the terminal right now.
    pub fn foreground_running(&self, id: u32) -> bool {
        self.get(id).is_some_and(|session| {
            session.pid.is_some()
                && session
                    .foreground_pid()
                    .is_some_and(|job| Some(job) != session.pid)
        })
    }

    /// Attach a remote consumer (Canopy Remote): returns the current scrollback
    /// snapshot plus a live receiver of subsequent output chunks, or None if the
    /// session is gone. The subscribe and the snapshot are taken under the same
    /// scrollback lock that `record_remote` holds across its append+broadcast,
    /// so the snapshot and the receiver stream join with no gap and no overlap.
    /// The receiver is bounded and lossy — on `Lagged` the caller re-`attach`es
    /// for a fresh snapshot rather than expecting every byte.
    pub fn attach(&self, id: u32) -> Option<(u16, u16, Vec<u8>, broadcast::Receiver<PtyEvent>)> {
        // Never a second hop: whoever attaches here (the portal, a peer on the
        // tailnet) gets this machine's own terminals, not another machine's.
        if self.is_proxy(id) {
            return None;
        }
        let session = self.get(id)?;
        let ring = session.scrollback.lock().unwrap();
        let rx = session.subscribers.subscribe();
        let preamble = session
            .evicted_modes
            .lock()
            .unwrap()
            .preamble_if_nonempty();
        let preamble_bytes = preamble.as_deref().map(str::as_bytes).unwrap_or_default();
        let mut snapshot = Vec::with_capacity(preamble_bytes.len() + ring.len());
        snapshot.extend_from_slice(preamble_bytes);
        snapshot.extend(ring.iter().copied());
        drop(ring);
        let (cols, rows) = *session.size.lock().unwrap();
        Some((cols, rows, snapshot, rx))
    }

    /// The last `max` bytes of a session's scrollback ring, for the context
    /// bridge's server-output tool. None if the session is gone.
    pub fn scrollback_tail(&self, id: u32, max: usize) -> Option<Vec<u8>> {
        if let Some(session) = self.get(id) {
            let ring = session.scrollback.lock().unwrap();
            let skip = ring.len().saturating_sub(max);
            return Some(ring.iter().skip(skip).copied().collect());
        }
        // Gone from the live map, but it may have only just exited — and a
        // caller reading output *because* it exited is the expected order, not
        // an error.
        let reaped = self.reaped.lock().unwrap();
        let bytes = &reaped.iter().find(|(sid, _, _)| *sid == id)?.1;
        let skip = bytes.len().saturating_sub(max);
        Some(bytes[skip..].to_vec())
    }

    /// Stop every session; called on app exit so no child processes outlive us.
    ///
    /// Signals them all first and *then* waits once, rather than terminating them
    /// one at a time: the grace period is for agents to flush their transcripts,
    /// and serialising it would cost GRACE per terminal on every quit.
    pub fn kill_all(&self) -> KillAllReport {
        // Hosted terminals a later launch can adopt are left running in the
        // host: quitting only drops this app's connection to them.
        self.stop_sessions(false)
    }

    /// "Quit and Stop All": make this quit stop hosted terminals as well.
    pub fn stop_all_on_quit(&self) {
        self.stop_hosted_on_quit.store(true, Ordering::SeqCst);
    }

    /// What app exit runs: `kill_all`, or `kill_all_including_hosted` when the
    /// user chose "Quit and Stop All".
    pub fn kill_all_on_exit(&self) -> KillAllReport {
        if self.stop_hosted_on_quit.load(Ordering::SeqCst) {
            self.kill_all_including_hosted()
        } else {
            self.kill_all()
        }
    }

    /// Stop every session, hosted ones included, then, best effort, ask the
    /// host once more to stop anything left (`stop_left_running`). The host
    /// then idles out on its own.
    pub fn kill_all_including_hosted(&self) -> KillAllReport {
        let report = self.stop_sessions(true);
        let _ = self.stop_left_running(Duration::from_secs(1));
        report
    }

    /// Ask the host to stop the Canopy sessions this app does not hold: any no
    /// live app is attached to, and this launch's own that are not in the map.
    /// The map's terminals are left to app exit. No host means nothing to stop;
    /// any other failure is logged and returned.
    pub fn stop_left_running(&self, wait: Duration) -> Result<usize, String> {
        #[cfg(unix)]
        if crate::pty_hosted::enabled() {
            let held: Vec<u32> = self.sessions.lock().unwrap().keys().copied().collect();
            return crate::pty_hosted::stop_left_running(instance_token(), &held, wait)
                .inspect_err(|error| eprintln!("canopy: Quit and Stop All: {error}"));
        }
        let _ = wait;
        Ok(0)
    }

    /// The sessions `stop_left_running` would stop. See `pty_stop_all_preview`.
    pub fn stop_all_preview(
        &self,
        wait: Duration,
    ) -> Result<Vec<crate::pty_hosted::StopTarget>, String> {
        #[cfg(unix)]
        if crate::pty_hosted::enabled() {
            let held: Vec<u32> = self.sessions.lock().unwrap().keys().copied().collect();
            return crate::pty_hosted::stop_preview(instance_token(), &held, wait);
        }
        let _ = wait;
        Ok(Vec::new())
    }

    fn stop_sessions(&self, include_hosted: bool) -> KillAllReport {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter(|s| include_hosted || !s.survives_quit)
            .cloned()
            .collect();
        for s in &sessions {
            s.request_stop();
        }
        let deadline = std::time::Instant::now() + GRACE;
        while std::time::Instant::now() < deadline {
            if sessions.iter().all(|s| !s.alive()) {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let mut force_signals = 0_u64;
        for session in &sessions {
            if session.alive() {
                force_signals += 1;
                session.force();
            }
        }
        KillAllReport {
            requested: sessions.len() as u64,
            force_signals,
        }
    }
}

#[derive(Serialize, Clone)]
pub struct DesktopAttachResult {
    pub cols: u16,
    pub rows: u16,
    pub generation: u64,
    pub replay_start: u64,
    pub replay_end: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct DesktopRead {
    pub start: u64,
    /// Explicit stream end offset when `bytes` carries a mode-restoration
    /// preamble before the ring slice (so `start + bytes.len()` would overshoot
    /// the real PTY output offset).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<u64>,
    pub gap: bool,
    pub bytes: Vec<u8>,
}

#[derive(Serialize, Clone)]
pub struct RendererRegistration {
    pub generation: u64,
    pub sessions: Vec<PtySummary>,
}

impl Session {
    fn detach_desktop(&self) {
        *self.desktop.lock().unwrap() = None;
    }

    fn desktop_outstanding(&self) -> usize {
        self.desktop
            .lock()
            .unwrap()
            .as_ref()
            .map(|attachment| attachment.outstanding)
            .unwrap_or(0)
    }

    /// Replace the desktop output stream and replay the bounded native ring.
    /// Lock ordering is scrollback -> desktop, matching the flusher's record +
    /// send order. That makes snapshot then live output gap-free without an
    /// unbounded handoff buffer.
    fn prepare_desktop(&self, renderer_generation: u64, after: Option<u64>) -> DesktopAttachResult {
        let ring = self.scrollback.lock().unwrap();
        let generation = self.next_attachment.fetch_add(1, Ordering::SeqCst) + 1;
        let ring_start = self.dropped_output_bytes.load(Ordering::Relaxed);
        let ring_end = ring_start.saturating_add(ring.len() as u64);
        let (replay_start, gap) = match after {
            None => (ring_start, ring_start > 0),
            Some(cursor) if cursor >= ring_start && cursor <= ring_end => (cursor, false),
            Some(_) => (ring_start, true),
        };
        let skip = replay_start.saturating_sub(ring_start) as usize;
        let preamble = if gap {
            self.evicted_modes.lock().unwrap().preamble_if_nonempty()
        } else {
            None
        };
        let preamble_bytes = preamble.as_deref().map(str::as_bytes).unwrap_or_default();
        let mut snapshot =
            Vec::with_capacity(preamble_bytes.len() + ring.len().saturating_sub(skip));
        snapshot.extend_from_slice(preamble_bytes);
        snapshot.extend(ring.iter().skip(skip).copied());
        let snapshot_len = snapshot.len();
        let replay_end = (!preamble_bytes.is_empty()).then_some(ring_end);
        let mut desktop = self.desktop.lock().unwrap();
        *desktop = Some(DesktopAttachment {
            renderer_generation,
            generation,
            channel: None,
            replay: Some(DesktopRead {
                start: replay_start,
                end: replay_end,
                gap,
                bytes: snapshot,
            }),
            queued: VecDeque::new(),
            outstanding: snapshot_len,
            pending_acks: PendingAckLedger::default(),
        });
        drop(desktop);
        drop(ring);
        let (cols, rows) = *self.size.lock().unwrap();
        DesktopAttachResult {
            cols,
            rows,
            generation,
            replay_start,
            replay_end: ring_end,
        }
    }

    fn read_desktop(
        &self,
        renderer_generation: u64,
        generation: u64,
    ) -> Result<Option<DesktopRead>, String> {
        let mut desktop = self.desktop.lock().unwrap();
        let attachment = desktop
            .as_mut()
            .filter(|attachment| {
                attachment.renderer_generation == renderer_generation
                    && attachment.generation == generation
                    && attachment.channel.is_none()
            })
            .ok_or_else(|| "terminal attachment is stale or not pull-based".to_string())?;
        let chunk = attachment.replay.take().or_else(|| {
            attachment
                .queued
                .pop_front()
                .map(|(start, bytes)| DesktopRead {
                    start,
                    end: None,
                    gap: false,
                    bytes,
                })
        });
        if let Some(chunk) = &chunk {
            self.record_desktop_delivery(attachment, chunk.bytes.len());
        }
        Ok(chunk)
    }

    fn send_desktop(&self, start: u64, data: Vec<u8>) {
        let generation = {
            let mut desktop = self.desktop.lock().unwrap();
            let Some(attachment) = desktop.as_mut() else {
                return;
            };
            attachment.outstanding = attachment.outstanding.saturating_add(data.len());
            if attachment.channel.is_none() {
                attachment.queued.push_back((start, data));
                return;
            }
            attachment.generation
        };
        let _delivery = self.desktop_delivery_gate.read().unwrap();
        let channel = {
            let mut desktop = self.desktop.lock().unwrap();
            let Some(attachment) = desktop
                .as_mut()
                .filter(|attachment| attachment.generation == generation)
            else {
                return;
            };
            let Some(channel) = attachment.channel.clone() else {
                return;
            };
            self.record_desktop_delivery(attachment, data.len());
            channel
        };
        if channel
            .send(InvokeResponseBody::Raw(desktop_chunk(start, false, &data)))
            .is_ok()
        {
            return;
        }
        // A failed channel means only that renderer attachment is gone. Never
        // terminate the PTY: a new page can reattach to the same child.
        let mut desktop = self.desktop.lock().unwrap();
        if desktop
            .as_ref()
            .is_some_and(|attachment| attachment.generation == generation)
        {
            *desktop = None;
        }
    }

    fn acknowledge(&self, renderer_generation: u64, generation: u64, bytes: usize) {
        let mut desktop = self.desktop.lock().unwrap();
        let Some(attachment) = desktop.as_mut() else {
            return;
        };
        if attachment.renderer_generation != renderer_generation
            || attachment.generation != generation
        {
            return;
        }
        let acknowledged = bytes.min(attachment.outstanding);
        attachment.outstanding -= acknowledged;
        self.desktop_acked_bytes
            .fetch_add(acknowledged as u64, Ordering::Relaxed);
        if acknowledged > 0 {
            let latency = attachment
                .pending_acks
                .acknowledge(acknowledged, now_ms())
                .unwrap_or(0);
            self.desktop_ack_latency_last_ms
                .store(latency, Ordering::Relaxed);
            self.desktop_ack_latency_max_ms
                .fetch_max(latency, Ordering::Relaxed);
            self.desktop_ack_latency_total_ms
                .fetch_add(latency, Ordering::Relaxed);
            self.desktop_ack_latency_samples
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    fn detach_matching(&self, renderer_generation: u64, generation: u64) {
        let mut desktop = self.desktop.lock().unwrap();
        if desktop.as_ref().is_some_and(|attachment| {
            attachment.renderer_generation == renderer_generation
                && attachment.generation == generation
        }) {
            *desktop = None;
        }
    }

    fn record_desktop_delivery(&self, attachment: &mut DesktopAttachment, bytes: usize) {
        self.desktop_delivery_chunks.fetch_add(1, Ordering::Relaxed);
        self.desktop_delivery_bytes
            .fetch_add(bytes as u64, Ordering::Relaxed);
        self.desktop_delivery_chunk_bytes_max
            .fetch_max(bytes as u64, Ordering::Relaxed);
        attachment.pending_acks.record(bytes, now_ms());
    }

    /// The process the kernel currently has in this pty's foreground.
    ///
    /// This is the authoritative answer to "what is this terminal running",
    /// which no amount of scanning the process tree can reconstruct: children
    /// an agent spawns (MCP servers, git, ripgrep) share their parent's process
    /// group, so the leader stays the thing the user actually launched. The
    /// monitor uses it to pick one candidate to identify instead of hunting for
    /// an agent-looking name anywhere under the shell.
    ///
    /// Equal to the session's own pid when the shell is idle at its prompt.
    #[cfg(unix)]
    pub fn foreground_pid(&self) -> Option<u32> {
        let master = self.master.lock().ok()?;
        master
            .process_group_leader()
            .and_then(|pid| u32::try_from(pid).ok())
    }

    #[cfg(not(unix))]
    pub fn foreground_pid(&self) -> Option<u32> {
        None
    }

    /// Whether the foreground app has taken the tty out of canonical mode —
    /// i.e. something full-screen and interactive owns the terminal, rather
    /// than a command printing lines and exiting.
    ///
    /// Read straight off the pty because we own it. It is the one signal that
    /// separates an unrecognised *agent* from an unrecognised *script* without
    /// asking the user or sniffing anything private about the process.
    #[cfg(unix)]
    pub fn raw_mode(&self) -> bool {
        let Ok(master) = self.master.lock() else {
            return false;
        };
        // A hosted session has no local fd; the host answers instead.
        // The downcast methods exist only on plain `dyn MasterPty`, not on the
        // `dyn MasterPty + Send` the session stores, so drop the auto trait first.
        let plain: &dyn MasterPty = &**master;
        if let Some(hosted) = plain.downcast_ref::<canopy_pty_host::client::HostMaster>() {
            return hosted.raw_mode();
        }
        let Some(fd) = master.as_raw_fd() else {
            return false;
        };
        // SAFETY: fd is owned by the master pty, which is alive for the
        // duration of the borrow; tcgetattr only writes the termios out-param.
        unsafe {
            let mut termios: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut termios) != 0 {
                return false;
            }
            termios.c_lflag & libc::ICANON == 0
        }
    }

    #[cfg(not(unix))]
    pub fn raw_mode(&self) -> bool {
        false
    }

    /// Hand bytes to the writer thread. Never blocks on the child: if the queue
    /// is already at its bound the child has stopped reading, and the honest
    /// answer is an error the caller can show rather than input that silently
    /// piles up in memory behind a terminal that will never take it.
    fn enqueue_input(&self, bytes: &[u8]) -> Result<(), String> {
        let mut queue = self.input.lock().unwrap();
        if queue.len() + bytes.len() > INPUT_HIGH_WATER {
            return Err(format!("terminal {} is not accepting input", self.id));
        }
        queue.extend_from_slice(bytes);
        self.last_input_ms.store(now_ms(), Ordering::Relaxed);
        self.input_ready.notify_one();
        Ok(())
    }

    /// Milliseconds since this terminal last painted, and since the human last
    /// typed into it. `None` before either has ever happened — an unanswered
    /// question, not a very long silence.
    pub fn quiet_ms(&self, now: u64) -> Option<u64> {
        let last = self.last_output_ms.load(Ordering::Relaxed);
        (last > 0).then(|| now.saturating_sub(last))
    }

    pub fn since_input_ms(&self, now: u64) -> Option<u64> {
        let last = self.last_input_ms.load(Ordering::Relaxed);
        (last > 0).then(|| now.saturating_sub(last))
    }

    pub fn output_bytes(&self) -> u64 {
        self.output_bytes.load(Ordering::Relaxed)
    }

    /// Bounded-state delivery diagnostics. Lock order matches attach so the
    /// process monitor can sample this without introducing a lifecycle race.
    pub fn desktop_delivery_metrics(&self) -> DesktopDeliveryMetrics {
        let replay_bytes = self.scrollback.lock().unwrap().len() as u64;
        let (attached, outstanding_bytes) = self
            .desktop
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| (true, a.outstanding as u64))
            .unwrap_or((false, 0));
        DesktopDeliveryMetrics {
            attached,
            outstanding_bytes,
            replay_bytes,
            dropped_output_bytes: self.dropped_output_bytes.load(Ordering::Relaxed),
            delivery_chunks: self.desktop_delivery_chunks.load(Ordering::Relaxed),
            delivery_bytes: self.desktop_delivery_bytes.load(Ordering::Relaxed),
            acked_bytes: self.desktop_acked_bytes.load(Ordering::Relaxed),
            delivery_chunk_bytes_max: self
                .desktop_delivery_chunk_bytes_max
                .load(Ordering::Relaxed),
            ack_latency_last_ms: self.desktop_ack_latency_last_ms.load(Ordering::Relaxed),
            ack_latency_max_ms: self.desktop_ack_latency_max_ms.load(Ordering::Relaxed),
            ack_latency_total_ms: self.desktop_ack_latency_total_ms.load(Ordering::Relaxed),
            ack_latency_samples: self.desktop_ack_latency_samples.load(Ordering::Relaxed),
        }
    }

    /// Append a freshly-flushed chunk to the bounded scrollback and fan it out
    /// to remote subscribers. Callers hold `scrollback` across this helper.
    ///
    /// Also where the output clock is stamped. This runs on every flush for
    /// every pty, headless ones included, and the bytes are already in hand —
    /// so "when did this terminal last say anything" costs two relaxed stores.
    fn record_output_locked(&self, ring: &mut VecDeque<u8>, data: &[u8]) -> u64 {
        let now = now_ms();
        if now >= self.stamp_quiet_until_ms.load(Ordering::Relaxed) {
            self.last_output_ms.store(now, Ordering::Relaxed);
        }
        let start = self.output_bytes.load(Ordering::Relaxed);
        ring.extend(data.iter().copied());
        let overflow = ring.len().saturating_sub(SCROLLBACK_CAP);
        if overflow > 0 {
            self.evicted_modes
                .lock()
                .unwrap()
                .feed_deque_prefix(ring, overflow);
            ring.drain(0..overflow);
            self.dropped_output_bytes
                .fetch_add(overflow as u64, Ordering::Relaxed);
        }
        self.output_bytes
            .store(start.saturating_add(data.len() as u64), Ordering::Relaxed);
        // Err just means nobody is attached right now; ignore it.
        let _ = self.subscribers.send(PtyEvent::Data(Arc::from(data)));
        start
    }

    /// Record output for headless/test producers that do not have a desktop
    /// delivery to join atomically.
    #[cfg(test)]
    fn record_remote(&self, data: &[u8]) -> u64 {
        let mut ring = self.scrollback.lock().unwrap();
        self.record_output_locked(&mut ring, data)
    }

    /// Join ring append and desktop delivery under the same lock order used by
    /// attach (`scrollback -> desktop`). Without this, attach could snapshot a
    /// just-recorded chunk and then receive that same chunk again as live data.
    fn record_and_send_desktop(&self, data: Vec<u8>) {
        let mut ring = self.scrollback.lock().unwrap();
        let start = self.record_output_locked(&mut ring, &data);
        self.send_desktop(start, data);
    }

    /// Make a full-screen program repaint without changing its final size. A
    /// resize to the size a terminal already has sends no SIGWINCH, so shrink by
    /// one row and restore. Used after adoption, where the replayed history may
    /// start mid-screen and a TUI needs to redraw over it.
    fn nudge_redraw(&self) {
        let (_, rows) = *self.size.lock().unwrap();
        if rows < 2 {
            return;
        }
        // The repaint is not "the agent just spoke": keep it out of the output
        // clock for a moment longer than the nudge takes.
        self.stamp_quiet_until_ms
            .store(now_ms() + NUDGE_QUIET_MS, Ordering::Relaxed);
        // One lock across both sizes, so a real resize cannot land in between and
        // be overwritten; the restore reads the size as it is after the pause.
        let master = self.master.lock().unwrap();
        let shrink = |cols: u16, rows: u16| {
            let _ = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        };
        let (cols, rows) = *self.size.lock().unwrap();
        shrink(cols, rows - 1);
        thread::sleep(Duration::from_millis(80));
        let (cols, rows) = *self.size.lock().unwrap();
        shrink(cols, rows);
    }

    /// Record a new grid size and tell remote subscribers, so a remote terminal
    /// re-sizes to the PTY's actual columns/rows instead of guessing.
    fn record_resize(&self, cols: u16, rows: u16) {
        *self.size.lock().unwrap() = (cols, rows);
        let _ = self.subscribers.send(PtyEvent::Resize(cols, rows));
    }

    /// Ask the process group to exit, and force it only if it refuses.
    ///
    /// This used to send SIGKILL outright. SIGKILL is uncatchable, so agent CLIs
    /// never got to shut down: Claude Code writes its conversation transcript and
    /// runs its Stop hook on the way out, and killing it dead meant a session with
    /// real work in it left *no transcript at all* — `claude --resume` on it
    /// answers "No conversation found". Closing a tab silently destroyed the
    /// conversation inside it.
    fn terminate(&self) {
        self.request_stop();
        self.await_exit(GRACE);
        self.force();
    }

    /// SIGTERM the whole process group and any detached descendant processes.
    /// Sends SIGCONT first so a runaway-paused tree actually handles termination.
    fn request_stop(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        #[cfg(unix)]
        {
            for pgid in self.process_groups() {
                unsafe {
                    libc::killpg(pgid as libc::pid_t, libc::SIGCONT);
                    libc::killpg(pgid as libc::pid_t, libc::SIGTERM);
                }
            }
            if let Some(root) = self.pid {
                for pid in descendant_pids(root) {
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGCONT);
                        libc::kill(pid as libc::pid_t, libc::SIGTERM);
                    }
                }
            }
        }
    }

    /// Interactive shells put their foreground job in a different process
    /// group from the shell. Signal both groups: targeting only the launch
    /// shell can leave the agent that actually owns the terminal running.
    #[cfg(unix)]
    fn process_groups(&self) -> Vec<u32> {
        let mut groups = Vec::with_capacity(2);
        if let Some(root) = self.pid {
            groups.push(root);
        }
        if let Some(foreground) = self.foreground_pid() {
            if !groups.contains(&foreground) {
                groups.push(foreground);
            }
        }
        groups
    }

    /// Whether any process in the group is still alive. Signal 0 tests for
    /// existence without delivering anything.
    fn alive(&self) -> bool {
        #[cfg(unix)]
        {
            self.process_groups()
                .into_iter()
                .any(|pgid| unsafe { libc::killpg(pgid as libc::pid_t, 0) == 0 })
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    /// Poll for a clean exit for up to `grace`. Polling rather than waiting on the
    /// child keeps a wedged agent from hanging app shutdown.
    fn await_exit(&self, grace: Duration) {
        let deadline = std::time::Instant::now() + grace;
        while std::time::Instant::now() < deadline {
            if !self.alive() {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Last resort, for a process group or detached child tree that ignored SIGTERM.
    fn force(&self) {
        #[cfg(unix)]
        {
            for pgid in self.process_groups() {
                if unsafe { libc::killpg(pgid as libc::pid_t, 0) == 0 } {
                    unsafe {
                        libc::killpg(pgid as libc::pid_t, libc::SIGCONT);
                        libc::killpg(pgid as libc::pid_t, libc::SIGKILL);
                    }
                }
            }
            if let Some(root) = self.pid {
                for pid in descendant_pids(root) {
                    if unsafe { libc::kill(pid as libc::pid_t, 0) == 0 } {
                        unsafe {
                            libc::kill(pid as libc::pid_t, libc::SIGCONT);
                            libc::kill(pid as libc::pid_t, libc::SIGKILL);
                        }
                    }
                }
            }
        }
        let _ = self.killer.lock().unwrap().kill();
    }
}

/// Walk the live process table to find all descendant PIDs of `root_pid`,
/// catching detached children (`setsid()`, background dev servers, Chromium)
/// that escaped the shell's process group.
#[cfg(unix)]
fn descendant_pids(root_pid: u32) -> Vec<u32> {
    use sysinfo::{ProcessesToUpdate, System};
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, proc_) in sys.processes() {
        if let Some(parent) = proc_.parent() {
            children
                .entry(parent.as_u32())
                .or_default()
                .push(pid.as_u32());
        }
    }
    let mut out = Vec::new();
    let mut stack = vec![root_pid];
    let mut seen = std::collections::HashSet::from([root_pid]);
    while let Some(pid) = stack.pop() {
        if let Some(kids) = children.get(&pid) {
            for &kid in kids {
                if seen.insert(kid) {
                    out.push(kid);
                    stack.push(kid);
                }
            }
        }
    }
    out
}

/// Safe default runtime memory and parallelism limits injected on PTY spawn
/// unless the user or caller already configured them. Keeps a single Node, Go,
/// or Rust build spawned by an agent from instantaneously starving the host.
pub(crate) fn default_spawn_memory_env(
    allowance_bytes: u64,
    existing_node_options: Option<&str>,
    has_gomemlimit: bool,
    has_cargo_jobs: bool,
    has_rayon_threads: bool,
    cpu_count: usize,
) -> Vec<(&'static str, String)> {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    let allowance_mib = allowance_bytes / MIB;
    let mut out = Vec::new();

    let node_mb = (allowance_mib / 2).clamp(2048, 8192);
    let node_has_cap =
        existing_node_options.is_some_and(|raw| raw.contains("--max-old-space-size"));
    if !node_has_cap {
        let value = match existing_node_options.map(str::trim) {
            Some(prev) if !prev.is_empty() => format!("{prev} --max-old-space-size={node_mb}"),
            _ => format!("--max-old-space-size={node_mb}"),
        };
        out.push(("NODE_OPTIONS", value));
    }

    if !has_gomemlimit {
        let go_mb = (allowance_mib.saturating_mul(65) / 100).clamp(2048, 12288);
        out.push(("GOMEMLIMIT", format!("{go_mb}MiB")));
    }

    let allowance_gib = (allowance_bytes / GIB).max(2) as usize;
    let jobs = cpu_count.max(1).min(allowance_gib.clamp(2, 8));
    if !has_cargo_jobs {
        out.push(("CARGO_BUILD_JOBS", jobs.to_string()));
    }
    if !has_rayon_threads {
        out.push(("RAYON_NUM_THREADS", jobs.to_string()));
    }

    out
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyManager>,
    tasks: State<'_, crate::tasks::TaskStore>,
    execution: State<'_, crate::execution::ExecutionRegistry>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    shell: Option<String>,
    high_water: Option<usize>,
    run_command: Option<String>,
    // A run started inside a workspace carries that workspace's port lease, so
    // several checkouts of the same repo can serve at once instead of fighting
    // over one hard-coded port.
    env: Option<Vec<(String, String)>>,
    run_id: Option<String>,
    attempt_id: Option<String>,
    project_id: Option<String>,
    component_id: Option<String>,
    run_command_id: Option<String>,
    workspace_path: Option<String>,
    renderer_generation: u64,
    on_data: Channel<InvokeResponseBody>,
) -> Result<SpawnResult, String> {
    state.require_renderer(renderer_generation)?;
    let binding = tasks.spawn_binding(run_id.as_deref(), attempt_id.as_deref())?;
    let context = execution.bind(
        project_id.as_deref(),
        component_id.as_deref(),
        workspace_path.as_deref().or(cwd.as_deref()),
        binding.as_ref(),
    )?;
    let result = state.spawn_bound(
        app,
        cols,
        rows,
        cwd,
        shell,
        high_water,
        run_command.map(RunSpec::Shell),
        SessionKind::Desktop,
        Some(DesktopSink {
            renderer_generation,
            channel: on_data,
        }),
        env,
        binding.clone(),
        context,
        run_command_id,
    );
    finish_task_spawn(&state, &tasks, binding.as_ref(), result)
}

/// Spawn a PTY that no tab owns, for a micro-task: the agent runs its one job in
/// the background and reports through `canopy_job_done`, so the Tasks panel is
/// the only surface it needs. Deliberately *not* `spawn_headless`, which
/// announces itself with `pty:spawned` — the desktop answers that by opening a
/// tab, which is the thing a micro-task is trying not to be.
///
/// `command` runs as the shell's argument (login + interactive, so the user's
/// PATH is there) and the shell exits with it, so the agent quitting settles the
/// run on its own. `env` is stamped onto the child rather than written as a
/// `VAR=1 cmd` prefix, which only a Bourne shell would understand.
#[tauri::command]
pub fn pty_spawn_detached(
    app: AppHandle,
    state: State<'_, PtyManager>,
    tasks: State<'_, crate::tasks::TaskStore>,
    execution: State<'_, crate::execution::ExecutionRegistry>,
    cwd: Option<String>,
    command: String,
    env: Option<Vec<(String, String)>>,
    run_id: Option<String>,
    attempt_id: Option<String>,
    project_id: Option<String>,
    component_id: Option<String>,
    workspace_path: Option<String>,
) -> Result<SpawnResult, String> {
    let binding = tasks.spawn_binding(run_id.as_deref(), attempt_id.as_deref())?;
    let context = execution.bind(
        project_id.as_deref(),
        component_id.as_deref(),
        workspace_path.as_deref().or(cwd.as_deref()),
        binding.as_ref(),
    )?;
    let result = state.spawn_bound(
        app,
        120,
        40,
        cwd,
        None,
        None,
        Some(RunSpec::Shell(command)),
        SessionKind::Detached,
        None,
        env,
        binding.clone(),
        context,
        None,
    );
    finish_task_spawn(&state, &tasks, binding.as_ref(), result)
}

/// Spawn a detached PTY from an argv array, never touching a shell.
///
/// This is the execution end of the managed abstractions — installing a
/// package, linking a service, publishing a site. Those plans are assembled
/// from things Canopy does not control: a package name a user typed, a version
/// string, a provider id. The planners already refuse anything that looks like
/// a flag or an illegal name, but refusing bad input is only half of it; the
/// other half is that even accepted input must never be *parsed* again on the
/// way to the process.
///
/// Deliberately a separate command from `pty_spawn_detached` rather than an
/// optional `argv` field on it. One command taking either form would need a
/// rule for what happens when both arrive, and every such rule eventually
/// resolves to joining argv into text.
#[tauri::command]
pub fn pty_spawn_argv(
    app: AppHandle,
    state: State<'_, PtyManager>,
    tasks: State<'_, crate::tasks::TaskStore>,
    execution: State<'_, crate::execution::ExecutionRegistry>,
    cwd: Option<String>,
    argv: Vec<String>,
    env: Option<Vec<(String, String)>>,
    run_id: Option<String>,
    attempt_id: Option<String>,
    project_id: Option<String>,
    component_id: Option<String>,
    workspace_path: Option<String>,
) -> Result<SpawnResult, String> {
    // An empty first element is as unusable as no first element, and it would
    // otherwise reach CommandBuilder as a program named "" and surface as an
    // opaque spawn failure instead of this.
    if argv.first().map(|p| p.trim().is_empty()).unwrap_or(true) {
        return Err("argv must name a program".into());
    }
    let binding = tasks.spawn_binding(run_id.as_deref(), attempt_id.as_deref())?;
    let context = execution.bind(
        project_id.as_deref(),
        component_id.as_deref(),
        workspace_path.as_deref().or(cwd.as_deref()),
        binding.as_ref(),
    )?;
    let result = state.spawn_bound(
        app,
        120,
        40,
        cwd,
        None,
        None,
        Some(RunSpec::Argv(argv)),
        SessionKind::Detached,
        None,
        env,
        binding.clone(),
        context,
        None,
    );
    finish_task_spawn(&state, &tasks, binding.as_ref(), result)
}

/// Spawn an argv-native run whose output is owned by a visible terminal tab.
/// Kept separate from `pty_spawn`: callers cannot accidentally supply both a
/// shell command and argv, and argv is never re-parsed into text.
#[tauri::command]
pub fn pty_spawn_attached_argv(
    app: AppHandle,
    state: State<'_, PtyManager>,
    tasks: State<'_, crate::tasks::TaskStore>,
    execution: State<'_, crate::execution::ExecutionRegistry>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    high_water: Option<usize>,
    argv: Vec<String>,
    env: Option<Vec<(String, String)>>,
    run_id: Option<String>,
    attempt_id: Option<String>,
    project_id: Option<String>,
    component_id: Option<String>,
    run_command_id: Option<String>,
    workspace_path: Option<String>,
    renderer_generation: u64,
    on_data: Channel<InvokeResponseBody>,
) -> Result<SpawnResult, String> {
    if argv.first().map(|p| p.trim().is_empty()).unwrap_or(true) {
        return Err("argv must name a program".into());
    }
    state.require_renderer(renderer_generation)?;
    let binding = tasks.spawn_binding(run_id.as_deref(), attempt_id.as_deref())?;
    let context = execution.bind(
        project_id.as_deref(),
        component_id.as_deref(),
        workspace_path.as_deref().or(cwd.as_deref()),
        binding.as_ref(),
    )?;
    let result = state.spawn_bound(
        app,
        cols,
        rows,
        cwd,
        None,
        high_water,
        Some(RunSpec::Argv(argv)),
        SessionKind::Desktop,
        Some(DesktopSink {
            renderer_generation,
            channel: on_data,
        }),
        env,
        binding.clone(),
        context,
        run_command_id,
    );
    finish_task_spawn(&state, &tasks, binding.as_ref(), result)
}

fn finish_task_spawn(
    ptys: &PtyManager,
    tasks: &crate::tasks::TaskStore,
    binding: Option<&crate::tasks::AttemptBinding>,
    result: Result<SpawnResult, String>,
) -> Result<SpawnResult, String> {
    match result {
        Err(error) => {
            if let Some(binding) = binding {
                tasks.mark_launch_failed(binding).map_err(|record_error| {
                    format!("{error}; failed to record task launch failure: {record_error}")
                })?;
            }
            Err(error)
        }
        Ok(spawned) => {
            if let Some(binding) = binding {
                if let Err(error) = tasks.mark_spawned(binding) {
                    let _ = ptys.kill(spawned.id);
                    let _ = tasks.mark_launch_failed(binding);
                    return Err(format!(
                        "spawned PTY but could not start task attempt: {error}"
                    ));
                }
            }
            Ok(spawned)
        }
    }
}

/// The tail of a PTY's output, for a run nobody is watching: a micro-task's
/// transcript has to be read off the session itself, there being no xterm buffer
/// to capture from. Raw bytes as the terminal emitted them (escape sequences and
/// all) — the caller replays them through a terminal parser to get text.
#[tauri::command]
pub fn pty_output(state: State<'_, PtyManager>, id: u32, max: Option<usize>) -> Option<String> {
    state
        .scrollback_tail(id, max.unwrap_or(64 * 1024))
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// What a PTY should run.
///
/// The two forms are kept apart at the type level on purpose. `Shell` is text
/// handed to the user's shell, which is what a terminal and a run tab want:
/// `npm run dev -- --port 3000` should parse as the user wrote it. `Argv`
/// bypasses the shell entirely — program and arguments cross as separate
/// strings, so nothing inside them can be read as syntax.
///
/// A caller holding argv must never be able to reach the shell path by joining
/// with spaces. That join is the whole vulnerability: a package name of
/// `x; rm -rf ~` is inert as an argument and a catastrophe as shell text.
pub enum RunSpec {
    Shell(String),
    Argv(Vec<String>),
}

impl PtyManager {
    pub fn spawn_headless<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        cwd: Option<String>,
        command: Option<String>,
        account_override: Option<Vec<(String, String)>>,
    ) -> Result<u32, String> {
        self.spawn_headless_bound(app, cwd, command, account_override, None, None, None)
    }

    /// Spawn a headless PTY (no WebView channel) that a remote client can attach
    /// to — used by Canopy Remote to open a new terminal / agent from a phone.
    /// Runs `command` (an agent CLI) in `cwd` if given. Returns the new PTY id.
    pub fn spawn_headless_bound<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        cwd: Option<String>,
        command: Option<String>,
        account_override: Option<Vec<(String, String)>>,
        project_id: Option<String>,
        component_id: Option<String>,
        workspace_path: Option<String>,
    ) -> Result<u32, String> {
        // A remote launch uses the same account as a desktop one; this path
        // has no webview to ask, so it reads profiles::active.
        let account = account_override.or_else(|| {
            std::env::var("HOME")
                .ok()
                .zip(command.as_deref())
                .map(|(home, cmd)| crate::profiles::env_for_command(&home, cmd))
                .filter(|e| !e.is_empty())
        });
        let context = match app.try_state::<crate::execution::ExecutionRegistry>() {
            Some(execution) => execution.bind(
                project_id.as_deref(),
                component_id.as_deref(),
                workspace_path.as_deref().or(cwd.as_deref()),
                None,
            )?,
            None => None,
        };
        let res = self.spawn_bound(
            app.clone(),
            120,
            32,
            cwd,
            None,
            None,
            None,
            SessionKind::Remote,
            None,
            account,
            None,
            context.clone(),
            None,
        )?;
        if let Some(cmd) = command {
            let cmd = cmd.trim();
            if !cmd.is_empty() {
                // The PTY buffers stdin, so writing right after spawn is fine —
                // the shell reads it once it's up. Mirrors the desktop's
                // initial-command behaviour.
                let _ = self.write(res.id, &format!("{cmd}\r"));
            }
        }
        // Tell the desktop a new terminal/agent appeared so it can open a tab
        // attached to it (pty_attach). Best-effort.
        if let Some(s) = self.get(res.id) {
            let event = PtySpawned {
                id: res.id,
                session_generation: res.session_generation,
                cwd: s.cwd.clone(),
                name: s.name.lock().unwrap().clone(),
                title: s.title.lock().unwrap().clone(),
                cols: res.cols,
                rows: res.rows,
                project_id: context.as_ref().map(|context| context.project_id.clone()),
                execution_context: context,
                run: s.run,
                command: s.command.clone(),
                run_command_id: s.run_command_id.clone(),
            };
            let mut queue = self.spawns.lock().unwrap();
            let sequence = self.next_spawn_sequence.fetch_add(1, Ordering::SeqCst) + 1;
            queue.push_back((sequence, event.clone()));
            while queue.len() > EXIT_EVENTS_MAX {
                queue.pop_front();
            }
            drop(queue);
            // Desktop pages pull the queue above and register no JS listener,
            // so this evaluates nothing in a WebView. Native subscribers (the
            // Remote portal and socket-hosted IDEs) still need the event.
            let _ = app.emit("pty:spawned", event);
        }
        Ok(res.id)
    }

    /// The shared spawn core. `desktop` is the replaceable WebView streaming
    /// attachment when a desktop tab owns this PTY; headless and detached PTYs
    /// skip WebView backpressure so no absent renderer can stall their output.
    /// Generic over the runtime so it can be exercised with a mock app in tests.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        cols: u16,
        rows: u16,
        cwd: Option<String>,
        shell: Option<String>,
        high_water: Option<usize>,
        run: Option<RunSpec>,
        kind: SessionKind,
        desktop: Option<DesktopSink>,
        extra_env: Option<Vec<(String, String)>>,
        task_identity: Option<crate::tasks::AttemptBinding>,
    ) -> Result<SpawnResult, String> {
        self.spawn_bound(
            app,
            cols,
            rows,
            cwd,
            shell,
            high_water,
            run,
            kind,
            desktop,
            extra_env,
            task_identity,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_bound<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        cols: u16,
        rows: u16,
        cwd: Option<String>,
        shell: Option<String>,
        high_water: Option<usize>,
        run: Option<RunSpec>,
        kind: SessionKind,
        desktop: Option<DesktopSink>,
        extra_env: Option<Vec<(String, String)>>,
        task_identity: Option<crate::tasks::AttemptBinding>,
        execution_context: Option<crate::execution::ExecutionContext>,
        run_command_id: Option<String>,
    ) -> Result<SpawnResult, String> {
        let state = self;
        let recovered_run = kind == SessionKind::Desktop && run.is_some();
        let recovered_command = if recovered_run {
            match &run {
                Some(RunSpec::Shell(command)) => Some(command.clone()),
                _ => None,
            }
        } else {
            None
        };
        // Clamp for the same reason pty_resize does: a terminal spawned into a
        // hidden tab measures 0, and a zero-column pty is meaningless. 80x24 is the
        // conventional fallback, and the frontend corrects it the moment the tab is
        // shown and the resize round-trips.
        let cols = if cols == 0 { 80 } else { cols };
        let rows = if rows == 0 { 24 } else { rows };

        // Sample the host only to size this terminal's own starting allowance.
        // A previous host-wide admission gate refused every new terminal before
        // it had an id, so one busy project prevented an unrelated shell — and
        // Build's setup agent — from starting at all. Pressure shedding remains
        // host-wide, but allowance, measurement, grants and stop decisions begin
        // only after the new PTY has its own session identity below.
        let host = app
            .try_state::<crate::governor::TerminalGovernor>()
            .map(|_| crate::watchdog::memory_info());

        // When terminals are hosted (the setting, on by default on Mac and Linux): the child lives in the detached PTY host.
        // Decided before any local PTY exists; any failure falls back in-process.
        let hosted_client = crate::pty_hosted::client();
        let pty_system = native_pty_system();
        let open_local = || {
            pty_system
                .openpty(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| e.to_string())
        };
        let mut local_pair = if hosted_client.is_some() {
            None
        } else {
            Some(open_local()?)
        };

        // Allocated before spawn so the child can carry its own session id in env.
        let (id, session_generation) = state.allocate_session_identity()?;
        #[cfg(unix)]
        if let Some(client) = &hosted_client {
            crate::pty_hosted::note_identity(client, id, session_generation);
        }

        let shell = shell.unwrap_or_else(default_shell);
        let mut cmd = match &run {
            // No shell is involved at all: the program is the process, and each
            // argument stays one argument however it is spelled.
            Some(RunSpec::Argv(argv)) => {
                // Guarded here rather than only in the command wrapper: this is
                // the chokepoint every argv caller passes through, and a program
                // name of "" would otherwise reach CommandBuilder and surface as
                // an opaque spawn failure.
                let (program, rest) = argv
                    .split_first()
                    .filter(|(p, _)| !p.trim().is_empty())
                    .ok_or_else(|| "argv must name a program".to_string())?;
                let mut cmd = CommandBuilder::new(program);
                for a in rest {
                    cmd.arg(a);
                }
                // The other two arms get a login shell, which rebuilds PATH out
                // of the user's profile. This one never sees a shell, so both
                // the lookup of `program` and everything the child later spawns
                // run on the app's own PATH — and a GUI launch has
                // `/usr/bin:/bin:/usr/sbin:/sbin` and nothing else. `pnpm`,
                // `node`, `cargo` are on none of those, so a run command
                // configured with argv cannot start on a machine where the
                // identical command works in a terminal.
                //
                // What made it read as a project fault rather than an app one:
                // `which_check` answers on the login PATH, so the preflight
                // confirms the tool is installed and the spawn a moment later
                // reports it missing. Set here rather than after `extra_env`
                // below, so a caller that supplies its own PATH still wins.
                if let Some(path) = crate::procenv::child_path() {
                    cmd.env("PATH", path);
                }
                cmd
            }
            // A run tab: the shell runs one command and exits with the command's own
            // status, so a one-shot build/install reports truthfully instead of
            // sitting at a prompt looking "running" forever. Passed as shell args
            // (not typed into the shell) so it's correct on cmd.exe / PowerShell /
            // POSIX alike — no `; exit $?` idiom that only parses in a Bourne shell.
            Some(RunSpec::Shell(command)) => {
                let mut cmd = CommandBuilder::new(&shell);
                for a in run_args(&shell, command) {
                    cmd.arg(a);
                }
                cmd
            }
            // A normal terminal: a login shell so the user's PATH / prompt setup
            // loads, matching a real terminal.
            None => {
                let mut cmd = CommandBuilder::new(&shell);
                #[cfg(unix)]
                cmd.args(["-l"]);
                cmd
            }
        };
        // The caller's own variables go on first, so Canopy's identity vars below
        // always win however a caller spells them.
        let extra_env = extra_env.unwrap_or_default();
        // Canopy is frequently launched from an agent/tool process whose own
        // output is deliberately machine-friendly. `NO_COLOR` belongs to that
        // host process; blindly inheriting it turns every interactive CLI in a
        // fresh Canopy terminal monochrome even though the PTY below explicitly
        // advertises 256-colour/true-colour support. Drop only the inherited
        // value. A run that deliberately supplies `NO_COLOR` in `extra_env`
        // still gets exactly what it requested when the loop below reapplies it.
        clear_inherited_no_color(&mut cmd, &extra_env);
        // The account a terminal runs under is the launch's own choice. An
        // account inherited from whatever started Canopy would put a
        // "Default" tab on a named profile's login.
        let mut cleared_account_vars = Vec::new();
        if let Some(home) = dirs_home() {
            for key in crate::profiles::inherited_account_vars_to_clear(
                &home,
                |key| std::env::var(key).ok(),
                &extra_env,
            ) {
                cmd.env_remove(key);
                cleared_account_vars.push(key);
            }
        }
        // A Claude Code agent tab asks for its own IDE server (claude_ide.rs).
        // Only a desktop-owned terminal gets one: the server runs here, and a
        // PTY Canopy Remote or a micro-task owns has nobody to show a diff to.
        // Resolved before the env loop moves `extra_env`, because the lock has
        // to land in the CLAUDE_CONFIG_DIR this child will actually have.
        let claude_ide_root = extra_env
            .iter()
            .find(|(k, _)| k == CLAUDE_IDE_MARKER)
            .map(|(_, root)| root.clone())
            .filter(|_| kind == SessionKind::Desktop);
        let claude_lock_dir = claude_ide_root.as_ref().and_then(|_| {
            crate::claude_ide::lock_dir(
                extra_env
                    .iter()
                    .find(|(k, _)| k == "CLAUDE_CONFIG_DIR")
                    .map(|(_, v)| v.as_str()),
                std::env::var("CLAUDE_CONFIG_DIR").ok(),
                cleared_account_vars.contains(&"CLAUDE_CONFIG_DIR"),
                dirs_home().as_deref(),
            )
        });
        let caller_set_aider_read = extra_env.iter().any(|(k, _)| k == "AIDER_READ");
        let marks_omp_task = extra_env.iter().any(|(k, _)| k == OMP_TASK_MARKER);
        // Settings → Agents → "Keep agent CLIs up to date" switched off: the
        // CLIs that update themselves (claude, grok, agy) are told not to.
        // Before the caller's own variables, so an explicit launch env wins.
        for (k, v) in crate::cli_update::native_update_env() {
            cmd.env(k, v);
        }
        // Safe default heap and build parallelism limits derived from this
        // terminal's base allowance, applied before caller env so explicit
        // user or project configuration always wins.
        {
            let base = host
                .map(|h| crate::governor::base_allowance(h.total_bytes))
                .unwrap_or(4 * 1024 * 1024 * 1024);
            let existing_node_options = extra_env
                .iter()
                .rev()
                .find(|(k, _)| k == "NODE_OPTIONS")
                .map(|(_, v)| v.clone())
                .or_else(|| std::env::var("NODE_OPTIONS").ok());
            let has_env = |name: &str| {
                extra_env.iter().any(|(k, _)| k == name) || std::env::var_os(name).is_some()
            };
            let cpus = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4);
            for (k, v) in default_spawn_memory_env(
                base,
                existing_node_options.as_deref(),
                has_env("GOMEMLIMIT"),
                has_env("CARGO_BUILD_JOBS"),
                has_env("RAYON_NUM_THREADS"),
                cpus,
            ) {
                cmd.env(k, v);
            }
        }
        let grok_switches = grok_foreign_hook_env(
            |key| extra_env.iter().any(|(k, _)| k == key),
            |key| std::env::var_os(key).is_some(),
        );
        for (k, v) in extra_env {
            if matches!(
                k.as_str(),
                "CANOPY_RUN_ID" | "CANOPY_ATTEMPT_ID" | OMP_TASK_MARKER | CLAUDE_IDE_MARKER
            ) {
                continue;
            }
            cmd.env(k, v);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        // Agent CLI hooks inherit these and use them to (a) prove the event came
        // from a terminal we own and (b) name the tab it came from.
        cmd.env("CANOPY", "1");
        cmd.env("CANOPY_PTY", id.to_string());
        // Pty ids reset to 1 every app launch and every instance writes to the same
        // ~/.canopy/sessions, so the pty id alone can't tell one instance's "term
        // #5" from another's — which silently binds one agent's digest to another's
        // terminal in the panel. This tag makes the pairing unambiguous.
        cmd.env("CANOPY_INSTANCE", instance_token());
        for (key, value) in grok_switches {
            cmd.env(key, value);
        }
        // Aider has no MCP client or system-prompt hook. Its documented
        // AIDER_READ channel adds a read-only conventions file without
        // creating a fake opening user turn. Scope it to Canopy's PTYs and
        // preserve an explicit value from either the app caller or the user's
        // inherited environment.
        let home = dirs_home();
        if let Some(path) = canopy_aider_context(
            caller_set_aider_read,
            std::env::var_os("AIDER_READ").is_some(),
            home.as_deref(),
        ) {
            cmd.env("AIDER_READ", path);
        }
        // An omp task asks for Canopy's approval overlay by marker rather than
        // by path, so the frontend never names a file that may not exist: a
        // missing overlay stops omp from starting at all. Appended to any
        // PI_CONFIG_FILES the caller or the user already set.
        if marks_omp_task {
            if let Some(path) = canopy_omp_task_overlay(home.as_deref()) {
                let joined = match std::env::var_os("PI_CONFIG_FILES") {
                    Some(prev) if !prev.is_empty() => {
                        let mut v = prev;
                        v.push(":");
                        v.push(path.as_os_str());
                        v
                    }
                    _ => path.into_os_string(),
                };
                cmd.env("PI_CONFIG_FILES", joined);
            }
        }
        if let Some(task) = &task_identity {
            // Reserved identity is stamped after caller env, alongside the
            // PTY/instance stamps. A surface cannot override or invent it.
            cmd.env("CANOPY_RUN_ID", &task.run_id);
            cmd.env("CANOPY_ATTEMPT_ID", &task.attempt_id);
        }
        if let Some(context) = &execution_context {
            cmd.env("CANOPY_ENVIRONMENT_ID", &context.environment_id);
            cmd.env("CANOPY_PROJECT_ID", &context.project_id);
            cmd.env("CANOPY_WORKSPACE_ID", &context.workspace_id);
            if let Some(component_id) = &context.component_id {
                cmd.env("CANOPY_COMPONENT_ID", component_id);
            }
        }
        let cwd = cwd
            .or_else(|| dirs_home())
            .unwrap_or_else(|| "/".to_string());
        // Where the context bridge answers (see context.rs): `canopy-hook --mcp`,
        // spawned by an agent CLI in this terminal, inherits these and gains the
        // Canopy context tools. try_state: tests' mock app doesn't manage it.
        //
        // The token is minted for this terminal alone, so the bridge can tell
        // which session is calling without taking its word for it. Every PTY
        // used to carry the same one, which left "who is asking" answerable
        // only from body fields the caller filled in itself.
        //
        // With the PTY host on, the stable socket rides beside the port: the
        // hook prefers it, so an agent that outlives this launch reaches the
        // next one. An inherited socket (an app started from another Canopy's
        // terminal) is dropped first, since it would win over our port and
        // carry this terminal's token to the other instance.
        cmd.env_remove("CANOPY_CTX_SOCKET");
        let mut bridge_verifier = None;
        if let Some(ctx) = app.try_state::<crate::context::ContextBridge>() {
            if let Some((port, token)) = ctx.mint_agent(id, &cwd, task_identity.as_ref()) {
                for (key, value) in crate::context::agent_env(port, &token, ctx.socket()) {
                    cmd.env(key, value);
                }
                bridge_verifier = Some(crate::context::verifier(&token));
            }
        }
        // The IDE server is bound before the child exists so its port is in
        // the child's environment from the first instruction, and it keeps
        // that port and token for the PTY's whole life: the CLI reconnects
        // only with the credentials it cached. Best-effort — a terminal that
        // cannot get a server still runs Claude, just without the editor link.
        let claude_ide = claude_ide_root
            .zip(claude_lock_dir)
            .and_then(|(root, lock_dir)| {
                let ide = app.try_state::<crate::claude_ide::ClaudeIde>()?;
                let root = if root.trim().is_empty() {
                    cwd.clone()
                } else {
                    root
                };
                match ide.open(id, &root, &lock_dir, std::process::id()) {
                    Ok((launch, serve)) => {
                        tauri::async_runtime::spawn(serve);
                        Some(launch)
                    }
                    Err(e) => {
                        log::warn!("{e}");
                        None
                    }
                }
            });
        if let Some(launch) = &claude_ide {
            for (key, value) in launch.env() {
                cmd.env(key, value);
            }
        }
        cmd.cwd(&cwd);

        // Platform containment is prepared before spawn. A supported backend
        // may replace argv with a gate launcher, but it never changes the
        // command's environment, cwd, terminal geometry, or stdio contract.
        // Mock apps do not manage containment and therefore remain monitor-only.
        let prepared_containment = if let Some(containment) = app
            .try_state::<crate::containment::ContainmentManager>()
            // Hosted sessions are monitor-only: the host owns the child.
            .filter(|_| hosted_client.is_none())
        {
            let host = host.expect("the production app manages both governor and containment");
            Some(
                containment
                    .prepare(
                        id,
                        crate::governor::base_allowance(host.total_bytes),
                        &mut cmd,
                    )
                    .inspect_err(|_| {
                        if let Some(ide) = app.try_state::<crate::claude_ide::ClaudeIde>() {
                            ide.close(id);
                        }
                    })?,
            )
        } else {
            None
        };

        // The credential was minted before the child so it could be in its
        // environment from the first instruction. Every failure between there
        // and the session being registered has to hand it back: nothing is
        // watching for an exit yet, so a credential left behind names a
        // terminal that will never appear and never be swept — and on the paths
        // below the child is already running and already holding it.
        let retire = || {
            if let Some(ctx) = app.try_state::<crate::context::ContextBridge>() {
                ctx.retire_agent(id);
            }
            if let Some(ide) = app.try_state::<crate::claude_ide::ClaudeIde>() {
                ide.close(id);
            }
        };
        let hosted = hosted_client.as_ref().and_then(|client| {
            // Written with the spawn, not after: a crash in between would leave a
            // session nothing can identify. Identity only, never env or tokens:
            // `bridge` is the credential's SHA-256, so a later launch can
            // recognise the token the agent holds without the host storing it.
            // It is written only under a seal (adoption_seal.rs), since any
            // process of this user can write metadata through the host.
            let value = serde_json::json!({
                "v": 1,
                "id": id,
                "generation": session_generation,
                "kind": kind,
                "cwd": cwd.clone(),
                "run": recovered_run,
                "command": recovered_command.clone(),
                "run_command_id": recovered_run.then(|| run_command_id.clone()).flatten(),
                "execution_context": execution_context.clone(),
                "run_id": task_identity.as_ref().map(|t| t.run_id.clone()),
                "attempt_id": task_identity.as_ref().map(|t| t.attempt_id.clone()),
                "instance": instance_token(),
            });
            let mut sealed = None;
            let meta = match (
                bridge_verifier.clone(),
                serde_json::from_value::<crate::pty_hosted::HostedMeta>(value.clone()),
                crate::adoption_seal::key(),
            ) {
                (Some(verifier), Ok(mut meta), Some(key)) => {
                    meta.bridge = Some(verifier);
                    let pending = app
                        .try_state::<crate::context::ContextBridge>()
                        .is_some_and(|ctx| ctx.spawn_pending());
                    crate::pty_hosted::seal_for_spawn(&mut meta, &key, pending);
                    let json = serde_json::to_string(&meta).unwrap_or_else(|_| value.to_string());
                    sealed = Some(meta);
                    json
                }
                _ => value.to_string(),
            };
            match crate::pty_hosted::spawn(client, &cmd, cols, rows, Some(meta)) {
                Ok(parts) => {
                    if let Some(meta) = sealed {
                        crate::pty_hosted::remember_sealed(id, &*parts.1, meta);
                    }
                    Some(parts)
                }
                Err(error) => {
                    eprintln!(
                        "canopy: PTY host spawn failed, using an in-process terminal: {error}"
                    );
                    None
                }
            }
        });
        // Only a hosted terminal that a later launch could adopt outlives the app:
        // micro-tasks and run-bound tabs are never adopted, so quitting stops them.
        let survives_quit =
            hosted.is_some() && kind != SessionKind::Detached && task_identity.is_none();
        let (mut child, master_box, slave): (
            Box<dyn Child + Send + Sync>,
            Box<dyn MasterPty + Send>,
            Option<Box<dyn portable_pty::SlavePty + Send>>,
        ) = match hosted {
            Some((child, master)) => (child, master, None),
            None => {
                let pair = match local_pair.take() {
                    Some(pair) => pair,
                    None => match open_local() {
                        Ok(pair) => pair,
                        Err(e) => {
                            retire();
                            return Err(e);
                        }
                    },
                };
                match pair.slave.spawn_command(cmd) {
                    Ok(child) => (child, pair.master, Some(pair.slave)),
                    Err(e) => {
                        retire();
                        return Err(e.to_string());
                    }
                }
            }
        };
        let pid = child.process_id();
        if let Some(prepared) = prepared_containment {
            let containment = app.state::<crate::containment::ContainmentManager>();
            if let Err(failure) = containment.activate(id, pid, prepared) {
                retire();
                let _ = child.kill();
                let _ = child.wait();
                return Err(failure.cleanup_after_child_exit());
            }
        }
        drop(slave);

        let (reader, writer) = match master_box
            .try_clone_reader()
            .and_then(|r| master_box.take_writer().map(|w| (r, w)))
        {
            Ok(pair) => pair,
            Err(e) => {
                retire();
                if let Some(containment) = app.try_state::<crate::containment::ContainmentManager>()
                {
                    containment.release(id);
                }
                // The command already exists and holds the task environment.
                // Returning a launch failure without terminating it would leave
                // real work running under an attempt recorded as failed.
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        };

        state.start_session(
            app,
            SessionParts {
                id,
                session_generation,
                pid,
                kind,
                execution_context,
                recovered_run,
                recovered_command,
                run_command_id,
                shell,
                cwd,
                child,
                master_box,
                reader,
                writer,
                desktop,
                high_water,
                cols,
                rows,
                history: Vec::new(),
                history_start: 0,
                history_mode_preamble: None,
                survives_quit,
            },
        )
    }

    /// Everything after the child and its master exist: build the `Session`, put
    /// it in the map and start its reader, writer and flusher threads. Split out
    /// so a session adopted from the PTY host starts exactly like a spawned one.
    fn start_session<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        parts: SessionParts,
    ) -> Result<SpawnResult, String> {
        let state = self;
        let SessionParts {
            id,
            session_generation,
            pid,
            kind,
            execution_context,
            recovered_run,
            recovered_command,
            run_command_id,
            shell,
            cwd,
            child,
            master_box,
            mut reader,
            mut writer,
            desktop,
            high_water,
            cols,
            rows,
            history,
            history_start,
            history_mode_preamble,
            survives_quit,
        } = parts;
        // History enters the ring directly: only the newest SCROLLBACK_CAP bytes
        // fit, and everything older counts as dropped so offsets stay absolute.
        let kept_from = history.len().saturating_sub(SCROLLBACK_CAP);
        let history_total = history_start.saturating_add(history.len() as u64);
        let history_dropped = history_start.saturating_add(kept_from as u64);
        let mut evicted_modes = modes::TerminalModeTracker::new();
        if let Some(preamble) = history_mode_preamble {
            evicted_modes.feed(preamble.as_bytes());
        }
        if kept_from > 0 {
            evicted_modes.feed(&history[..kept_from]);
        }
        let history_ring: VecDeque<u8> = history[kept_from..].iter().copied().collect();
        // Hands the bridge credential back on the failure paths below, as in
        // `spawn_bound`: nothing watches for an exit before the session is
        // registered.
        let retire = || {
            if let Some(ctx) = app.try_state::<crate::context::ContextBridge>() {
                ctx.retire_agent(id);
            }
            if let Some(ide) = app.try_state::<crate::claude_ide::ClaudeIde>() {
                ide.close(id);
            }
        };
        let killer = child.clone_killer();

        let desktop_renderer_generation = desktop.as_ref().map(|sink| sink.renderer_generation);
        let (desktop, generation) = match desktop {
            Some(sink) => (
                Some(DesktopAttachment {
                    renderer_generation: sink.renderer_generation,
                    generation: 1,
                    channel: Some(sink.channel),
                    replay: None,
                    queued: VecDeque::new(),
                    outstanding: 0,
                    pending_acks: PendingAckLedger::default(),
                }),
                Some(1),
            ),
            None => (None, None),
        };

        let default_name = default_session_name(id);
        let result_name = default_name.clone();
        let session = Arc::new(Session {
            id,
            session_generation,
            pid,
            kind,
            execution_context,
            run: recovered_run,
            command: recovered_command,
            run_command_id: recovered_run.then_some(run_command_id).flatten(),
            name: Mutex::new(default_name.clone()),
            default_name,
            title: Mutex::new(shell.clone()),
            cwd,
            input: Mutex::new(Vec::new()),
            input_ready: Condvar::new(),
            master: Mutex::new(master_box),
            killer: Mutex::new(killer),
            child: Mutex::new(Some(child)),
            shutdown: AtomicBool::new(false),
            eof: AtomicBool::new(false),
            pending: Mutex::new(VecDeque::new()),
            desktop: Mutex::new(desktop),
            desktop_delivery_gate: Arc::clone(&state.desktop_delivery_gate),
            next_attachment: AtomicU64::new(generation.unwrap_or(0)),
            high_water: high_water.unwrap_or(DEFAULT_HIGH_WATER),
            scrollback: Mutex::new(history_ring),
            evicted_modes: Mutex::new(evicted_modes),
            size: Mutex::new((cols, rows)),
            subscribers: broadcast::channel(BROADCAST_CAP).0,
            // Zero means "has never happened", which is why these are not
            // stamped with the spawn time: a terminal that has not painted yet
            // is an unanswered question, not a terminal that has been silent
            // since it started.
            last_output_ms: AtomicU64::new(0),
            survives_quit,
            stamp_quiet_until_ms: AtomicU64::new(0),
            output_bytes: AtomicU64::new(history_total),
            dropped_output_bytes: AtomicU64::new(history_dropped),
            desktop_delivery_chunks: AtomicU64::new(0),
            desktop_delivery_bytes: AtomicU64::new(0),
            desktop_acked_bytes: AtomicU64::new(0),
            desktop_delivery_chunk_bytes_max: AtomicU64::new(0),
            desktop_ack_latency_last_ms: AtomicU64::new(0),
            desktop_ack_latency_max_ms: AtomicU64::new(0),
            desktop_ack_latency_total_ms: AtomicU64::new(0),
            desktop_ack_latency_samples: AtomicU64::new(0),
            last_input_ms: AtomicU64::new(0),
            handed_over: AtomicBool::new(false),
        });

        // Commit a desktop session under the same gate as renderer replacement.
        // Validation at the command boundary is only an early refusal; this is
        // the race-closing check after process creation and immediately before
        // the channel becomes reachable by the flusher.
        let renderer_gate =
            desktop_renderer_generation.map(|_| state.renderer_gate.lock().unwrap());
        if let Some(renderer_generation) = desktop_renderer_generation {
            if let Err(error) = state.require_renderer(renderer_generation) {
                drop(renderer_gate);
                session.terminate();
                if let Some(mut child) = session.child.lock().unwrap().take() {
                    let _ = child.wait();
                }
                retire();
                if let Some(containment) = app.try_state::<crate::containment::ContainmentManager>()
                {
                    containment.release(id);
                }
                return Err(error);
            }
        }
        state.sessions.lock().unwrap().insert(id, session.clone());
        drop(renderer_gate);

        // Reader thread: blocking reads -> pending buffer, with backpressure.
        {
            let session = session.clone();
            thread::Builder::new()
                .name(format!("pty-reader-{id}"))
                .spawn(move || {
                    let mut buf = [0u8; READ_BUF_SIZE];
                    loop {
                        if session.shutdown.load(Ordering::SeqCst) {
                            break;
                        }
                        // Backpressure: stop reading while the WebView is behind. The
                        // kernel PTY buffer fills and the child blocks — bounded memory.
                        loop {
                            let queued = session.pending.lock().unwrap().len()
                                + session.desktop_outstanding();
                            if queued <= session.high_water
                                || session.shutdown.load(Ordering::SeqCst)
                            {
                                break;
                            }
                            thread::sleep(Duration::from_millis(5));
                        }
                        match reader.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                session
                                    .pending
                                    .lock()
                                    .unwrap()
                                    .extend(buf[..n].iter().copied());
                            }
                        }
                    }
                    session.eof.store(true, Ordering::SeqCst);
                })
                .expect("spawn pty reader thread");
        }

        // Writer thread: the only place a write to the PTY master happens, so the
        // one call that can sleep indefinitely — a child that has stopped reading
        // its stdin — sleeps here instead of on the caller's thread. Ends when the
        // session is torn down or the child's output has ended; a write that is
        // still blocked at that point returns EIO once the last slave fd closes.
        {
            let session = session.clone();
            thread::Builder::new()
                .name(format!("pty-writer-{id}"))
                .spawn(move || loop {
                    let chunk = {
                        let mut queue = session.input.lock().unwrap();
                        while queue.is_empty() {
                            if session.shutdown.load(Ordering::SeqCst)
                                || session.eof.load(Ordering::SeqCst)
                            {
                                return;
                            }
                            queue = session
                                .input_ready
                                .wait_timeout(queue, WRITER_POLL)
                                .unwrap()
                                .0;
                        }
                        std::mem::take(&mut *queue)
                    };
                    let pieces = paced_pieces(&chunk);
                    let paced = pieces.len() > 1;
                    let mut failed = false;
                    for (i, piece) in pieces.into_iter().enumerate() {
                        if i > 0 {
                            if session.shutdown.load(Ordering::SeqCst) {
                                return;
                            }
                            thread::sleep(PACE_GAP);
                        }
                        if writer.write_all(piece).is_err() {
                            failed = true;
                            break;
                        }
                    }
                    if failed {
                        break;
                    }
                    if paced {
                        thread::sleep(PACE_SETTLE);
                    }
                })
                .expect("spawn pty writer thread");
        }

        // Flusher thread: coalesce pending bytes into batched IPC messages; on EOF,
        // drain, reap the child, clean up the session, emit pty:exit.
        {
            let session = session.clone();
            let sessions = state.sessions.clone();
            let proxies = state.proxies.clone();
            let reaped = state.reaped.clone();
            let exits = state.exits.clone();
            let next_exit_sequence = state.next_exit_sequence.clone();
            thread::Builder::new()
                .name(format!("pty-flush-{id}"))
                .spawn(move || {
                    loop {
                        thread::sleep(FLUSH_INTERVAL);
                        let chunk = {
                            let mut pending = session.pending.lock().unwrap();
                            if pending.is_empty() {
                                None
                            } else {
                                let take = pending.len().min(OUTPUT_CHUNK_MAX);
                                Some(pending.drain(..take).collect::<Vec<_>>())
                            }
                        };
                        match chunk {
                            Some(data) => {
                                // Append to the replay ring and deliver to the
                                // current desktop attachment as one ordered
                                // boundary. With no attachment, this still drains
                                // into the bounded ring for a replacement page.
                                session.record_and_send_desktop(data);
                            }
                            None => {
                                if session.eof.load(Ordering::SeqCst)
                                    || session.shutdown.load(Ordering::SeqCst)
                                {
                                    break;
                                }
                            }
                        }
                    }
                    // Handed to a native window on purpose: the terminal goes on in
                    // the host, so this is not an exit. No reap, no `pty:exit`, and
                    // nothing of the terminal's identity is let go (its bridge
                    // credential, claims and IDE server stay, for taking it back).
                    // Removed only if the map still holds this very session: a take
                    // back may already have put a new one under the same id.
                    if session.handed_over.load(Ordering::SeqCst) {
                        drop(session.child.lock().unwrap().take());
                        let mut map = sessions.lock().unwrap();
                        if map
                            .get(&session.id)
                            .is_some_and(|s| Arc::ptr_eq(s, &session))
                        {
                            map.remove(&session.id);
                        }
                        return;
                    }
                    // Reap the child so it never lingers as a zombie — but never
                    // let the tab's fate hang on it. A process can wedge partway
                    // through exit (macOS leaves it unreapable, and an agent CLI
                    // occasionally lands there on SIGTERM); a blocking wait()
                    // then holds back the pty:exit that closes a spent terminal
                    // and the session removal that frees the id — the terminal
                    // sits on screen forever, and a finished micro-task never
                    // closes itself. So poll for the status briefly, report the
                    // exit either way, and let a detached thread finish the reap.
                    let mut child = session.child.lock().unwrap().take();
                    let exit_code = child.as_mut().and_then(|c| {
                        let deadline = std::time::Instant::now() + REAP_WAIT;
                        loop {
                            match c.try_wait() {
                                Ok(Some(status)) => return Some(status.exit_code()),
                                Ok(None) if std::time::Instant::now() < deadline => {
                                    thread::sleep(Duration::from_millis(20));
                                }
                                _ => return None,
                            }
                        }
                    });
                    if exit_code.is_none() {
                        if let Some(mut c) = child {
                            thread::spawn(move || {
                                let _ = c.wait();
                            });
                        }
                    }
                    // Before the session leaves the map, so that a consumer
                    // woken by the pty:exit below can still read what ran.
                    reap_output(&reaped, session.id, &session);
                    sessions.lock().unwrap().remove(&session.id);
                    proxies.lock().unwrap().remove(&session.id);
                    if let Some(containment) =
                        app.try_state::<crate::containment::ContainmentManager>()
                    {
                        containment.release(session.id);
                    }
                    // The terminal's bridge credential dies with it, and so do
                    // the advisory claims it was holding. Nothing used to watch
                    // for this: an agent that crashed mid-edit held its files
                    // against every other agent until a human noticed the row
                    // and pressed Release.
                    crate::context::release_claims_for_pty(&app, session.id);
                    // Its Claude Code IDE server and lock go with it.
                    if let Some(ide) = app.try_state::<crate::claude_ide::ClaudeIde>() {
                        ide.close(session.id);
                    }
                    let event = PtyExit {
                        id: session.id,
                        session_generation: session.session_generation,
                        exit_code,
                        requested: session.shutdown.load(Ordering::SeqCst),
                    };
                    let mut queue = exits.lock().unwrap();
                    let sequence = next_exit_sequence.fetch_add(1, Ordering::SeqCst) + 1;
                    queue.push_back((sequence, event.clone()));
                    while queue.len() > EXIT_EVENTS_MAX {
                        queue.pop_front();
                    }
                    drop(queue);
                    // Desktop pages pull the queue above and register no JS
                    // listener; the portal forwards this event to remote hosts.
                    let _ = app.emit("pty:exit", event);
                })
                .expect("spawn pty flusher thread");
        }

        Ok(SpawnResult {
            id,
            session_generation,
            pid,
            name: result_name,
            cols,
            rows,
            generation,
        })
    }
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyManager>, id: u32, data: String) -> Result<(), String> {
    state.write(id, &data)
}

/// xterm binary events contain Latin-1 code points representing raw bytes.
#[tauri::command]
pub fn pty_write_binary(state: State<'_, PtyManager>, id: u32, data: String) -> Result<(), String> {
    let bytes = decode_binary_input(&data)?;
    let session = state
        .get(id)
        .ok_or_else(|| format!("no pty session {id}"))?;
    session.enqueue_input(&bytes)
}

fn decode_binary_input(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > 32768 {
        return Err("Binary terminal input is too large".into());
    }
    data.chars()
        .map(|value| {
            u8::try_from(value as u32).map_err(|_| "Invalid binary terminal input".to_string())
        })
        .collect()
}

/// Attach the current desktop page to a PTY that survived its predecessor.
/// Unlike the remote viewer path above, this stream participates in bounded
/// backpressure and every ack is scoped to the returned attachment generation.
#[tauri::command]
pub fn pty_attach_desktop(
    state: State<'_, PtyManager>,
    id: u32,
    renderer_generation: u64,
    after: Option<u64>,
) -> Result<DesktopAttachResult, String> {
    if let Some(error) = crate::selftest::renderer_attachment_failure() {
        return Err(error);
    }
    state.attach_desktop(id, renderer_generation, after)
}

/// Let the current renderer pull one recovered-terminal frame. Renderer-owned
/// reads avoid unsolicited `Webview::eval` calls into a page being destroyed;
/// an empty result is a live attachment with no output currently queued.
#[tauri::command]
pub fn pty_read_desktop(
    state: State<'_, PtyManager>,
    id: u32,
    renderer_generation: u64,
    generation: u64,
) -> Result<Option<DesktopRead>, String> {
    state.read_desktop(id, renderer_generation, generation)
}

/// Release a normal tab-close attachment without killing its remotely-owned
/// child. Generation matching prevents a late cleanup from an old component or
/// page from detaching the replacement stream.
#[tauri::command]
pub fn pty_detach_desktop(
    state: State<'_, PtyManager>,
    id: u32,
    renderer_generation: u64,
    generation: u64,
) -> Result<(), String> {
    if let Ok(session) = get_session(&state, id) {
        session.detach_matching(renderer_generation, generation);
    }
    Ok(())
}

/// First native handshake performed by each JavaScript page. It invalidates
/// the predecessor's PTY streams, closes browser child views whose React owners
/// disappeared with that page, and returns the live sessions to reconcile.
#[tauri::command]
pub fn pty_renderer_register(
    app: AppHandle,
    state: State<'_, PtyManager>,
) -> Result<RendererRegistration, String> {
    if let Some(error) = crate::selftest::renderer_registration_failure() {
        return Err(error);
    }
    // A replaced page has lost its tabs, and a link is only ever shown by one.
    state.close_proxies();
    let registration = state.register_renderer();
    app.state::<crate::browser::BrowserManager>()
        .renderer_registered(&app, registration.generation);
    app.state::<Arc<crate::watchdog::WatchdogState>>()
        .renderer_registered(registration.generation);
    Ok(registration)
}

/// Reconcile after the replacement page has installed its spawn listener.
/// Register's snapshot alone cannot include a remote PTY created between that
/// early handshake and asynchronous workspace hydration.
#[tauri::command]
pub fn pty_renderer_sessions(
    state: State<'_, PtyManager>,
    renderer_generation: u64,
) -> Result<Vec<PtySummary>, String> {
    state.require_renderer(renderer_generation)?;
    Ok(state.summaries())
}

/// Pull PTY lifecycle events newer than the renderer's cursors. The bounded
/// native queues survive a WebView replacement, and generation validation
/// makes a late request from the destroyed page harmless.
#[tauri::command]
pub fn pty_renderer_events(
    state: State<'_, PtyManager>,
    renderer_generation: u64,
    exit_after: u64,
    spawn_after: u64,
) -> Result<PtyEventBatch, String> {
    state.require_renderer(renderer_generation)?;
    let exit_queue = state.exits.lock().unwrap();
    let exit_cursor = exit_queue.back().map_or(0, |(sequence, _)| *sequence);
    let exits = exit_queue
        .iter()
        .filter(|(sequence, _)| *sequence > exit_after)
        .map(|(_, event)| event.clone())
        .collect();
    drop(exit_queue);
    let spawn_queue = state.spawns.lock().unwrap();
    let spawn_cursor = spawn_queue.back().map_or(0, |(sequence, _)| *sequence);
    let spawns = spawn_queue
        .iter()
        .filter(|(sequence, _)| *sequence > spawn_after)
        .map(|(_, event)| event.clone())
        .collect();
    Ok(PtyEventBatch {
        exit_cursor,
        exits,
        spawn_cursor,
        spawns,
    })
}

/// Frontend ack after xterm.js consumes a chunk — releases backpressure.
#[tauri::command]
pub fn pty_ack(
    state: State<'_, PtyManager>,
    id: u32,
    renderer_generation: u64,
    generation: u64,
    bytes: usize,
) -> Result<(), String> {
    if let Ok(session) = get_session(&state, id) {
        session.acknowledge(renderer_generation, generation, bytes);
    }
    Ok(())
}

#[tauri::command]
/// Resize the pty, and report the size it actually took.
///
/// Sizes are clamped, not rejected: a hidden or zero-width container proposes 0
/// (or a NaN that arrives as 0), and a zero-column pty is meaningless — the
/// shell divides by it to lay out a line. Clamping keeps a tab that is resized
/// while hidden from poisoning the winsize.
pub fn pty_resize(
    state: State<'_, PtyManager>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<PtyGeometry, String> {
    let (cols, rows) = state.resize(id, cols, rows)?;
    Ok(PtyGeometry { cols, rows })
}

/// Explicit development-only orphan reap. Normal renderer boot uses
/// `pty_renderer_register`, and release builds refuse this command so no UI path
/// can accidentally regain the old destructive blast radius.
#[tauri::command]
pub fn pty_dev_reap_all(state: State<'_, PtyManager>) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("PTY orphan reaping is available only in development builds".into());
    }
    state.kill_all();
    Ok(())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyManager>, id: u32) -> Result<(), String> {
    // Return at once and tear down on a detached thread. terminate() blocks for
    // up to GRACE (2.5s) waiting for the agent to flush its transcript before
    // the final SIGKILL — and this command runs on the main thread, so doing
    // that wait inline froze the whole UI on every tab close. The frontend
    // already drops the tab optimistically; the read loop still emits pty:exit
    // and reaps the session once the child actually exits. SIGTERM is delivered
    // synchronously inside terminate() before the grace poll, so the shell
    // starts shutting down immediately regardless of when this thread is
    // scheduled.
    state.kill(id)
}

/// See [`PtyManager::stop_foreground`]. Async, so its wait stays off the main
/// thread that `pty_kill` warns about.
#[tauri::command]
pub async fn pty_stop_foreground(app: AppHandle, id: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<PtyManager>().stop_foreground(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn pty_foreground_running(state: State<'_, PtyManager>, id: u32) -> bool {
    state.foreground_running(id)
}

#[tauri::command]
pub fn pty_set_title(state: State<'_, PtyManager>, id: u32, title: String) -> Result<(), String> {
    let session = get_session(&state, id)?;
    *session.title.lock().unwrap() = title;
    Ok(())
}

/// Rename the human-facing session label without changing its credential.
/// Names are process-wide unique, which is a stronger form of the UI contract
/// (unique within one project) and keeps name-based routing unambiguous even
/// while project snapshots are still warming up.
#[tauri::command]
pub fn pty_set_name(state: State<'_, PtyManager>, id: u32, name: String) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.chars().count() > 48 {
        return Err("agent name must be 48 characters or fewer".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("agent name cannot contain control characters".into());
    }
    let sessions = state.sessions.lock().unwrap();
    let session = sessions
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("no pty session {id}"))?;
    let next = if trimmed.is_empty() {
        session.default_name.clone()
    } else {
        trimmed.to_string()
    };
    let duplicate = sessions
        .values()
        .any(|other| other.id != id && other.name.lock().unwrap().eq_ignore_ascii_case(&next));
    if duplicate {
        return Err(format!("another live session is already named \"{next}\""));
    }
    *session.name.lock().unwrap() = next.clone();
    drop(sessions);
    Ok(next)
}

const CANOPY_SESSION_NAMES: &[&str] = &[
    "Ember", "Juniper", "Lumen", "Moss", "Nova", "Orbit", "Piper", "Quill", "Rook", "Sage",
    "Tango", "Umber", "Vega", "Willow", "Xeno", "Yarrow", "Zephyr", "Aster", "Birch", "Cinder",
    "Drift", "Echo", "Flint", "Grove",
];

const GALAXY_SESSION_NAMES: &[&str] = &[
    "Astro", "Bespin", "Comet", "Droid", "Endor", "Falcon", "Hoth", "Ion", "Jawa", "Kessel",
    "Laser", "Meteor", "Naboo", "Photon", "Rebel", "Saber", "Tatooine", "Vector", "Wookiee",
    "Xwing", "Yavin", "Zenith", "Pulsar", "Quasar",
];

const WIZARDRY_SESSION_NAMES: &[&str] = &[
    "Auror",
    "Basilisk",
    "Charm",
    "Fawkes",
    "Galleon",
    "Hex",
    "Incant",
    "Jinx",
    "Knightbus",
    "Lumos",
    "Mandrake",
    "Niffler",
    "Owlery",
    "Patronus",
    "Quaffle",
    "Reparo",
    "Spellbook",
    "Thestral",
    "Unicorn",
    "Wand",
    "Alohomora",
    "Broomstick",
    "Cauldron",
    "Divination",
];

const ANDROID_SESSION_NAMES: &[&str] = &[
    "Cupcake",
    "Donut",
    "Eclair",
    "Froyo",
    "Gingerbread",
    "Honeycomb",
    "Icecream",
    "Jellybean",
    "Kitkat",
    "Lollipop",
    "Marshmallow",
    "Nougat",
    "Oreo",
    "Pie",
    "Quincetart",
    "Redvelvet",
    "Snowcone",
    "Tiramisu",
    "Upsidedown",
    "Vanilla",
    "Wafer",
    "Baklava",
    "Cannoli",
    "Gelato",
];

const APPLE_SESSION_NAMES: &[&str] = &[
    "Cheetah",
    "Puma",
    "Jaguar",
    "Panther",
    "Tiger",
    "Leopard",
    "Snowlion",
    "Lion",
    "Mountainlion",
    "Mavericks",
    "Yosemite",
    "Elcapitan",
    "Sierra",
    "Highsierra",
    "Mojave",
    "Catalina",
    "Bigsur",
    "Monterey",
    "Ventura",
    "Sonoma",
    "Sequoia",
    "Tahoe",
    "Redwood",
    "Mariposa",
];

const RETRO_SESSION_NAMES: &[&str] = &[
    "Ada",
    "Altair",
    "Amiga",
    "Atari",
    "Basic",
    "Byte",
    "Cobol",
    "Commodore",
    "Dos",
    "Eniac",
    "Fortran",
    "Lisp",
    "Pascal",
    "Pixel",
    "Turing",
    "Unix",
    "Xerox",
    "Zork",
    "Acorn",
    "Beos",
    "Kaypro",
    "Osborne",
    "Sinclair",
    "Trs80",
];

const TABLETOP_SESSION_NAMES: &[&str] = &[
    "Bard",
    "Cleric",
    "Druid",
    "Mage",
    "Paladin",
    "Ranger",
    "Rogue",
    "Rune",
    "Quest",
    "Dice",
    "Goblin",
    "Kobold",
    "Tavern",
    "Dragon",
    "Dungeon",
    "Griffin",
    "Mimic",
    "Necromancer",
    "Oracle",
    "Sorcerer",
    "Warlock",
    "Barbarian",
    "Alchemist",
    "Artificer",
];

const CYBER_SESSION_NAMES: &[&str] = &[
    "Arcade",
    "Chrome",
    "Cipher",
    "Glitch",
    "Hacker",
    "Kernel",
    "Matrix",
    "Neon",
    "Proxy",
    "Synth",
    "Circuit",
    "Deck",
    "Flux",
    "Grid",
    "Node",
    "Pulse",
    "Relay",
    "Shard",
    "Voxel",
    "Wireframe",
    "Zero",
    "Bitstream",
    "Datastream",
    "Mainframe",
];

fn session_names(theme: &str) -> Option<&'static [&'static str]> {
    match theme {
        "canopy" => Some(CANOPY_SESSION_NAMES),
        "galaxy" => Some(GALAXY_SESSION_NAMES),
        "wizardry" => Some(WIZARDRY_SESSION_NAMES),
        "android" => Some(ANDROID_SESSION_NAMES),
        "apple" => Some(APPLE_SESSION_NAMES),
        "retro" => Some(RETRO_SESSION_NAMES),
        "tabletop" => Some(TABLETOP_SESSION_NAMES),
        "cyber" => Some(CYBER_SESSION_NAMES),
        _ => None,
    }
}

fn current_session_name_theme() -> &'static RwLock<String> {
    static THEME: OnceLock<RwLock<String>> = OnceLock::new();
    THEME.get_or_init(|| RwLock::new("canopy".to_string()))
}

/// Publish the renderer's persisted callsign preference to the native session
/// owner. The PTY manager generates names because not every launch has a
/// frontend caller (Remote and detached jobs do not).
#[tauri::command]
pub fn pty_set_name_theme(theme: String) -> Result<(), String> {
    if session_names(&theme).is_none() {
        return Err(format!("unknown session name theme: {theme}"));
    }
    *current_session_name_theme().write().unwrap() = theme;
    Ok(())
}

fn default_session_name_for_theme(id: u32, theme: &str) -> String {
    let names = session_names(theme).unwrap_or(CANOPY_SESSION_NAMES);
    let index = id.saturating_sub(1) as usize;
    let base = names[index % names.len()];
    let round = index / names.len();
    if round == 0 {
        base.to_string()
    } else {
        format!("{base} {}", round + 1)
    }
}

fn default_session_name(id: u32) -> String {
    let theme = current_session_name_theme().read().unwrap();
    default_session_name_for_theme(id, &theme)
}

fn get_session(state: &State<'_, PtyManager>, id: u32) -> Result<Arc<Session>, String> {
    state
        .sessions
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("no pty session {id}"))
}

fn default_shell() -> String {
    #[cfg(unix)]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    }
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
    }
}

/// Shell arguments that run a single command and make the shell exit with the
/// command's own status — the run-tab contract, expressed per shell rather than
/// with the Bourne-only `command; exit $?` idiom (which cmd.exe mis-parses,
/// handing `;`/`exit`/`$?` to the program as stray args). POSIX shells get
/// `-l -i -c` so the login + interactive env — PATH from `.zprofile`/`.zshrc`,
/// nvm, homebrew — matches a normal terminal; cmd.exe and PowerShell use their
/// own run-and-exit flags. The shell name is matched by file stem, so `cmd.exe`
/// and `pwsh.exe` resolve the same as bare `cmd` / `pwsh`.
fn run_args(shell: &str, command: &str) -> Vec<String> {
    let stem = std::path::Path::new(shell)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match stem.as_str() {
        "cmd" => vec!["/c".into(), command.into()],
        "powershell" | "pwsh" => {
            vec!["-NoLogo".into(), "-Command".into(), command.into()]
        }
        _ => vec!["-l".into(), "-i".into(), "-c".into(), command.into()],
    }
}

fn dirs_home() -> Option<String> {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
}

/// A GUI terminal is an interactive boundary, not a continuation of the
/// launcher process's output policy. Agent runners commonly set `NO_COLOR` so
/// captured tool logs stay plain; carrying that into the PTY silently disables
/// colour in every child CLI. Keep an explicit per-run override, though: callers
/// that put `NO_COLOR` in `extra_env` are asking for monochrome on purpose.
fn clear_inherited_no_color(cmd: &mut CommandBuilder, extra_env: &[(String, String)]) {
    if !extra_env.iter().any(|(key, _)| key == "NO_COLOR") {
        cmd.env_remove("NO_COLOR");
    }
}

/// The read-only bootstrap Aider should inherit in a Canopy PTY. Explicit user
/// configuration always wins; a missing generated file means startup has not
/// installed it yet, so launching bare is safer than naming a nonexistent file.
fn canopy_aider_context(
    caller_set: bool,
    inherited: bool,
    home: Option<&str>,
) -> Option<std::path::PathBuf> {
    if caller_set || inherited {
        return None;
    }
    let path = crate::agent_instructions::context_path(home?);
    path.is_file().then_some(path)
}

/// Grok scans `~/.claude/settings.json` and `~/.cursor/hooks.json` for hooks
/// by default, and Canopy installs its own Claude and Cursor hooks in exactly
/// those files. Left alone, a grok session in a Canopy terminal runs
/// `canopy-hook --agent claude` (and `--agent cursor`) beside its native
/// `--agent grok` hooks, so its events are stamped as another CLI's and fire
/// twice. These are grok's documented per-vendor switches (`[compat.claude]
/// hooks` / `[compat.cursor] hooks`, env > config.toml > default); verified
/// with `grok inspect --json` on grok 1.0.46, where `=0` turns each Claude hook
/// to `compatibilityStatus: "disabled"`. Only hooks: grok already dedupes
/// Canopy's MCP server by name (its config.toml entry wins), and turning off
/// the MCP scan would also hide the user's other Claude servers from grok.
/// Scoped to Canopy's PTYs; no other CLI reads these keys.
const GROK_FOREIGN_HOOK_SWITCHES: &[(&str, &str)] = &[
    ("GROK_CLAUDE_HOOKS_ENABLED", "0"),
    ("GROK_CURSOR_HOOKS_ENABLED", "0"),
];

/// The grok compatibility switches to export, skipping any the caller or the
/// user's own environment already set — an explicit choice survives.
fn grok_foreign_hook_env(
    caller_set: impl Fn(&str) -> bool,
    inherited: impl Fn(&str) -> bool,
) -> Vec<(&'static str, &'static str)> {
    GROK_FOREIGN_HOOK_SWITCHES
        .iter()
        .copied()
        .filter(|(key, _)| !caller_set(key) && !inherited(key))
        .collect()
}

/// Env key the frontend sets on an omp task terminal (see projects.ts
/// `unattendedEnv`). Consumed here, never passed through to the shell.
const OMP_TASK_MARKER: &str = "CANOPY_OMP_TASK_OVERLAY";
/// A Claude Code tab's request for an IDE server (claude_ide.rs), consumed
/// like the omp marker above.
const CLAUDE_IDE_MARKER: &str = crate::claude_ide::LAUNCH_MARKER;

/// Canopy's omp task overlay, only when it is actually on disk.
fn canopy_omp_task_overlay(home: Option<&str>) -> Option<std::path::PathBuf> {
    let path = crate::agent_instructions::omp_task_overlay_path(home?);
    path.is_file().then_some(path)
}

// Mesh delivery uses the same bounded input queue as ordinary terminal input.
// Resolve and write through a retained Session so validation cannot race an ID
// being reassigned between the generation check and the actual enqueue.
impl canopy_core::terminals::Terminals for PtyManager {
    fn resolve(&self, id: u32) -> Result<canopy_core::terminals::TerminalTarget, String> {
        let session = self.get(id).ok_or_else(|| format!("no pty session {id}"))?;
        Ok(canopy_core::terminals::TerminalTarget {
            id,
            instance: instance_token().to_string(),
            generation: session.session_generation,
        })
    }

    fn write(
        &self,
        target: &canopy_core::terminals::TerminalTarget,
        data: &str,
    ) -> Result<(), String> {
        let session = self
            .get(target.id)
            .ok_or_else(|| format!("no pty session {}", target.id))?;
        if target.instance != instance_token() || target.generation != session.session_generation {
            return Err("terminal identity changed before mesh delivery".into());
        }
        session.enqueue_input(data.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn long_input_is_typed_in_paced_pieces_whole() {
        let short = b"hello\r";
        assert_eq!(super::paced_pieces(short), vec![&short[..]]);
        let pasted = [b"\x1b[200~".as_slice(), &[b'a'; 3000], b"\x1b[201~"].concat();
        assert_eq!(super::paced_pieces(&pasted).len(), 1);
        let text = "é".repeat(1500);
        let pieces = super::paced_pieces(text.as_bytes());
        assert!(pieces.len() > 1);
        assert!(pieces.iter().all(|p| p.len() <= super::PACE_BYTES));
        assert!(pieces.iter().all(|p| std::str::from_utf8(p).is_ok()));
        assert_eq!(pieces.concat(), text.as_bytes());
    }

    use super::*;

    #[test]
    fn binary_mouse_input_is_not_utf8_encoded() {
        assert_eq!(
            decode_binary_input("\u{1b}[M`\u{a3}\u{ff}").unwrap(),
            vec![27, 91, 77, 96, 163, 255]
        );
        assert!(decode_binary_input("界").is_err());
        assert!(decode_binary_input(&"x".repeat(32769)).is_err());
    }

    #[test]
    fn omp_task_overlay_is_named_only_once_it_exists() {
        let home = std::env::temp_dir().join(format!("canopy-omp-overlay-{}", std::process::id()));
        let home_text = home.to_string_lossy().to_string();
        assert_eq!(canopy_omp_task_overlay(Some(&home_text)), None);
        let path = crate::agent_instructions::install_omp_task_overlay(&home).unwrap();
        assert_eq!(
            canopy_omp_task_overlay(Some(&home_text)),
            Some(path.clone())
        );
        let body = std::fs::read_to_string(&path).unwrap();
        assert!(body.contains("bash: allow"));
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn generated_session_names_are_human_readable_and_unique() {
        let names = (1..=72)
            .map(|id| default_session_name_for_theme(id, "canopy"))
            .collect::<Vec<_>>();
        assert_eq!(names[0], "Ember");
        assert_eq!(names[24], "Ember 2");
        let unique = names.iter().collect::<std::collections::HashSet<_>>();
        assert_eq!(unique.len(), names.len());
    }

    #[test]
    fn every_session_name_theme_is_complete_and_globally_distinct() {
        let themes = [
            "canopy", "galaxy", "wizardry", "android", "apple", "retro", "tabletop", "cyber",
        ];
        let mut all = std::collections::HashSet::new();
        for theme in themes {
            let names = session_names(theme).unwrap();
            assert_eq!(names.len(), 24, "{theme}");
            for name in names {
                assert!(
                    all.insert(name.to_ascii_lowercase()),
                    "duplicate name: {name}"
                );
            }
        }
        assert!(session_names("unknown").is_none());
    }
    use std::time::Instant;

    #[test]
    fn rust_owns_monotonic_session_ids_and_generations() {
        let manager = PtyManager::default();
        assert_eq!(manager.allocate_session_identity().unwrap(), (1, 1));
        assert_eq!(manager.allocate_session_identity().unwrap(), (2, 2));
        assert_eq!(manager.renderer_generation.load(Ordering::SeqCst), 0);
        manager.register_renderer();
        assert_eq!(manager.allocate_session_identity().unwrap(), (3, 3));
    }

    #[test]
    fn aider_gets_canopy_context_without_overriding_user_context() {
        let home =
            std::env::temp_dir().join(format!("canopy-aider-context-{}", std::process::id()));
        let path = crate::agent_instructions::install_context(&home).unwrap();
        let home_text = home.to_string_lossy();

        assert_eq!(
            canopy_aider_context(false, false, Some(&home_text)),
            Some(path.clone())
        );
        assert_eq!(canopy_aider_context(true, false, Some(&home_text)), None);
        assert_eq!(canopy_aider_context(false, true, Some(&home_text)), None);

        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(home.join(".canopy")).unwrap();
        std::fs::remove_dir(home).unwrap();
    }

    #[test]
    fn grok_in_a_canopy_terminal_skips_canopys_claude_and_cursor_hooks() {
        let none = |_: &str| false;
        assert_eq!(
            grok_foreign_hook_env(none, none),
            vec![
                ("GROK_CLAUDE_HOOKS_ENABLED", "0"),
                ("GROK_CURSOR_HOOKS_ENABLED", "0")
            ]
        );
        // A value the caller passed, or the user exported, is theirs.
        assert_eq!(
            grok_foreign_hook_env(|k| k == "GROK_CLAUDE_HOOKS_ENABLED", none),
            vec![("GROK_CURSOR_HOOKS_ENABLED", "0")]
        );
        assert_eq!(
            grok_foreign_hook_env(none, |k| k == "GROK_CURSOR_HOOKS_ENABLED"),
            vec![("GROK_CLAUDE_HOOKS_ENABLED", "0")]
        );
    }

    #[test]
    fn interactive_pty_drops_only_inherited_no_color() {
        let mut inherited = CommandBuilder::new("ignored");
        inherited.env("NO_COLOR", "1");
        clear_inherited_no_color(&mut inherited, &[]);
        assert_eq!(inherited.get_env("NO_COLOR"), None);

        let mut explicit = CommandBuilder::new("ignored");
        explicit.env("NO_COLOR", "inherited");
        let extra = vec![("NO_COLOR".into(), "requested".into())];
        clear_inherited_no_color(&mut explicit, &extra);
        for (key, value) in extra {
            explicit.env(key, value);
        }
        assert_eq!(
            explicit.get_env("NO_COLOR"),
            Some(std::ffi::OsStr::new("requested"))
        );
    }

    #[test]
    fn pending_ack_ledger_is_bounded_and_keeps_the_oldest_latency() {
        let mut ledger = PendingAckLedger::default();
        for sent in 0..(PENDING_ACK_BATCHES_MAX as u64 + 40) {
            ledger.record(1, sent);
        }
        assert_eq!(ledger.len(), PENDING_ACK_BATCHES_MAX);
        assert_eq!(ledger.acknowledge(1, 1_000), Some(1_000));
        assert_eq!(ledger.len(), PENDING_ACK_BATCHES_MAX - 1);

        let remaining = PENDING_ACK_BATCHES_MAX + 39;
        assert_eq!(ledger.acknowledge(remaining, 1_000), Some(999));
        assert_eq!(ledger.len(), 0);
        assert_eq!(ledger.acknowledge(1, 1_000), None);
    }

    /// Poll a session's scrollback until it contains `needle` or we time out.
    fn wait_for(pm: &PtyManager, id: u32, needle: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some((_, _, snap, _)) = pm.attach(id) {
                if String::from_utf8_lossy(&snap).contains(needle) {
                    return true;
                }
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    // Regression: the whole output pipeline (spawn -> reader -> flusher ->
    // record_remote -> scrollback) must deliver a headless PTY's output, and a
    // headless PTY must not stall for lack of a WebView acker.
    #[test]
    fn spawn_headless_streams_output_and_does_not_stall() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(
                app.handle().clone(),
                Some("/tmp".into()),
                Some("echo REGRESS_MARKER".into()),
                None,
            )
            .expect("spawn");
        let seen = wait_for(&pm, id, "REGRESS_MARKER", Duration::from_secs(8));
        let _ = pm.kill(id);
        assert!(seen, "headless PTY output never reached the scrollback");
    }

    // A micro-task's PTY has no tab and no WebView channel, so the two things it
    // depends on are exactly these: the command runs with the env it was given
    // (CANOPY_MICRO_TASK is what marks the session one-shot), and its output is
    // readable afterwards from the session itself — that read is the only
    // transcript a task nobody watched ever gets.
    #[test]
    fn output_of_an_exited_session_is_still_readable() {
        // The order every one-shot consumer must use: wait for the process to
        // end, THEN read its output, because output is not complete until the
        // process is. Teardown removes the session before emitting pty:exit, so
        // that read used to land after the session was gone and return nothing
        // — a check or an install losing the output it ran for.
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let res = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec!["echo".into(), "REAPED_MARKER".into()])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn");

        // Wait for the session to actually leave the live map, which is the
        // state the bug needed: reading while it is still alive proves nothing.
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while pm.get(res.id).is_some() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(pm.get(res.id).is_none(), "session never exited");

        let tail = pm
            .scrollback_tail(res.id, 64 * 1024)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        assert!(
            tail.contains("REAPED_MARKER"),
            "output was lost when the session was reaped. tail: {tail:?}"
        );
    }

    #[test]
    fn argv_spawn_never_lets_the_shell_see_its_arguments() {
        // The property the whole RunSpec::Argv branch exists for. A package name
        // or version reaching this boundary may contain anything; as an argument
        // it is inert, and as shell text `$HOME; whoami` would expand and then
        // run a second command. Asserting the LITERAL comes back is the only way
        // to tell those two apart from the outside.
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let hostile = "$HOME; whoami && echo pwned | tee /tmp/x";
        let res = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec![
                    "echo".into(),
                    format!("ARGV_{hostile}"),
                ])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn");
        // `echo` exits immediately, so read after it has gone rather than
        // racing it — the retained output above is what makes that possible.
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while pm.get(res.id).is_some() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        let tail = pm
            .scrollback_tail(res.id, 64 * 1024)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let _ = pm.kill(res.id);
        // Exact equality, not `contains`. The hostile string necessarily
        // includes the word a shell would have printed, so "does pwned appear"
        // cannot distinguish the literal from an execution — it appears either
        // way. What DOES distinguish them is that a shell would have produced
        // MORE than this: `whoami`'s output, or a second echo. One line, equal
        // to the argument as written, is the whole property.
        assert_eq!(
            tail.trim_end_matches(['\r', '\n']),
            format!("ARGV_{hostile}"),
            "argv did not reach the process as one literal argument"
        );
    }

    #[test]
    fn an_argv_run_is_given_the_user_s_own_path() {
        // A shell run inherits the user's PATH because `-l` rebuilds it. An
        // argv run has no shell to do that, so without this it runs on the
        // app's PATH — `/usr/bin:/bin:/usr/sbin:/sbin` for a GUI launch, which
        // has no `pnpm`, `node` or `cargo` on it. Every managed setup/serve
        // command the survey configures is argv, so the whole of Build failed
        // to start on a machine where the same commands worked in a terminal.
        //
        // Asserted against the child's real environment rather than the
        // builder's: `printenv` is on the minimal PATH either way, so it runs
        // whether or not the fix is present and reports what actually reached
        // the process.
        let Some(expected) = crate::procenv::child_path() else {
            return; // no login shell to ask — nothing is claimed
        };
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let res = pm
            .spawn(
                app.handle().clone(),
                200,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec!["printenv".into(), "PATH".into()])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn");
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while pm.get(res.id).is_some() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        let tail = pm
            .scrollback_tail(res.id, 256 * 1024)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let _ = pm.kill(res.id);
        assert_eq!(
            tail.replace(['\r', '\n'], ""),
            expected,
            "the argv child did not run on the login PATH"
        );
    }

    #[test]
    fn argv_spawn_refuses_a_nameless_program() {
        // Goes through the real branch rather than re-checking the condition:
        // an assertion that restates the implementation proves only that it was
        // copied correctly.
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        for argv in [Vec::<String>::new(), vec!["".into()]] {
            let result = pm.spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(argv.clone())),
                SessionKind::Detached,
                None,
                None,
                None,
            );
            if let Ok(res) = result {
                let _ = pm.kill(res.id);
                panic!("argv {argv:?} spawned a process instead of being refused");
            }
        }
    }

    #[test]
    fn detached_spawn_carries_env_and_its_output_is_readable() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let res = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                // Prints, then stays up — an agent's shape, and the state the
                // tail is read in: a session that has exited is already gone
                // from the manager, scrollback and all.
                Some(RunSpec::Shell(
                    "echo DETACHED_$CANOPY_MICRO_TASK; sleep 20".into(),
                )),
                SessionKind::Detached,
                None,
                Some(vec![("CANOPY_MICRO_TASK".into(), "1".into())]),
                None,
            )
            .expect("spawn");
        let seen = wait_for(&pm, res.id, "DETACHED_1", Duration::from_secs(8));
        let tail = pm
            .scrollback_tail(res.id, 64 * 1024)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let _ = pm.kill(res.id);
        assert!(
            seen,
            "detached PTY never ran its command with the given env"
        );
        assert!(tail.contains("DETACHED_1"), "tail was: {tail}");
    }

    #[test]
    fn a_claude_tab_gets_its_ide_server_in_env_and_lock_and_loses_both_on_exit() {
        use tauri::Manager;
        struct Quiet;
        impl crate::claude_ide::IdeUi for Quiet {
            fn emit(&self, _: crate::claude_ide::UiEvent) {}
        }
        let app = tauri::test::mock_app();
        app.manage(crate::claude_ide::ClaudeIde::new(std::sync::Arc::new(
            Quiet,
        )));
        let config = std::env::temp_dir().join(format!("canopy-pty-ide-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&config);
        // This test asserts what a PTY inherits when no desktop tab owns it, so
        // it must not inherit these from the session running the tests (Claude
        // inside Canopy sets both).
        std::env::remove_var("CLAUDE_CODE_SSE_PORT");
        std::env::remove_var("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL");
        let env = |root: &str| {
            Some(vec![
                (
                    "CLAUDE_CONFIG_DIR".to_string(),
                    config.to_string_lossy().to_string(),
                ),
                (CLAUDE_IDE_MARKER.to_string(), root.to_string()),
            ])
        };
        let probe = "echo \"IDE=${CLAUDE_CODE_SSE_PORT:-none}:${CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL:-none}:${CANOPY_CLAUDE_IDE:-unset}:END\"; sleep 20";
        let pm = PtyManager::default();
        let renderer = pm.register_renderer();
        let desktop = pm
            .spawn_bound(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Shell(probe.into())),
                SessionKind::Desktop,
                Some(DesktopSink {
                    renderer_generation: renderer.generation,
                    channel: Channel::new(|_| Ok(())),
                }),
                env("/w/app"),
                None,
                None,
                None,
            )
            .expect("desktop spawn");
        assert!(wait_for(&pm, desktop.id, ":END", Duration::from_secs(8)));
        let tail = String::from_utf8_lossy(&pm.scrollback_tail(desktop.id, 64 * 1024).unwrap())
            .into_owned();
        let line = tail
            .lines()
            .find(|l| l.starts_with("IDE="))
            .expect("probe line")
            .to_string();
        let port: u16 = line["IDE=".len()..]
            .split(':')
            .next()
            .unwrap()
            .parse()
            .expect("a port");
        // The marker is consumed; the child sees only the CLI's variables.
        assert!(line.ends_with(":1:unset:END"), "{line}");
        // The lock is in the PTY's own CLAUDE_CONFIG_DIR, naming the component.
        let lock_path = config.join("ide").join(format!("{port}.lock"));
        let lock: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&lock_path).unwrap()).unwrap();
        assert_eq!(lock["workspaceFolders"], serde_json::json!(["/w/app"]));
        assert_eq!(lock["pid"], std::process::id());

        // A PTY no desktop tab owns gets nothing, marker or not.
        let detached = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Shell(probe.into())),
                SessionKind::Detached,
                None,
                env("/w/app"),
                None,
            )
            .expect("detached spawn");
        assert!(wait_for(&pm, detached.id, ":END", Duration::from_secs(8)));
        let tail = String::from_utf8_lossy(&pm.scrollback_tail(detached.id, 64 * 1024).unwrap())
            .into_owned();
        assert!(tail.contains("IDE=none:none:unset:END"), "{tail}");
        assert_eq!(std::fs::read_dir(config.join("ide")).unwrap().count(), 1);

        let _ = pm.kill(detached.id);
        let _ = pm.kill(desktop.id);
        let deadline = Instant::now() + Duration::from_secs(10);
        while lock_path.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!lock_path.exists(), "the lock must go with the terminal");
        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn reserved_task_identity_overrides_caller_env() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let res = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Shell(
                    "echo TASK_${CANOPY_RUN_ID}_${CANOPY_ATTEMPT_ID}; sleep 20".into(),
                )),
                SessionKind::Detached,
                None,
                Some(vec![
                    ("CANOPY_RUN_ID".into(), "invented".into()),
                    ("CANOPY_ATTEMPT_ID".into(), "invented".into()),
                ]),
                Some(crate::tasks::AttemptBinding {
                    run_id: "run_reserved".into(),
                    attempt_id: "attempt_reserved".into(),
                }),
            )
            .expect("spawn");
        let seen = wait_for(
            &pm,
            res.id,
            "TASK_run_reserved_attempt_reserved",
            Duration::from_secs(8),
        );
        let _ = pm.kill(res.id);
        assert!(seen, "the reserved identity did not win over caller env");
    }

    // The question detaching a micro-task raises: an agent nobody is watching
    // may run for an hour and print megabytes, and it must not stall or die for
    // want of a viewer. A WebView-backed PTY applies backpressure and stops
    // reading once DEFAULT_HIGH_WATER (2MB) is outstanding and unacked; a
    // detached one has no acker, so that path must stay switched off for the
    // whole life of the run — not just at the start.
    //
    // Long by nature (a minute of real output), so it is not in the default run.
    // `cargo test -- --ignored detached_long_run` when the spawn path changes.
    #[test]
    #[ignore = "takes ~70s: a minute of real PTY output"]
    fn detached_long_run_keeps_streaming_past_the_high_water_mark() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        // ~8KB every 100ms — past 2MB outstanding inside half a minute, which
        // is where a backpressured PTY would go quiet and the agent would wedge.
        let res = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Shell(
                    "i=0; while [ $i -lt 600 ]; do i=$((i+1)); \
                     printf 'LINE_%s_%s\\n' $i \"$(head -c 8000 < /dev/zero | tr '\\0' 'x')\"; \
                     sleep 0.1; done"
                        .into(),
                )),
                SessionKind::Detached,
                None,
                Some(vec![("CANOPY_MICRO_TASK".into(), "1".into())]),
                None,
            )
            .expect("spawn");

        // Marker N is printed at roughly N/10 seconds in. Each wait starts from
        // now, so a stall anywhere along the way fails the step it stalled in
        // rather than being absorbed by an earlier one's slack.
        for (marker, secs) in [("LINE_50_", 15), ("LINE_250_", 30), ("LINE_550_", 40)] {
            assert!(
                wait_for(&pm, res.id, marker, Duration::from_secs(secs)),
                "detached PTY stopped producing output before {marker} \
                 (~{} bytes in)",
                marker.trim_start_matches("LINE_").trim_end_matches('_'),
            );
        }
        // Still readable at the end: this is what a finished task's transcript
        // is built from, and the ring keeps the tail rather than the head.
        let tail = pm
            .scrollback_tail(res.id, 8 * 1024)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let _ = pm.kill(res.id);
        assert!(
            tail.contains("LINE_5"),
            "the tail should be recent output, got {} bytes",
            tail.len(),
        );
    }

    // Regression: input written to a PTY reaches the child (the desktop + remote
    // both drive input through PtyManager::write).
    #[test]
    fn write_reaches_the_child() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        thread::sleep(Duration::from_millis(400)); // let the shell come up
        pm.write(id, "echo WRITE_MARKER\r").expect("write");
        let seen = wait_for(&pm, id, "WRITE_MARKER", Duration::from_secs(8));
        let _ = pm.kill(id);
        assert!(seen, "written command output never appeared");
    }

    // Regression (hang, not crash): a child that has stopped reading its stdin
    // must not block the caller. `pty_write` is a synchronous Tauri command, so
    // the caller is the main/IPC thread — a blocking write to the master there
    // froze the whole app until the child read or died. Writes must return
    // promptly and eventually refuse, never sleep in the kernel.
    #[test]
    fn write_does_not_block_on_a_child_that_never_reads() {
        let app = tauri::test::mock_app();
        let pm = Arc::new(PtyManager::default());
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        thread::sleep(Duration::from_millis(400)); // let the shell come up

        // Foreground a process that reads nothing, with the tty in raw mode —
        // the state every agent CLI puts it in, and the one that matters: a
        // canonical-mode tty discards overflowing input, but a raw one applies
        // backpressure, so from here the buffer fills within about a kilobyte
        // and every further byte would block the writer.
        pm.write(id, "stty raw -echo; sleep 30\r").expect("write");
        thread::sleep(Duration::from_millis(400));

        // Off this thread, so a write that does block fails the test instead of
        // hanging it — and so the kill below can unwedge it either way.
        let (tx, rx) = std::sync::mpsc::channel();
        {
            let pm = pm.clone();
            thread::spawn(move || {
                let blob = "x".repeat(256 * 1024);
                // Ten times the queue bound: a session that keeps accepting this
                // is buffering without limit.
                for _ in 0..40 {
                    if pm.write(id, &blob).is_err() {
                        let _ = tx.send(true);
                        return;
                    }
                }
                let _ = tx.send(false);
            });
        }
        let outcome = rx.recv_timeout(Duration::from_secs(10));
        let _ = pm.kill(id);
        match outcome {
            Ok(true) => {}
            Ok(false) => panic!("queue grew without bound instead of refusing input"),
            Err(_) => panic!("pty write blocked — it is writing on the caller's thread"),
        }
    }

    // A fresh attach replays the scrollback so a late viewer sees prior output.
    #[test]
    fn attach_snapshot_carries_prior_output() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(
                app.handle().clone(),
                Some("/tmp".into()),
                Some("echo SNAPSHOT_MARKER".into()),
                None,
            )
            .expect("spawn");
        assert!(
            wait_for(&pm, id, "SNAPSHOT_MARKER", Duration::from_secs(8)),
            "no output"
        );
        // A brand-new attach (as pty_attach does) must still see it via snapshot.
        let (_c, _r, snap, _rx) = pm.attach(id).expect("attach");
        let _ = pm.kill(id);
        assert!(String::from_utf8_lossy(&snap).contains("SNAPSHOT_MARKER"));
    }

    #[test]
    fn renderer_replacement_preserves_process_and_scopes_acks_to_the_new_stream() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let first = pm.register_renderer();
        let first_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let first_sink = {
            let bytes = first_bytes.clone();
            Channel::new(move |body| {
                if let InvokeResponseBody::Raw(chunk) = body {
                    bytes.lock().unwrap().extend(chunk);
                }
                Ok(())
            })
        };
        let spawned = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                Some(64 * 1024),
                None,
                SessionKind::Desktop,
                Some(DesktopSink {
                    renderer_generation: first.generation,
                    channel: first_sink,
                }),
                None,
                None,
            )
            .expect("desktop spawn");
        pm.write(spawned.id, "echo BEFORE_RELOAD\r")
            .expect("initial write");
        assert!(wait_for(
            &pm,
            spawned.id,
            "BEFORE_RELOAD",
            Duration::from_secs(8),
        ));
        let old_stream = spawned.generation.expect("desktop generation");

        let second = pm.register_renderer();
        let session = pm.get(spawned.id).expect("PTY survives renderer");
        assert!(session.desktop.lock().unwrap().is_none());
        assert_eq!(second.sessions.len(), 1);
        assert_eq!(second.sessions[0].kind, SessionKind::Desktop);

        // With no page attached, output still drains into the bounded native
        // ring instead of blocking at the old renderer's unacked window.
        pm.write(spawned.id, "echo AFTER_RELOAD\r")
            .expect("write after renderer loss");
        assert!(wait_for(
            &pm,
            spawned.id,
            "AFTER_RELOAD",
            Duration::from_secs(8),
        ));

        let attached = pm
            .attach_desktop(spawned.id, second.generation, None)
            .expect("replacement attach");
        let replacement = pm
            .read_desktop(spawned.id, second.generation, attached.generation)
            .expect("read replacement stream")
            .expect("replacement replay");
        assert!(
            String::from_utf8_lossy(&replacement.bytes).contains("AFTER_RELOAD"),
            "replacement replay was not delivered"
        );
        let before = session.desktop_outstanding();
        assert!(
            before > 0,
            "snapshot should await the replacement page's ack"
        );

        session.acknowledge(first.generation, old_stream, usize::MAX);
        assert_eq!(
            session.desktop_outstanding(),
            before,
            "stale page released the replacement page's backpressure"
        );
        session.acknowledge(second.generation, attached.generation, usize::MAX);
        assert_eq!(session.desktop_outstanding(), 0);

        // A second reload invalidates even a late attach attempt from page two.
        let third = pm.register_renderer();
        let stale = pm.attach_desktop(spawned.id, second.generation, None);
        assert!(stale.is_err());
        assert!(pm
            .attach_desktop(spawned.id, third.generation, None)
            .is_ok());
        let _ = pm.kill(spawned.id);
    }

    #[test]
    fn native_reload_defers_until_channel_delivery_finishes() {
        let pm = PtyManager::default();
        let first = pm.register_renderer();
        let delivery = pm.desktop_delivery_gate.read().unwrap();
        assert!(
            pm.reload_renderer(|| ()).is_err(),
            "renderer reload waited on a delivery and could deadlock WebKit's UI thread"
        );
        assert_eq!(
            pm.renderer_generation.load(Ordering::SeqCst),
            first.generation,
            "a deferred reload invalidated the current renderer"
        );
        drop(delivery);
        assert!(pm.reload_renderer(|| ()).is_ok());
        assert!(pm.register_renderer().generation > first.generation);
    }

    #[test]
    fn renderer_replacement_preserves_run_presentation() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let renderer = pm.register_renderer();
        let spawned = pm
            .spawn_bound(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Shell("sleep 20".into())),
                SessionKind::Desktop,
                Some(DesktopSink {
                    renderer_generation: renderer.generation,
                    channel: Channel::new(|_| Ok(())),
                }),
                None,
                None,
                None,
                Some("dev".into()),
            )
            .expect("run spawn");

        let summary = pm
            .register_renderer()
            .sessions
            .into_iter()
            .find(|session| session.id == spawned.id)
            .expect("surviving run");
        assert!(summary.run);
        assert_eq!(summary.command.as_deref(), Some("sleep 20"));
        assert_eq!(summary.run_command_id.as_deref(), Some("dev"));
        let _ = pm.kill(spawned.id);
    }

    #[test]
    fn repeated_reload_navigation_and_failed_startup_keep_one_live_pty_identity() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let first = pm.register_renderer();
        let spawned = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                Some(64 * 1024),
                None,
                SessionKind::Desktop,
                Some(DesktopSink {
                    renderer_generation: first.generation,
                    channel: Channel::new(|_| Ok(())),
                }),
                None,
                None,
            )
            .expect("desktop spawn");
        let original_pid = spawned.pid;
        let original_session_generation = spawned.session_generation;

        // Each registration represents a reload/navigation. Most intentionally
        // never attach, which is the renderer-startup-failure shape. Adjacent
        // registrations cover the double-reload race without real-time sleeps.
        let mut latest = first;
        for _ in 0..512 {
            latest = pm.register_renderer();
            let session = pm.get(spawned.id).expect("PTY survives every replacement");
            assert_eq!(session.pid, original_pid);
            assert_eq!(session.session_generation, original_session_generation);
            assert!(session.desktop.lock().unwrap().is_none());
            assert_eq!(latest.sessions.len(), 1);
            assert_eq!(latest.sessions[0].id, spawned.id);
            assert_eq!(
                latest.sessions[0].session_generation,
                original_session_generation
            );
        }

        pm.write(spawned.id, "echo REPLACEMENT_STRESS_MARKER\r")
            .expect("write while every renderer is detached");
        assert!(wait_for(
            &pm,
            spawned.id,
            "REPLACEMENT_STRESS_MARKER",
            Duration::from_secs(8),
        ));
        let attached = pm
            .attach_desktop(spawned.id, latest.generation, None)
            .expect("latest renderer reattaches");
        let replay = pm
            .read_desktop(spawned.id, latest.generation, attached.generation)
            .expect("read latest renderer stream")
            .expect("replacement stress replay");
        assert!(
            String::from_utf8_lossy(&replay.bytes).contains("REPLACEMENT_STRESS_MARKER"),
            "replacement stress replay was not delivered"
        );
        assert!(pm.get(spawned.id).is_some());
        let _ = pm.kill(spawned.id);
    }

    #[test]
    fn renderer_replacement_does_not_touch_remote_or_detached_sessions() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        pm.register_renderer();
        let remote = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("remote spawn");
        let detached = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                None,
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("detached spawn")
            .id;

        let replacement = pm.register_renderer();
        assert!(pm.get(remote).is_some());
        assert!(pm.get(detached).is_some());
        assert_eq!(
            replacement
                .sessions
                .iter()
                .find(|summary| summary.id == remote)
                .map(|summary| summary.kind),
            Some(SessionKind::Remote),
        );
        assert_eq!(
            replacement
                .sessions
                .iter()
                .find(|summary| summary.id == detached)
                .map(|summary| summary.kind),
            Some(SessionKind::Detached),
        );

        pm.write(remote, "echo REMOTE_AFTER_RELOAD\r").unwrap();
        pm.write(detached, "echo DETACHED_AFTER_RELOAD\r").unwrap();
        assert!(wait_for(
            &pm,
            remote,
            "REMOTE_AFTER_RELOAD",
            Duration::from_secs(8),
        ));
        assert!(wait_for(
            &pm,
            detached,
            "DETACHED_AFTER_RELOAD",
            Duration::from_secs(8),
        ));
        let _ = pm.kill(remote);
        let _ = pm.kill(detached);
    }

    #[test]
    fn truncated_replay_is_bounded_and_explicit() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        let session = pm.get(id).unwrap();
        session.record_remote(&vec![b'x'; SCROLLBACK_CAP + 37]);
        let registration = pm.register_renderer();
        let summary = registration
            .sessions
            .iter()
            .find(|summary| summary.id == id)
            .unwrap();
        assert!(summary.replay_start >= 37);
        assert_eq!(
            summary.replay_end - summary.replay_start,
            SCROLLBACK_CAP as u64
        );

        let attached = pm
            .attach_desktop(id, registration.generation, None)
            .expect("attach");
        let replay = pm
            .read_desktop(id, registration.generation, attached.generation)
            .expect("read replay")
            .expect("truncated replay");
        assert!(replay.gap);
        assert_eq!(replay.bytes.len(), SCROLLBACK_CAP);
        let _ = pm.kill(id);
    }

    #[test]
    fn evicted_tui_modes_are_restored_on_gapped_desktop_and_remote_attach() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec!["sleep".into(), "20".into()])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn")
            .id;
        let session = pm.get(id).unwrap();
        {
            session.scrollback.lock().unwrap().clear();
            *session.evicted_modes.lock().unwrap() = modes::TerminalModeTracker::new();
            session.output_bytes.store(0, Ordering::Relaxed);
            session.dropped_output_bytes.store(0, Ordering::Relaxed);
        }
        // Codex-style alternate screen + SGR mouse capture emitted at startup.
        session.record_remote(
            b"\x1b[?2004h\x1b[>7u\x1b[?1004h\x1b[?1049h\x1b[>7u\x1b[?1007l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h",
        );
        // Flood past SCROLLBACK_CAP so the startup mode sequences are evicted.
        session.record_remote(&vec![b'x'; SCROLLBACK_CAP + 64]);

        let expected =
            b"\x1b[>7u\x1b[?1049h\x1b[>7u\x1b[?1007l\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?1004h";
        let registration = pm.register_renderer();
        let attached = pm
            .attach_desktop(id, registration.generation, None)
            .expect("attach");
        let replay = pm
            .read_desktop(id, registration.generation, attached.generation)
            .expect("read replay")
            .expect("truncated replay");
        assert!(replay.gap);
        assert_eq!(replay.end, Some(attached.replay_end));
        assert!(
            replay.bytes.starts_with(expected),
            "gapped desktop replay must restore evicted TUI modes"
        );
        assert_eq!(replay.bytes.len(), expected.len() + SCROLLBACK_CAP);

        let (_, _, remote_snapshot, _) = pm.attach(id).expect("remote attach");
        assert!(
            remote_snapshot.starts_with(expected),
            "remote snapshot must restore evicted TUI modes"
        );
        let _ = pm.kill(id);
    }

    #[test]
    fn output_larger_than_the_old_replay_cap_is_preserved() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        let session = pm.get(id).unwrap();
        session.record_remote(&vec![b'x'; 512 * 1024]);
        let summary = pm
            .register_renderer()
            .sessions
            .into_iter()
            .find(|summary| summary.id == id)
            .unwrap();
        assert_eq!(summary.replay_start, 0);
        assert_eq!(summary.replay_end, 512 * 1024);
        assert_eq!(session.dropped_output_bytes.load(Ordering::Relaxed), 0);
        let _ = pm.kill(id);
    }

    #[test]
    fn reattach_cursor_replays_only_bytes_received_while_hidden() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec!["sleep".into(), "20".into()])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn")
            .id;
        let session = pm.get(id).unwrap();
        // Isolate the cursor contract from shell startup noise.
        {
            session.scrollback.lock().unwrap().clear();
            session.output_bytes.store(0, Ordering::Relaxed);
            session.dropped_output_bytes.store(0, Ordering::Relaxed);
        }
        session.record_remote(b"before-hidden-after");
        let registration = pm.register_renderer();
        let attached = pm
            .attach_desktop(id, registration.generation, Some(14))
            .expect("incremental attach");
        let replay = pm
            .read_desktop(id, registration.generation, attached.generation)
            .expect("read incremental replay")
            .expect("incremental replay");
        assert!(!replay.gap);
        assert_eq!(replay.start, 14);
        assert_eq!(replay.bytes, b"after");
        let _ = pm.kill(id);
    }

    #[test]
    fn attach_snapshot_and_live_boundary_has_no_gap_or_overlap() {
        use std::sync::Barrier;

        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                None,
                None,
                Some(RunSpec::Argv(vec!["sleep".into(), "20".into()])),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn")
            .id;
        let session = pm.get(id).unwrap();
        {
            session.scrollback.lock().unwrap().clear();
            session.output_bytes.store(0, Ordering::Relaxed);
            session.dropped_output_bytes.store(0, Ordering::Relaxed);
        }
        session.record_remote(b"seed");
        let registration = pm.register_renderer();
        let barrier = Arc::new(Barrier::new(2));
        let producer_session = session.clone();
        let producer_barrier = barrier.clone();
        let producer = thread::spawn(move || {
            producer_barrier.wait();
            for value in 0_u32..500 {
                producer_session.record_and_send_desktop(value.to_le_bytes().to_vec());
            }
        });
        barrier.wait();
        let attached = pm
            .attach_desktop(id, registration.generation, None)
            .expect("attach at producer boundary");
        producer.join().unwrap();

        let mut expected = b"seed".to_vec();
        for value in 0_u32..500 {
            expected.extend_from_slice(&value.to_le_bytes());
        }
        let mut actual = Vec::new();
        let mut cursor = 0_u64;
        while let Some(frame) = pm
            .read_desktop(id, registration.generation, attached.generation)
            .expect("read boundary frame")
        {
            assert_eq!(
                frame.start, cursor,
                "frame range overlapped or skipped output"
            );
            actual.extend_from_slice(&frame.bytes);
            cursor += frame.bytes.len() as u64;
        }
        assert_eq!(actual, expected);
        let _ = pm.kill(id);
    }

    #[cfg(unix)]
    #[test]
    fn core_mesh_delivery_reaches_a_real_pty_and_rejects_stale_targets() {
        use canopy_core::terminals::{PendingDelivery, Terminals};
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let command = r#"stty -echo; printf 'MESH_READY\n'; read line; printf 'MESH_ACCEPTED:%s\n' "$line"; sleep 2"#;
        let id = pm
            .spawn(
                app.handle().clone(),
                120,
                40,
                Some("/tmp".into()),
                Some("/bin/sh".into()),
                None,
                Some(RunSpec::Shell(command.into())),
                SessionKind::Detached,
                None,
                None,
                None,
            )
            .expect("spawn")
            .id;
        let ready = wait_for(&pm, id, "MESH_READY", Duration::from_secs(8));
        if !ready {
            let _ = pm.kill(id);
        }
        assert!(ready, "test child did not start");
        let mesh = canopy_core::mesh::MeshStore::with_events(
            None,
            Arc::new(canopy_core::events::NoopEventSink),
        );
        let mut stale = Terminals::resolve(&pm, id).unwrap();
        stale.generation += 1;
        assert!(Terminals::write(&pm, &stale, "WRONG").is_err());
        stale = Terminals::resolve(&pm, id).unwrap();
        stale.instance = "previous-service".into();
        assert!(Terminals::write(&pm, &stale, "WRONG").is_err());
        let pending =
            PendingDelivery::begin(&pm, id, "/tmp".into(), "m1".into(), "hello-from-core").unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let receipt = runtime.block_on(pending.finish(tokio::time::sleep, &pm, &mesh));
        let seen = wait_for(
            &pm,
            id,
            "MESH_ACCEPTED:hello-from-core",
            Duration::from_secs(8),
        );
        let _ = pm.kill(id);
        assert!(receipt.submitted);
        assert!(seen, "core delivery never reached the real child process");
    }

    fn at_prompt(pm: &PtyManager, id: u32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if !pm.foreground_running(id) {
                return true;
            }
            thread::sleep(Duration::from_millis(25));
        }
        false
    }

    fn running_job(pm: &PtyManager, id: u32, command: &str) {
        thread::sleep(Duration::from_millis(600));
        pm.write(id, &format!("{command}\r")).expect("type");
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline && !pm.foreground_running(id) {
            thread::sleep(Duration::from_millis(25));
        }
        assert!(pm.foreground_running(id), "the job never took the terminal");
    }

    // The account handover relies on this: only the agent goes, the shell and
    // the tab it belongs to stay, and the proof holds for a job that refuses.
    #[test]
    fn stopping_the_foreground_job_keeps_the_shell() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        running_job(&pm, id, "sleep 60");
        pm.stop_foreground(id).expect("stop");
        assert!(!pm.foreground_running(id));
        assert!(pm.get(id).is_some(), "the shell went with the job");
        running_job(&pm, id, "sh -c 'trap \"\" TERM; sleep 60'");
        pm.stop_foreground(id).expect("forced stop");
        assert!(at_prompt(&pm, id));
        assert!(pm.get(id).is_some(), "the shell went with a stubborn job");
        running_job(&pm, id, "sleep 60");
        pm.stop_foreground(id)
            .expect("the terminal is still usable");
        let _ = pm.kill(id);
    }

    // The whole move, in a real shell: the relaunch lands in the same terminal
    // with the new account's environment and in the requested directory.
    #[test]
    fn a_relaunch_in_the_same_shell_gets_the_new_account() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let dir = std::env::temp_dir().join(format!("canopy-handover-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = std::fs::canonicalize(dir).unwrap();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        running_job(&pm, id, "export CANOPY_OLD=a; sleep 60");
        pm.stop_foreground(id).expect("stop");
        pm.write(
            id,
            &format!(
                "\x15 cd '{}' && export CANOPY_NEW='b' && unset CANOPY_OLD && sh -c 'echo \"[$CANOPY_NEW][$CANOPY_OLD]$PWD\" > seen; sleep 60'\r",
                dir.display()
            ),
        )
        .expect("write");
        let seen = dir.join("seen");
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline && !seen.exists() {
            thread::sleep(Duration::from_millis(25));
        }
        let text = std::fs::read_to_string(&seen).expect("the relaunch never ran");
        assert_eq!(text.trim(), format!("[b][]{}", dir.display()));
        assert!(pm.foreground_running(id));
        let _ = pm.kill(id);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stopping_an_idle_shell_is_a_no_op() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        thread::sleep(Duration::from_millis(600));
        pm.stop_foreground(id).expect("stop");
        assert!(pm.get(id).is_some());
        let _ = pm.kill(id);
    }

    // Regression: kill tears the session down (no leaked child / map entry).
    #[test]
    fn kill_removes_the_session() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        assert!(pm.get(id).is_some());
        pm.kill(id).expect("kill");
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline && pm.get(id).is_some() {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(pm.get(id).is_none(), "session not removed after kill");
    }

    #[test]
    fn kill_marks_exit_requested_before_teardown_thread_runs() {
        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        let id = pm
            .spawn_headless(app.handle().clone(), Some("/tmp".into()), None, None)
            .expect("spawn");
        let session = pm.get(id).expect("session");
        pm.kill(id).expect("kill");
        assert!(session.shutdown.load(Ordering::SeqCst));
    }

    #[cfg(unix)]
    #[test]
    fn adopt_from_restores_identity_and_history_without_a_fresh_output_stamp() {
        use crate::pty_hosted::tests::{command, meta_for, InProcessHost};
        let host = InProcessHost::start("adoptmgr");
        let (child, master) = crate::pty_hosted::spawn(
            &host.client,
            &command("trap 'echo got-winch' WINCH; echo before-quit; while :; do sleep 0.1; done"),
            80,
            24,
            Some(meta_for(41, 9, "desktop", "inst-t")),
        )
        .expect("hosted spawn");
        let wait = |f: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while std::time::Instant::now() < deadline && !f() {
                thread::sleep(Duration::from_millis(50));
            }
            f()
        };
        assert!(wait(&|| host.client.list().unwrap()[0].end > 0));
        // The app quits: the connection drops, which only detaches.
        drop(master);
        drop(child);
        assert!(wait(
            &|| host.client.list().unwrap()[0].attached == Some(false)
        ));

        let app = tauri::test::mock_app();
        let pm = PtyManager::default();
        assert_eq!(
            pm.adopt_from(app.handle().clone(), &host.client, "inst-t"),
            1
        );

        let session = pm.get(41).expect("adopted under its original id");
        assert_eq!(session.session_generation, 9);
        assert_eq!(session.pid, host.client.list().unwrap()[0].pid);
        // History is in the ring but is not "the agent just spoke".
        assert_eq!(session.quiet_ms(now_ms()), None);
        assert!(session.output_bytes() >= "before-quit".len() as u64);
        assert!(String::from_utf8_lossy(
            &session
                .scrollback
                .lock()
                .unwrap()
                .iter()
                .copied()
                .collect::<Vec<u8>>()
        )
        .contains("before-quit"));
        // A resize to the size it already has sends no SIGWINCH, so adoption
        // nudges one row and back; the program's own handler proves it ran.
        assert!(wait(&|| {
            String::from_utf8_lossy(
                &session
                    .scrollback
                    .lock()
                    .unwrap()
                    .iter()
                    .copied()
                    .collect::<Vec<u8>>(),
            )
            .contains("got-winch")
        }));
        // The repaint the nudge provoked is not the agent speaking.
        assert_eq!(session.quiet_ms(now_ms()), None);
        // Quitting leaves an adopted terminal running in the host.
        let report = pm.kill_all();
        assert_eq!(report.requested, 0);
        assert!(host.client.list().unwrap()[0].exited.is_none());
        assert!(!session.shutdown.load(Ordering::SeqCst));
        // The next terminal lands above the adopted ones.
        let (id, generation) = pm.allocate_session_identity().unwrap();
        assert!(id > 41 && generation > 9, "{id} {generation}");
        // A second pass finds nothing free: the session is now attached.
        assert_eq!(
            pm.adopt_from(app.handle().clone(), &host.client, "inst-t"),
            0
        );
        // "Quit and Stop All" stops it in the host as well.
        pm.stop_all_on_quit();
        let report = pm.kill_all_on_exit();
        assert_eq!(report.requested, 1);
        assert!(session.shutdown.load(Ordering::SeqCst));
        assert!(wait(&|| host
            .client
            .list()
            .unwrap()
            .iter()
            .all(|s| s.exited.is_some())));
    }

    /// The agent in an adopted terminal still holds the token the previous
    /// launch minted. Adoption must make this launch's bridge accept it under
    /// the same identity, spawn-tree position included.
    #[cfg(unix)]
    #[test]
    fn adopt_from_gives_the_held_bridge_token_back_its_identity() {
        use crate::pty_hosted::tests::{command, InProcessHost};
        use tauri::Manager;
        let instance = instance_token().to_string();
        let token = "f".repeat(32);
        let key = crate::adoption_seal::key().unwrap();
        // As a spawn while a delegation is pending seals it, then as the
        // reseal after binding writes it: depth 2 under pty 17.
        let mut sealed = crate::pty_hosted::HostedMeta {
            v: 1,
            id: 52,
            generation: 4,
            kind: "desktop".into(),
            cwd: "/tmp".into(),
            instance: instance.clone(),
            bridge: Some(crate::context::verifier(&token)),
            ..Default::default()
        };
        crate::pty_hosted::seal_for_spawn(&mut sealed, &key, true);
        let meta = serde_json::to_string(&sealed).unwrap();
        let host = InProcessHost::start("adoptctx");
        let (child, master) = crate::pty_hosted::spawn(
            &host.client,
            &command("while :; do sleep 0.1; done"),
            80,
            24,
            Some(meta),
        )
        .expect("hosted spawn");
        // The reseal after binding, bound to the host's own id for the session.
        let host_id = host.client.list().unwrap()[0].id;
        sealed.depth = Some(2);
        sealed.parent = Some(17);
        sealed.host = Some(host_id);
        sealed.seal = Some(crate::adoption_seal::seal(&key, &sealed));
        host.client
            .set_meta(host_id, Some(serde_json::to_string(&sealed).unwrap()))
            .unwrap();
        drop(master);
        drop(child);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline
            && host.client.list().unwrap()[0].attached != Some(false)
        {
            thread::sleep(Duration::from_millis(50));
        }

        let app = tauri::test::mock_app();
        app.manage(crate::context::ContextBridge::default());
        let bridge = app.state::<crate::context::ContextBridge>();
        assert_eq!(bridge.caller_for_test(&token), None);
        let pm = PtyManager::default();
        assert_eq!(
            pm.adopt_from(app.handle().clone(), &host.client, &instance),
            1
        );
        match bridge.caller_for_test(&token) {
            Some(crate::context::Caller::Agent(agent)) => {
                assert_eq!((agent.pty_id, agent.cwd.as_str()), (52, "/tmp"));
                assert_eq!(agent.instance, instance);
                assert_eq!((agent.spawn_depth, agent.parent_pty_id), (2, Some(17)));
            }
            other => panic!("the held token must name the adopted terminal: {other:?}"),
        }
        assert_eq!(bridge.caller_for_test(&"0".repeat(32)), None);
        let _ = pm.kill(52);
    }

    /// LOW 4 of the review: when the readopt is refused because a live terminal
    /// already holds that pty id, a failed adoption must not retire the live
    /// terminal's credential.
    #[cfg(unix)]
    #[test]
    fn a_refused_readopt_never_retires_the_live_terminals_credential() {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(crate::context::ContextBridge::default());
        let bridge = app.state::<crate::context::ContextBridge>();
        bridge.set_port_for_test(4242);
        let (_, live) = bridge.mint_agent(53, "/w/live", None).unwrap();

        let key = crate::adoption_seal::key().unwrap();
        let mut meta = crate::pty_hosted::HostedMeta {
            v: 1,
            id: 53,
            generation: 1,
            kind: "desktop".into(),
            cwd: "/w/other".into(),
            instance: instance_token().to_string(),
            bridge: Some(crate::context::verifier(&"9".repeat(32))),
            host: Some(7),
            ..Default::default()
        };
        crate::pty_hosted::seal_for_spawn(&mut meta, &key, false);
        let readopted = readopt_credential(app.handle(), &meta, 7);
        assert!(!readopted, "pty 53 already has a credential");
        undo_readopt(app.handle(), 53, readopted);
        match bridge.caller_for_test(&live) {
            Some(crate::context::Caller::Agent(agent)) => assert_eq!(agent.cwd, "/w/live"),
            other => panic!("the live terminal lost its credential: {other:?}"),
        }

        // A readopt that did register is what a failed adoption hands back.
        let mut meta = meta.clone();
        meta.id = 54;
        meta.seal = None;
        crate::pty_hosted::seal_for_spawn(&mut meta, &key, false);
        let readopted = readopt_credential(app.handle(), &meta, 7);
        assert!(readopted);
        assert!(bridge.caller_for_test(&"9".repeat(32)).is_some());
        undo_readopt(app.handle(), 54, readopted);
        assert_eq!(bridge.caller_for_test(&"9".repeat(32)), None);
        let _ = bridge.retire_agent(53);
    }

    /// Unsealed metadata (anything a process could write through the host) is
    /// adopted as a terminal, with no credential.
    #[cfg(unix)]
    #[test]
    fn unsealed_metadata_never_registers_a_credential() {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(crate::context::ContextBridge::default());
        let token = "8".repeat(32);
        let meta = crate::pty_hosted::HostedMeta {
            v: 1,
            id: 55,
            kind: "desktop".into(),
            instance: instance_token().to_string(),
            bridge: Some(crate::context::verifier(&token)),
            depth: Some(0),
            ..Default::default()
        };
        assert!(!readopt_credential(app.handle(), &meta, 7));
        let bridge = app.state::<crate::context::ContextBridge>();
        assert_eq!(bridge.caller_for_test(&token), None);
    }

    #[test]
    fn without_the_host_the_launch_tag_is_the_instance_tag() {
        if !crate::pty_hosted::enabled() {
            assert_eq!(launch_token(), instance_token());
        }
    }

    #[test]
    fn default_spawn_memory_env_injects_safe_caps_without_overwriting_user_values() {
        let env = default_spawn_memory_env(8 * 1024 * 1024 * 1024, None, false, false, false, 12);
        let map: HashMap<&str, String> = env.into_iter().collect();
        assert_eq!(
            map.get("NODE_OPTIONS").map(String::as_str),
            Some("--max-old-space-size=4096")
        );
        assert_eq!(map.get("GOMEMLIMIT").map(String::as_str), Some("5324MiB"));
        assert_eq!(map.get("CARGO_BUILD_JOBS").map(String::as_str), Some("8"));
        assert_eq!(map.get("RAYON_NUM_THREADS").map(String::as_str), Some("8"));

        // Existing NODE_OPTIONS flags are preserved and user heap caps win.
        let preserved = default_spawn_memory_env(
            8 * 1024 * 1024 * 1024,
            Some("--enable-source-maps"),
            true,
            true,
            true,
            12,
        );
        assert_eq!(
            preserved,
            vec![(
                "NODE_OPTIONS",
                "--enable-source-maps --max-old-space-size=4096".into()
            )]
        );
        let user_capped = default_spawn_memory_env(
            8 * 1024 * 1024 * 1024,
            Some("--max-old-space-size=16384"),
            true,
            true,
            true,
            12,
        );
        assert!(user_capped.is_empty());
    }
}
