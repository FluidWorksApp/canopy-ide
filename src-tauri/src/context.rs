//! Context bridge: the app-side answer to "what does the IDE know that my
//! agent doesn't?".
//!
//! Agents run in Canopy's PTYs, but as plain CLI processes they can't see the
//! IDE around them — which components the project has, which dev servers are
//! running, what those servers are printing. This module serves that context
//! over a loopback-only, token-gated HTTP endpoint, and `canopy-hook --mcp`
//! (see bin/canopy_hook.rs) exposes it to the agent as MCP tools. The port and
//! token travel to agents via PTY env (`CANOPY_CTX_PORT` / `CANOPY_CTX_TOKEN`,
//! set in pty.rs), so only processes inside Canopy's own terminals can ask.
//!
//! The workspace model (projects, components, run commands) lives in the
//! frontend, so the frontend pushes per-project snapshots down via
//! `context_publish`; PTY scrollback is already Rust-side and is read live.

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

/// Directories never worth an agent's attention (or token budget) when listing
/// a component's files.
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".venv",
    "__pycache__",
    "coverage",
];
const MAX_FILES_DEFAULT: usize = 500;
const MAX_OUTPUT_BYTES: usize = 512 * 1024;

/// The executable contract implemented by this running bridge. The hook is a
/// separately installed binary, so it must negotiate this list instead of
/// assuming the app underneath it was rebuilt at the same time.
const SUPPORTED_ACTIONS: &[&str] = &[
    "start_server",
    "open_preview",
    "stop_server",
    "restart_server",
    "job_done",
    "task_named",
    "close_session",
    "open_file",
    "show_diff",
    "notify",
    "spawn_agent",
    "message_agent",
    "message_agent_start",
    "mesh_send",
    "companion_reply",
];

const SUPPORTED_TOOLS: &[&str] = &[
    "canopy_agents",
    "canopy_annotations",
    "canopy_ask_user",
    "canopy_browser_click",
    "canopy_browser_console",
    "canopy_browser_eval",
    "canopy_browser_navigate",
    "canopy_browser_network",
    "canopy_browser_point",
    "canopy_browser_resize",
    "canopy_browser_snapshot",
    "canopy_browser_type",
    "canopy_claim",
    "canopy_close_session",
    "canopy_companion_reply",
    "canopy_component_files",
    "canopy_confirm",
    "canopy_definition",
    "canopy_device_describe",
    "canopy_device_key",
    "canopy_device_list",
    "canopy_device_logcat",
    "canopy_device_run",
    "canopy_device_screenshot",
    "canopy_device_snapshot",
    "canopy_device_start",
    "canopy_device_swipe",
    "canopy_device_tap",
    "canopy_device_type",
    "canopy_diagnostics",
    "canopy_editor_state",
    "canopy_hover",
    "canopy_job_done",
    "canopy_machine_copy",
    "canopy_machine_run",
    "canopy_machine_sync",
    "canopy_machines",
    "canopy_mesh",
    "canopy_mesh_send",
    "canopy_mesh_submit",
    "canopy_mesh_targets",
    "canopy_message_agent",
    "canopy_name_task",
    "canopy_notes",
    "canopy_notes_write",
    "canopy_notify",
    "canopy_open_file",
    "canopy_open_preview",
    "canopy_open_project",
    "canopy_pr_action",
    "canopy_pr_details",
    "canopy_project",
    "canopy_references",
    "canopy_research",
    "canopy_research_write",
    "canopy_resources",
    "canopy_restart_server",
    "canopy_reviews",
    "canopy_screenshot",
    "canopy_server_output",
    "canopy_show_diff",
    "canopy_spawn_agent",
    "canopy_start_server",
    "canopy_start_session",
    "canopy_stop_server",
    "canopy_symbols",
    "canopy_tasks",
    "canopy_team_people",
    "canopy_team_send",
    "canopy_tickets",
    "canopy_vault_fill",
    "canopy_vault_list",
    "canopy_vault_read",
    "canopy_wait_for",
    "canopy_workflow_run",
    "canopy_workspace",
    "canopy_workspace_agents",
    "canopy_workspace_git",
    "canopy_workspace_prs",
    "canopy_workspace_search",
];

pub struct ContextBridge {
    /// Per-project snapshots the frontend publishes, keyed by project id.
    snapshots: Mutex<HashMap<String, serde_json::Value>>,
    port: OnceLock<u16>,
    /// The stable Unix socket (`ctx_socket.rs`), set only with the PTY host on
    /// and only in the instance that holds its lock. Terminals then also get
    /// `CANOPY_CTX_SOCKET`, which outlives this launch's port.
    socket: OnceLock<std::path::PathBuf>,
    /// The process-wide credential, for callers Canopy starts itself that are
    /// not a terminal — the companion. It names nobody, so anything that has to
    /// know *which* agent is asking refuses it; see `Caller`.
    token: String,
    /// One credential per terminal, minted at spawn and dropped at exit. This
    /// is what makes "who is calling" answerable at all: with a single shared
    /// token every identity claim had to be a body field the caller filled in
    /// itself, so an agent could name any owner, release anyone's claim, and be
    /// believed. The token is the identity, and the caller cannot choose it.
    ///
    /// Keyed by `verifier(token)`, not the token: a terminal adopted from the
    /// PTY host comes back with only the verifier its spawn metadata carried,
    /// and one map keyed the same way for both means every lookup, sweep and
    /// retirement treats an adopted terminal exactly like a fresh one.
    agents: Mutex<HashMap<String, AgentIdentity>>,
    /// Managed non-PTY attempts (structured Build sessions), keyed by their
    /// private bridge credential just like terminal agents.
    attempts: Mutex<HashMap<String, AttemptIdentity>>,
    /// Browser-control and UI ops in flight: the HTTP handler parks a sender
    /// here and waits; the frontend answers through the `browser_result`
    /// command (one ticket space for every request/response op, browser or not).
    pending: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<(bool, serde_json::Value)>>>,
    /// Agent-created terminals waiting for the frontend to report their PTY.
    /// Kept beside `pending` so depth/count gates are enforced by the bridge,
    /// never by caller-supplied fields or a racy UI snapshot.
    pending_spawns: Mutex<HashMap<u64, PendingAgentSpawn>>,
    /// Machine ops (run, sync, copy, workflows) the window is carrying out or
    /// is about to. See `MachineOps`.
    machine_ops: Mutex<MachineOps>,
    /// Until when a spawn that was abandoned (timed out, or its request was
    /// dropped) may still produce a child the bridge never bound. Terminals
    /// sealed meanwhile are sealed with an unknown position, not as roots.
    spawn_unbound_until: Mutex<Option<std::time::Instant>>,
    next_op: AtomicU64,
    /// Advisory file claims, held and ended together in the durable mesh store. Several
    /// agents routinely share one checkout; a claim is how one says "I'm editing
    /// these" loudly enough for the others (and the Agents panel) to see it.
    /// Advisory on purpose — nothing here blocks a write, it just stops the
    /// collision being invisible.
    claims: crate::mesh::ClaimStore,
    /// Tools the user switched off in Settings → Agents. `None` until the
    /// frontend publishes, which is the same as "everything is on".
    disabled_tools: Mutex<Option<Vec<String>>>,
    /// Strong bridge-side delegation gate. Tool-list filtering covers clients
    /// that initialize after a settings change; this also refuses a call from
    /// a client that cached the descriptor while delegation was still on.
    agents_may_spawn: AtomicBool,
    /// The one cross-session switch. This is the same per-project value the UI
    /// calls "Shared context"; the mesh is that shared context substrate, so
    /// roster, claims, history and sends all consult this one predicate.
    mesh_scopes: Mutex<Vec<MeshScope>>,
    /// Directory -> the main checkout it is a worktree of, remembered.
    ///
    /// The fold is a `git` subprocess, and running it per gate call made the
    /// answer only as durable as the directory. An agent working in a worktree
    /// that is then removed — which is the normal end of an isolated task, and
    /// is often the very thing the agent was asked to do — stopped resolving to
    /// any project, and the gate reported that as the user's Shared context
    /// being off. Remembering the fold means a path that resolved once keeps
    /// resolving, which is what the recorded mesh history already assumes.
    ///
    /// Negative results are cached too: a path that is not in a repo will not
    /// become one in a way that matters here, and re-probing it on every tool
    /// call was the other half of the problem. Cleared whenever scopes are
    /// republished, which is the only moment the mapping's meaning changes.
    worktree_roots: Mutex<HashMap<String, Option<String>>>,
    /// Every message one agent has sent another, durable across app runs —
    /// see mesh.rs. A message used to leave no trace anywhere: it arrived in
    /// the target's composer looking exactly like something the user had typed,
    /// so neither the user nor the receiving agent could tell that another
    /// agent had reached in.
    mesh: crate::mesh::MeshStore,
    /// The companion's outstanding requests to agents — the only way an agent
    /// can answer something that has no terminal. See companion_requests.rs.
    companion_requests: crate::companion_requests::CompanionRequests,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct MeshScope {
    #[allow(dead_code)]
    name: String,
    roots: Vec<String>,
    enabled: bool,
}

#[derive(Clone, Copy, Debug)]
enum MeshSurface {
    Roster,
    Claims,
    History,
    Send,
}

/// Who is on the other end of a bridge request, established from the
/// credential rather than from anything the caller wrote in the body.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentIdentity {
    pub pty_id: u32,
    /// The app run that spawned the terminal. Pty ids restart at 1 every
    /// launch, so the id alone names a different terminal after a restart.
    pub instance: String,
    pub cwd: String,
    /// Durable task binding proven by tasks.sqlite before this terminal was
    /// spawned. Both are absent for an ordinary user-directed terminal.
    pub run_id: Option<String>,
    pub attempt_id: Option<String>,
    /// Delegation lineage is assigned by the bridge before the child receives
    /// its opening brief. Ordinary user-created agents are roots (depth zero).
    pub spawn_depth: u8,
    pub parent_pty_id: Option<u32>,
}

#[derive(Clone, Debug)]
struct PendingAgentSpawn {
    parent: AgentIdentity,
    child_depth: u8,
    child_pty_id: Option<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AttemptIdentity {
    pub instance: String,
    pub cwd: String,
    pub run_id: String,
    pub attempt_id: String,
}

impl AgentIdentity {
    /// The identity a claim is keyed by, and the thing two agents sharing one
    /// checkout must not have in common. The cwd is deliberately absent: it is
    /// what the old owner string was built from, and it is the same for every
    /// agent in a shared checkout — which is exactly the case claims exist for.
    pub fn key(&self) -> String {
        format!("pty:{}:{}", self.instance, self.pty_id)
    }
}

/// A caller the bridge has authenticated.
#[derive(Clone, Debug, PartialEq)]
pub enum Caller {
    /// A terminal Canopy spawned, holding the token minted for it.
    Agent(AgentIdentity),
    Attempt(AttemptIdentity),
    /// The process-wide token. Trusted — Canopy handed it out — but anonymous,
    /// so it can act for itself and never for a named agent.
    Root,
}

impl Caller {
    fn agent(&self) -> Option<&AgentIdentity> {
        match self {
            Caller::Agent(a) => Some(a),
            Caller::Attempt(_) => None,
            Caller::Root => None,
        }
    }

    fn cwd(&self) -> Option<&str> {
        match self {
            Caller::Agent(agent) => Some(&agent.cwd),
            Caller::Attempt(attempt) => Some(&attempt.cwd),
            Caller::Root => None,
        }
    }

    fn attempt_id(&self) -> Option<&str> {
        match self {
            Caller::Agent(agent) => agent.attempt_id.as_deref(),
            Caller::Attempt(attempt) => Some(&attempt.attempt_id),
            Caller::Root => None,
        }
    }
}

pub use canopy_core::claims::{Claim, Refusal};

/// How many refusals one held claim remembers.
///
/// Unbounded, this is a hole: the 409 tells the refused agent to "pick
/// different files, or ask that agent to release them", and an agent that
/// instead retries in a loop appends a refusal per attempt forever — each one
/// re-serialised into every claims response thereafter. The newest are the ones
/// worth keeping; a contested path says the same thing at ten refusals as at
/// ten thousand.
const MAX_REFUSALS: usize = 50;

/// How many ended claims the history keeps.
///
/// Durable history remains bounded; held claims are never pruned.
const MAX_ENDED_CLAIMS: usize = 200;

/// The machine ops handed to the window, kept beside `pending` because the
/// window that carries them out can go away under them.
///
/// The window reloads: the watchdog replaces a renderer that stopped
/// answering, or one the system terminated. An op it was carrying out dies
/// with it, and one emitted while the new page has not yet started listening
/// is heard by nobody. Either way its ticket used to wait out its whole
/// deadline (three hours here, the run's budget in the sidecar: up to 31
/// minutes) before the agent heard anything. Now an op is only emitted to a
/// page that has said it is listening (`context_ui_listening`), one that
/// arrives while none is waits for the next, and one a page took when that
/// page goes is answered at once with what is known: its outcome is not.
#[derive(Default)]
struct MachineOps {
    /// Whether the main page now loaded has its `agent:ui` listener up.
    listening: bool,
    switching: bool,
    generation: u64,
    tickets: HashMap<u64, MachineTicket>,
}

struct MachineTicket {
    payload: serde_json::Value,
    /// Emitted to the page now loaded; false while it waits for a page.
    delivered: bool,
}

/// How long a machine op waits for a page to listen. A reload the watchdog
/// starts takes a minute or two to come back; one that never does must not
/// keep the agent waiting out its whole budget, or have its command started
/// long after it stopped waiting.
const MACHINE_OP_HELD_LIMIT: std::time::Duration = std::time::Duration::from_secs(150);

/// What an agent is told when no page took its machine op in time.
pub(crate) const MACHINE_OP_NOT_TAKEN: &str = "The Canopy window was not ready to take this (it is starting, or reloading), so nothing was started. Try again in a moment.";

/// What an agent is told when the window that was carrying its machine op out
/// reloaded under it.
pub(crate) const MACHINE_OP_ORPHANED: &str = "The Canopy window reloaded while it was carrying this out, so its outcome is unknown: the command may have run, or still be running there (a background run carries on regardless). Look at the machine before running it again.";

impl ContextBridge {
    /// Take a machine op on: the payload to emit now, or None when no page is
    /// listening and it must wait for one.
    fn machine_op_begin(&self, id: u64, payload: serde_json::Value) -> Option<serde_json::Value> {
        let mut ops = self.machine_ops.lock().unwrap();
        let delivered = ops.listening && !ops.switching;
        ops.tickets.insert(
            id,
            MachineTicket {
                payload: payload.clone(),
                delivered,
            },
        );
        delivered.then_some(payload)
    }

    /// Give up on an op no page has taken: its waiting sender, to be told
    /// nothing was started. None when a page took it meanwhile, or it is over.
    fn machine_op_lapse(
        &self,
        id: u64,
    ) -> Option<tokio::sync::oneshot::Sender<(bool, serde_json::Value)>> {
        {
            let mut ops = self.machine_ops.lock().unwrap();
            if ops.tickets.get(&id).map_or(true, |ticket| ticket.delivered) {
                return None;
            }
            ops.tickets.remove(&id);
        }
        self.pending.lock().unwrap().remove(&id)
    }

    /// An op answered, or given up on.
    fn machine_op_end(&self, id: u64) {
        self.machine_ops.lock().unwrap().tickets.remove(&id);
    }

    // Close admission under the same lock as machine_op_begin. A request
    // either finishes on this page or waits for the next, never both.
    fn pause_if_idle(&self) -> Result<Option<u64>, String> {
        let mut ops = self.machine_ops.lock().unwrap();
        if ops.switching {
            return Err("A workspace switch is already in progress.".into());
        }
        if ops.tickets.values().any(|ticket| ticket.delivered) {
            return Ok(None);
        }
        ops.switching = true;
        ops.generation = ops.generation.wrapping_add(1);
        Ok(Some(ops.generation))
    }

    pub(crate) async fn prepare_switch(&self) -> Result<u64, String> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if let Some(generation) = self.pause_if_idle()? {
                return Ok(generation);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("An agent is still using the machine runner. Switch again when its request finishes.".into());
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    fn cancel_switch(&self, generation: u64) -> Vec<serde_json::Value> {
        let mut ops = self.machine_ops.lock().unwrap();
        if !ops.switching || ops.generation != generation {
            return Vec::new();
        }
        ops.switching = false;
        Self::deliver_waiting(&mut ops)
    }

    /// The main page started loading: nothing is listening until it says so,
    /// and what the page before it took will never be answered. Returns those
    /// ops' waiting senders, to be told so.
    pub fn machine_ops_page_started(
        &self,
    ) -> Vec<tokio::sync::oneshot::Sender<(bool, serde_json::Value)>> {
        let orphaned: Vec<u64> = {
            let mut ops = self.machine_ops.lock().unwrap();
            ops.listening = false;
            ops.switching = false;
            let gone: Vec<u64> = ops
                .tickets
                .iter()
                .filter(|(_, ticket)| ticket.delivered)
                .map(|(id, _)| *id)
                .collect();
            for id in &gone {
                ops.tickets.remove(id);
            }
            gone
        };
        let mut pending = self.pending.lock().unwrap();
        orphaned
            .iter()
            .filter_map(|id| pending.remove(id))
            .collect()
    }

    /// The page now loaded is listening: hand it the ops that waited for one.
    pub fn machine_ops_listening(&self) -> Vec<serde_json::Value> {
        let mut ops = self.machine_ops.lock().unwrap();
        ops.listening = true;
        Self::deliver_waiting(&mut ops)
    }

    fn deliver_waiting(ops: &mut MachineOps) -> Vec<serde_json::Value> {
        if !ops.listening || ops.switching {
            return Vec::new();
        }
        ops.tickets
            .values_mut()
            .filter(|ticket| !ticket.delivered)
            .map(|ticket| {
                ticket.delivered = true;
                ticket.payload.clone()
            })
            .collect()
    }
}

#[tauri::command]
pub async fn prepare_workspace_switch(app: tauri::AppHandle) -> Result<u64, String> {
    let generation = app.state::<ContextBridge>().prepare_switch().await?;
    // Recover even if the renderer disappears before it requests navigation.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        cancel_workspace_switch(app, generation);
    });
    Ok(generation)
}

#[tauri::command]
pub fn cancel_workspace_switch(app: tauri::AppHandle, generation: u64) {
    for payload in app.state::<ContextBridge>().cancel_switch(generation) {
        let _ = app.emit("agent:ui", payload);
    }
}

/// The main page has its `agent:ui` listener up: machine ops that arrived
/// while it was loading are handed to it now.
#[tauri::command]
pub fn context_ui_listening(app: tauri::AppHandle, state: tauri::State<'_, ContextBridge>) {
    for payload in state.machine_ops_listening() {
        let _ = app.emit("agent:ui", payload);
    }
}

/// The main page started loading (lib.rs `on_page_load`).
pub fn main_page_started(app: &tauri::AppHandle) {
    for tx in app.state::<ContextBridge>().machine_ops_page_started() {
        let _ = tx.send((false, serde_json::Value::String(MACHINE_OP_ORPHANED.into())));
    }
}

impl Default for ContextBridge {
    fn default() -> Self {
        let mut bytes = [0u8; 16];
        let _ = getrandom::getrandom(&mut bytes);
        Self {
            snapshots: Mutex::new(HashMap::new()),
            port: OnceLock::new(),
            socket: OnceLock::new(),
            token: hex::encode(bytes),
            agents: Mutex::new(HashMap::new()),
            attempts: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            pending_spawns: Mutex::new(HashMap::new()),
            machine_ops: Mutex::new(MachineOps::default()),
            spawn_unbound_until: Mutex::new(None),
            next_op: AtomicU64::new(1),
            claims: crate::mesh::load_claims(),
            disabled_tools: Mutex::new(None),
            agents_may_spawn: AtomicBool::new(true),
            mesh_scopes: Mutex::new(Vec::new()),
            worktree_roots: Mutex::new(HashMap::new()),
            mesh: crate::mesh::load_messages(),
            companion_requests: crate::companion_requests::CompanionRequests::default(),
        }
    }
}

fn random_token() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    hex::encode(bytes)
}

/// What the bridge keys a terminal's credential by, and what a hosted
/// terminal's spawn metadata records: SHA-256 of the token, hex. The token is
/// 128 random bits, so the verifier cannot be turned back into it, and storing
/// it with the host hands nobody a credential.
pub fn verifier(token: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// The variables a terminal needs to reach this bridge. The socket rides
/// beside the port when there is one; `canopy-hook` prefers it.
pub fn agent_env(
    port: u16,
    token: &str,
    socket: Option<&std::path::Path>,
) -> Vec<(&'static str, String)> {
    let mut env = vec![
        ("CANOPY_CTX_PORT", port.to_string()),
        ("CANOPY_CTX_TOKEN", token.to_string()),
    ];
    if let Some(socket) = socket.and_then(|s| s.to_str()) {
        // Who stamped the port above. A terminal adopted by a later launch
        // keeps this launch's port, which by then is dead or reused; `canopy-hook`
        // uses the port beside the socket only while this app is still running.
        if let Some(app) = app_stamp() {
            env.push(("CANOPY_CTX_APP", app));
        }
        env.push(("CANOPY_CTX_SOCKET", socket.to_string()));
    }
    env
}

/// This process's pid and start time, as `canopy-hook` checks them
/// (`<pid>:<start>`, the start with its whitespace turned to `_`). None when
/// `ps` cannot say, in which case the stamp is omitted and the port is never
/// used beside the socket.
#[cfg(unix)]
fn app_stamp() -> Option<String> {
    static STAMP: OnceLock<Option<String>> = OnceLock::new();
    STAMP
        .get_or_init(|| {
            let pid = std::process::id();
            let mut command = std::process::Command::new("/bin/ps");
            command.args(["-o", "lstart=", "-p", &pid.to_string()]);
            let out = crate::process_capture::output(&mut command, 4096)
                .ok()
                .filter(|out| out.status.success())?;
            let text = String::from_utf8_lossy(&out.stdout);
            let start: Vec<&str> = text.split_whitespace().collect();
            (!start.is_empty()).then(|| format!("{pid}:{}", start.join("_")))
        })
        .clone()
}

#[cfg(not(unix))]
fn app_stamp() -> Option<String> {
    None
}

impl ContextBridge {
    pub fn validate_mesh_scopes(value: &serde_json::Value) -> Result<(), String> {
        serde_json::from_value::<Vec<MeshScope>>(value.clone())
            .map(|_| ())
            .map_err(|e| format!("bad mesh scopes: {e}"))
    }

    pub fn set_mesh_scopes(&self, value: &serde_json::Value) -> Result<(), String> {
        Self::validate_mesh_scopes(value)?;
        let scopes: Vec<MeshScope> =
            serde_json::from_value(value.clone()).expect("mesh scopes were validated");
        *self.mesh_scopes.lock().unwrap() = scopes;
        // The remembered folds describe which project owns a directory, and a
        // republish is the one event that can change that answer.
        self.worktree_roots.lock().unwrap().clear();
        Ok(())
    }

    /// The main checkout behind a directory, remembered across calls.
    ///
    /// Deliberately not holding `mesh_scopes` while it runs: this can spawn a
    /// subprocess, and the gate is on the path of every mesh tool call.
    fn worktree_root(&self, path: &str) -> Option<String> {
        if let Some(hit) = self.worktree_roots.lock().unwrap().get(path) {
            return hit.clone();
        }
        let root = main_worktree(path);
        self.worktree_roots
            .lock()
            .unwrap()
            .insert(path.to_string(), root.clone());
        root
    }

    /// Remember the fold for directories that exist now, so the answer outlives
    /// them. Only ever adds; a path already known is not re-probed.
    fn warm_worktree_roots(&self, paths: impl IntoIterator<Item = String>) {
        for path in paths {
            if path.is_empty() {
                continue;
            }
            if self.worktree_roots.lock().unwrap().contains_key(&path) {
                continue;
            }
            let root = main_worktree(&path);
            self.worktree_roots.lock().unwrap().insert(path, root);
        }
    }

    fn mesh_enabled_path(&self, path: &str) -> bool {
        if mesh_enabled_in(&self.mesh_scopes.lock().unwrap(), path) {
            return true;
        }
        // Agents work in worktrees constantly, and a worktree is a sibling of
        // its checkout rather than a child, so the direct containment test
        // cannot see it. Fold to the checkout that is actually registered as a
        // project component.
        match self.worktree_root(path) {
            Some(root) => mesh_enabled_in(&self.mesh_scopes.lock().unwrap(), &root),
            None => false,
        }
    }

    /// Whether this path resolves to a project at all — as distinct from
    /// resolving to one whose Shared context is off. The two used to be one
    /// bool and one refusal string, so a removed worktree reported itself as a
    /// setting the user had not touched.
    fn mesh_path_resolves(&self, path: &str) -> bool {
        !path.is_empty()
            && (mesh_scope_for(&self.mesh_scopes.lock().unwrap(), path).is_some()
                || self.worktree_root(path).is_some_and(|root| {
                    mesh_scope_for(&self.mesh_scopes.lock().unwrap(), &root).is_some()
                }))
    }

    /// Age out stale mesh messages — the maintenance scheduler's door to a
    /// store that is otherwise private to this bridge.
    pub fn prune_mesh_messages(&self, now_ms: u64) -> usize {
        self.mesh.prune_stale(now_ms)
    }

    /// What Canopy's own non-terminal children export (the companion). Names
    /// nobody on purpose — see `token`.
    pub fn env(&self) -> Option<(u16, String)> {
        self.port.get().map(|p| (*p, self.token.clone()))
    }

    /// The stable socket this instance serves, if it holds one.
    pub fn socket(&self) -> Option<&std::path::Path> {
        self.socket.get().map(|p| p.as_path())
    }

    /// Whether any agent-created terminal is waiting to be bound into its
    /// parent's spawn tree. A terminal spawned meanwhile may be that child, so
    /// its sealed metadata must not claim to be a root.
    ///
    /// Only unbound spawns count: a child already bound is resealed with its
    /// position, and is not any other terminal. An abandoned spawn counts for
    /// `ABANDONED_SPAWN_GRACE`, since the frontend may still create its child.
    pub fn spawn_pending(&self) -> bool {
        self.pending_spawns
            .lock()
            .unwrap()
            .values()
            .any(|spawn| spawn.child_pty_id.is_none())
            || self
                .spawn_unbound_until
                .lock()
                .unwrap()
                .is_some_and(|until| until > std::time::Instant::now())
    }

    /// Forget a spawn request. `abandoned` when nothing answered it: its child
    /// may yet appear unbound, so the grace window opens.
    fn end_spawn(&self, id: u64, abandoned: bool) {
        self.pending.lock().unwrap().remove(&id);
        self.pending_spawns.lock().unwrap().remove(&id);
        if abandoned {
            *self.spawn_unbound_until.lock().unwrap() =
                Some(std::time::Instant::now() + ABANDONED_SPAWN_GRACE);
        }
    }

    /// Mint this terminal's own credential. Called once per spawn, before the
    /// child exists, so the token is in its environment from its first
    /// instruction and there is no window in which it holds someone else's.
    pub fn mint_agent(
        &self,
        pty_id: u32,
        cwd: &str,
        task: Option<&crate::tasks::AttemptBinding>,
    ) -> Option<(u16, String)> {
        let port = *self.port.get()?;
        let token = random_token();
        self.agents.lock().unwrap().insert(
            verifier(&token),
            AgentIdentity {
                pty_id,
                instance: crate::pty::instance_token().to_string(),
                cwd: cwd.to_string(),
                run_id: task.map(|task| task.run_id.clone()),
                attempt_id: task.map(|task| task.attempt_id.clone()),
                spawn_depth: 0,
                parent_pty_id: None,
            },
        );
        Some((port, token))
    }

    /// Recognise the credential an adopted terminal already holds. A previous
    /// launch minted it and the terminal's environment still carries it; the
    /// host kept only its verifier. Refused if the verifier is malformed or
    /// already names a terminal, so a session cannot take over another's
    /// identity by repeating its metadata.
    ///
    /// `lineage` is the spawn-tree position the sealed metadata carried. When it
    /// is missing the terminal comes back at the delegation cap: it can still
    /// use its tools but cannot spawn further agents.
    pub fn readopt_agent(
        &self,
        verifier: &str,
        mut identity: AgentIdentity,
        lineage: Option<crate::pty_hosted::Lineage>,
    ) -> bool {
        let (spawn_depth, parent_pty_id) = lineage.unwrap_or((MAX_AGENT_SPAWN_DEPTH, None));
        identity.spawn_depth = spawn_depth;
        identity.parent_pty_id = parent_pty_id;
        let well_formed = verifier.len() == 64
            && verifier
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !well_formed {
            return false;
        }
        let mut agents = self.agents.lock().unwrap();
        if agents.contains_key(verifier)
            || agents
                .values()
                .any(|a| a.pty_id == identity.pty_id && a.instance == identity.instance)
        {
            return false;
        }
        agents.insert(verifier.to_string(), identity);
        true
    }

    /// `identify` for tests in other modules (adoption in pty.rs).
    #[cfg(test)]
    pub(crate) fn caller_for_test(&self, presented: &str) -> Option<Caller> {
        self.identify(presented)
    }

    #[cfg(test)]
    pub(crate) fn set_port_for_test(&self, port: u16) {
        let _ = self.port.set(port);
    }

    /// Drop a terminal's credential when the terminal goes. Returns the
    /// identity it named, which is what the claim sweep needs — after this the
    /// bridge can no longer answer "who was pty 7", so the caller must be given
    /// it here rather than looking it up afterwards.
    pub fn retire_agent(&self, pty_id: u32) -> Option<AgentIdentity> {
        let mut agents = self.agents.lock().unwrap();
        let instance = crate::pty::instance_token();
        let token = agents
            .iter()
            .find(|(_, a)| a.pty_id == pty_id && a.instance == instance)
            .map(|(t, _)| t.clone())?;
        agents.remove(&token)
    }

    pub fn mint_attempt(
        &self,
        cwd: &str,
        task: &crate::tasks::AttemptBinding,
    ) -> Option<(u16, String)> {
        let port = *self.port.get()?;
        let token = random_token();
        self.attempts.lock().unwrap().insert(
            token.clone(),
            AttemptIdentity {
                instance: crate::pty::instance_token().to_string(),
                cwd: cwd.to_string(),
                run_id: task.run_id.clone(),
                attempt_id: task.attempt_id.clone(),
            },
        );
        Some((port, token))
    }

    pub fn retire_attempt(&self, attempt_id: &str) -> Option<AttemptIdentity> {
        let mut attempts = self.attempts.lock().unwrap();
        let token = attempts
            .iter()
            .find(|(_, attempt)| attempt.attempt_id == attempt_id)
            .map(|(token, _)| token.clone())?;
        attempts.remove(&token)
    }

    fn identify(&self, presented: &str) -> Option<Caller> {
        if constant_time_eq(presented, &self.token) {
            return Some(Caller::Root);
        }
        // Not constant-time against the agent map, and it does not need to be:
        // a hit is a full-length random token the attacker would have to
        // possess, and the map is keyed by its hash, so there is no
        // per-candidate comparison to time.
        let key = verifier(presented);
        self.agents
            .lock()
            .unwrap()
            .get(&key)
            .cloned()
            .map(Caller::Agent)
            .or_else(|| {
                self.attempts
                    .lock()
                    .unwrap()
                    .get(presented)
                    .cloned()
                    .map(Caller::Attempt)
            })
    }
}

/// Compare without leaking where the first difference was. The token travels
/// over loopback to processes Canopy started, so this is defence in depth
/// rather than a live hole — but a byte-by-byte `==` on a credential is worth
/// no argument.
pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Bind the loopback listener and serve until app exit. Called once from
/// setup; failures are logged, not fatal — the IDE works without the bridge,
/// agents just lose the context tools.
pub fn start(app: tauri::AppHandle) {
    // Claimed here, before the first terminal can spawn, so every terminal of
    // this launch carries the socket. Only with the PTY host on (the "Keep terminals running" setting): nothing else
    // outlives the app, and with it off nothing about the bridge changes.
    #[cfg(unix)]
    let stable = crate::pty_hosted::enabled()
        .then(crate::pty_hosted::host_dir)
        .flatten()
        .map(|dir| match crate::ctx_socket::claim(&dir) {
            Ok(owned) => (dir, owned),
            Err(e) => {
                // Not given up on: `serve_stable` keeps trying, so a transient
                // failure does not cost every terminal the stable address.
                log::warn!("context bridge: no stable socket yet ({e}); will retry");
                (dir, None)
            }
        });
    // Published as soon as it is bound: a connection made before the accept
    // loop starts waits in the listen backlog, so no terminal misses it.
    #[cfg(unix)]
    if let Some((_, Some(owned))) = &stable {
        let _ = app.state::<ContextBridge>().socket.set(owned.path.clone());
    }
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => {
                log::warn!("context bridge: cannot bind: {e}");
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(a) => a.port(),
            Err(e) => {
                log::warn!("context bridge: no local addr: {e}");
                return;
            }
        };
        let _ = app.state::<ContextBridge>().port.set(port);
        let router = Router::new()
            .route("/ctx/snapshot", get(snapshot))
            .route("/ctx/identity", get(identity))
            .route("/ctx/server-output/:id", get(server_output))
            .route("/ctx/files", get(files))
            .route("/ctx/annotations", get(annotations))
            .route("/ctx/resources", get(resources))
            .route("/ctx/action", post(action))
            .route("/ctx/browser", post(browser))
            .route("/ctx/device", post(device))
            .route("/ctx/network", get(network))
            .route("/ctx/editor", get(editor))
            .route("/ctx/ui", post(ui_op))
            .route("/ctx/wait", get(wait))
            .route("/ctx/claims", get(claims_list).post(claims_post))
            .route("/ctx/mesh", post(mesh_op))
            .route("/ctx/research", post(research_op))
            .route("/ctx/notes", post(notes_op))
            .route("/ctx/mcp-task", post(mcp_task_op))
            .route("/ctx/tools", get(tools))
            .with_state(app.clone());
        #[cfg(unix)]
        if let Some((dir, owned)) = stable {
            tauri::async_runtime::spawn(serve_stable(app.clone(), dir, owned, router.clone()));
        }
        let _ = axum::serve(listener, router).await;
    });
}

/// Serve the bridge on its stable socket. Another app holding it (an update's
/// old process still exiting, or a second debug app) is waited out for as long
/// as this process lives: the holder may be gone at any time, and terminals
/// that adopted this launch's address would otherwise stay cut off until the
/// next restart. Meanwhile this launch serves TCP only, and terminals it
/// spawned before the socket was ready carry the port alone.
#[cfg(unix)]
async fn serve_stable(
    app: tauri::AppHandle,
    dir: std::path::PathBuf,
    owned: Option<crate::ctx_socket::Owned>,
    router: Router,
) {
    let mut owned = owned;
    let mut waited = 0u32;
    let mut failures = 0u32;
    let owned = loop {
        if let Some(owned) = owned.take() {
            break owned;
        }
        if waited == 10 && failures == 0 {
            log::warn!(
                "context bridge: another Canopy holds {}; serving TCP only until it lets go",
                dir.join(crate::ctx_socket::SOCKET_NAME).display()
            );
        }
        // Brisk for the first seconds (an updater's old process exiting), then
        // a slow poll.
        let pause = if waited < 10 { 500 } else { 5000 };
        tokio::time::sleep(std::time::Duration::from_millis(pause)).await;
        waited = waited.saturating_add(1);
        owned = match crate::ctx_socket::claim(&dir) {
            Ok(owned) => owned,
            Err(e) => {
                // Said on the first failure and then about once a minute.
                if failures % 12 == 0 {
                    log::warn!("context bridge: cannot claim the stable socket: {e}");
                }
                failures = failures.saturating_add(1);
                None
            }
        };
    };
    let _ = app.state::<ContextBridge>().socket.set(owned.path.clone());
    crate::ctx_socket::serve_owned(owned, router).await;
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpTaskOp {
    op: String,
    task_id: String,
    #[serde(default)]
    input_responses: Option<serde_json::Map<String, serde_json::Value>>,
}

fn task_timestamp(millis: i64) -> Result<String, String> {
    use chrono::TimeZone;
    chrono::Utc
        .timestamp_millis_opt(millis)
        .single()
        .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .ok_or_else(|| "task timestamp is outside the supported range".to_string())
}

fn recorded_input_requests(
    detail: &crate::tasks::TaskEnvelopeDetail,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    detail
        .envelope
        .summary
        .metadata
        .pointer("/mcpTask/inputRequests")
        .and_then(serde_json::Value::as_object)
        .filter(|requests| !requests.is_empty())
        .cloned()
}

fn recorded_rpc_error(detail: &crate::tasks::TaskEnvelopeDetail) -> Option<serde_json::Value> {
    detail
        .envelope
        .summary
        .metadata
        .pointer("/mcpTask/rpcError")
        .filter(|error| error.is_object())
        .cloned()
}

fn mcp_task_result(detail: &crate::tasks::TaskEnvelopeDetail) -> Result<serde_json::Value, String> {
    let envelope = &detail.envelope;
    let input_requests = recorded_input_requests(detail);
    let rpc_error = recorded_rpc_error(detail);
    let status = match envelope.summary.status.as_str() {
        "completed" => "completed",
        // MCP reserves `failed` for a JSON-RPC execution error. A compiler,
        // process or verification failure is a completed CallToolResult with
        // `isError`, not a made-up protocol failure.
        "failed" if rpc_error.is_some() => "failed",
        "failed" => "completed",
        "cancelled" => "cancelled",
        // A recorded question is evidence that input is required even while
        // the live attempt remains running. `blocked` alone is not: it may be
        // waiting on a network or process and must not invent a human decision.
        _ if input_requests.is_some() => "input_required",
        "running" | "ready" | "blocked" => "working",
        other => return Err(format!("unknown durable task status {other}")),
    };
    let terminal = matches!(status, "completed" | "failed" | "cancelled");
    let message = envelope
        .summary
        .metadata
        .pointer("/mcpTask/statusMessage")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .or_else(|| envelope.summary.title.clone())
        .unwrap_or_else(|| envelope.goal.clone());
    let mut result = serde_json::json!({
        "resultType": "complete",
        "taskId": envelope.summary.run_id,
        "status": status,
        "statusMessage": message,
        "createdAt": task_timestamp(envelope.summary.created_at)?,
        "lastUpdatedAt": task_timestamp(envelope.summary.updated_at)?,
        "ttlMs": serde_json::Value::Null,
    });
    if !terminal {
        result["pollIntervalMs"] = serde_json::json!(750);
    }
    if let Some(requests) = input_requests {
        result["inputRequests"] = serde_json::Value::Object(requests);
    }
    match status {
        "completed" => {
            result["result"] = if envelope.summary.status == "failed" {
                serde_json::json!({
                    "content": [{
                        "type": "text",
                        "text": "The recorded task attempt did not complete."
                    }],
                    "isError": true
                })
            } else {
                serde_json::json!({ "content": [], "isError": false })
            };
        }
        "failed" => {
            result["error"] = rpc_error.expect("failed status requires a recorded RPC error");
        }
        _ => {}
    }
    Ok(result)
}

fn accepted_input_value(response: &serde_json::Value) -> Option<&serde_json::Value> {
    let object = response.as_object()?;
    match object.get("action").and_then(serde_json::Value::as_str) {
        Some("accept") => object
            .get("content")
            .and_then(serde_json::Value::as_object)
            .and_then(|content| content.get("response")),
        _ => None,
    }
}

/// MCP Tasks' write boundary. `tasks/update` validates an opaque response
/// against the recorded card action and hands only that value to Build;
/// commands, logs, environment and diffs never cross this interface.
async fn mcp_task_op(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(op): Json<McpTaskOp>,
) -> (StatusCode, String) {
    if caller(&app, &headers).is_none() {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let store = app.state::<crate::tasks::TaskStore>();
    let Some(detail) = (match store.get(&op.task_id) {
        Ok(detail) => detail,
        Err(error) => return (StatusCode::BAD_REQUEST, error),
    }) else {
        return (StatusCode::NOT_FOUND, "task not found".into());
    };
    match op.op.as_str() {
        "get" => match mcp_task_result(&detail) {
            Ok(result) => (StatusCode::OK, result.to_string()),
            Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error),
        },
        "update" => {
            let Some(responses) = op.input_responses.filter(|value| !value.is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    "tasks/update needs inputResponses".into(),
                );
            };
            let recorded = recorded_input_requests(&detail).unwrap_or_default();
            for (key, response) in responses {
                let Some(request) = recorded.get(&key) else {
                    // The extension requires unknown and already-satisfied
                    // keys to be idempotent no-ops, so a retry after a status
                    // notification cannot turn into a spurious failure.
                    continue;
                };
                let Some(value) = accepted_input_value(&response) else {
                    return (
                        StatusCode::BAD_REQUEST,
                        format!("input response {key} was not accepted"),
                    );
                };
                let allowed = request
                    .pointer("/_meta/actions")
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|actions| {
                        actions
                            .iter()
                            .any(|action| action.get("response") == Some(value))
                    });
                if !allowed {
                    return (
                        StatusCode::BAD_REQUEST,
                        format!("input response {key} is not one of the recorded actions"),
                    );
                }
                let Some(response) = value.as_str() else {
                    return (
                        StatusCode::BAD_REQUEST,
                        "card responses must be strings".into(),
                    );
                };
                let _ = app.emit(
                    "agent:action",
                    serde_json::json!({
                        "kind": "mcp_task_update",
                        "route": detail.envelope.worktree_path,
                        "runId": op.task_id,
                        "inputKey": key,
                        "response": response,
                    }),
                );
            }
            (
                StatusCode::OK,
                serde_json::json!({ "resultType": "complete" }).to_string(),
            )
        }
        "cancel" => {
            let active_attempt = detail
                .attempts
                .iter()
                .rev()
                .find(|attempt| {
                    matches!(
                        attempt.state.as_str(),
                        "reserved" | "launching" | "running" | "waiting"
                    )
                })
                .map(|attempt| attempt.attempt_id.clone());
            if let Err(error) = store.cancel_run(&op.task_id) {
                return (StatusCode::CONFLICT, error);
            }
            if let Some(attempt_id) = active_attempt {
                let _ = release_claims_for_attempt(&app, &attempt_id, "mcp-task-cancelled");
            }
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "mcp_task_cancel",
                    "route": detail.envelope.worktree_path,
                    "runId": op.task_id,
                }),
            );
            (
                StatusCode::OK,
                serde_json::json!({ "resultType": "complete" }).to_string(),
            )
        }
        _ => (
            StatusCode::BAD_REQUEST,
            format!("unknown MCP task op {}", op.op),
        ),
    }
}

// ---- commands the frontend feeds the bridge with --------------------------

#[tauri::command]
pub fn context_publish(
    state: tauri::State<'_, ContextBridge>,
    project_id: String,
    data: String,
) -> Result<(), String> {
    let value: serde_json::Value =
        serde_json::from_str(&data).map_err(|e| format!("bad snapshot: {e}"))?;
    state.snapshots.lock().unwrap().insert(project_id, value);
    Ok(())
}

#[tauri::command]
pub fn context_remove(state: tauri::State<'_, ContextBridge>, project_id: String) {
    state.snapshots.lock().unwrap().remove(&project_id);
}

/// Where the companion turn about to be sent came from: `None` for the owner's
/// own chat, otherwise an opaque label (Slack sends `slack:<item id>`). Set by
/// the frontend immediately before each turn, so any request the turn mints
/// records which conversation its answer belongs to.
#[tauri::command]
pub fn companion_dispatch_origin(
    state: tauri::State<'_, ContextBridge>,
    origin: Option<String>,
) -> Result<(), String> {
    state.companion_requests.set_origin(origin)
}

/// The companion requests still waiting on an answer for one origin.
#[tauri::command]
pub fn companion_open_requests(
    state: tauri::State<'_, ContextBridge>,
    origin: String,
) -> Vec<String> {
    state.companion_requests.open_for(&origin, now_ms())
}

/// Which canopy_* tools the user switched off (Settings → Agents). Published on
/// change and at startup; the sidecar filters its `tools/list` against this, so
/// a disabled tool never even reaches the agent's context window.
#[tauri::command]
pub fn context_tools(
    state: tauri::State<'_, ContextBridge>,
    disabled: Vec<String>,
    agents_may_spawn: bool,
) {
    *state.disabled_tools.lock().unwrap() = Some(disabled);
    state
        .agents_may_spawn
        .store(agents_may_spawn, Ordering::Release);
}

/// Every advisory claim currently held, for the Agents panel. Held only: the
/// count beside "Claimed files" means "files an agent has right now", and an
/// ended claim is history, not a holder.
#[tauri::command]
pub fn context_claims(state: tauri::State<'_, ContextBridge>) -> Result<Vec<Claim>, String> {
    state.claims.held().map(|claims| {
        claims
            .into_iter()
            .filter(|claim| {
                claim
                    .paths
                    .iter()
                    .any(|path| mesh_surface_enabled(&state, path, MeshSurface::Claims))
            })
            .collect()
    })
}

/// Held and ended claims together, newest first — what a claim's detail tab
/// reads. Separate from `context_claims` so the panel's list keeps meaning what
/// it always meant.
#[tauri::command]
pub fn context_claim_history(state: tauri::State<'_, ContextBridge>) -> Result<Vec<Claim>, String> {
    state.claims.all_newest().map(|claims| {
        claims
            .into_iter()
            .filter(|claim| {
                claim
                    .paths
                    .iter()
                    .any(|path| mesh_surface_enabled(&state, path, MeshSurface::Claims))
            })
            .collect()
    })
}

#[tauri::command]
pub fn context_claim_history_for_path(
    state: tauri::State<'_, ContextBridge>,
    path: String,
) -> Result<Vec<Claim>, String> {
    if !mesh_surface_enabled(&state, &path, MeshSurface::Claims) {
        return Ok(Vec::new());
    }
    state
        .claims
        .history_for_path(&normalize_claim_path(&path, None))
}

/// Drop a claim from the UI — the escape hatch for an agent that died holding
/// one, so a stale claim is never permanent.
#[tauri::command]
pub fn context_release_claim(app: tauri::AppHandle, owner_key: String) {
    with_claims(&app, |claims| {
        let n = end_claims(claims, &owner_key, now_ms(), "canopy");
        ((), n > 0)
    });
}

/// A claim Canopy takes on an agent's behalf. The workspace saw the agent touch
/// a hotspot file (a registry, a route table, a config — see
/// src/awareness/hotspots.ts) that another live agent touched or claimed
/// minutes ago, and writes to hotspots are single-threaded by claim. The
/// agent's own held paths are carried over, because a new claim supersedes the
/// holder's old ones. `Ok` with the message when taken or already held; `Err`
/// naming the holder when another agent has it — the refusal is then recorded
/// on that claim like any other, which is the conflict history hotspot
/// inference reads back.
#[tauri::command]
pub fn context_hotspot_claim(
    app: tauri::AppHandle,
    pty_id: u32,
    paths: Vec<String>,
    owner: String,
    note: Option<String>,
) -> Result<String, String> {
    if app.state::<crate::pty::PtyManager>().get(pty_id).is_none() {
        return Err(format!("terminal {pty_id} has exited"));
    }
    let paths: Vec<String> = paths
        .iter()
        .map(|p| normalize_claim_path(p, None))
        .filter(|p| p.starts_with('/') && p != "/")
        .collect();
    if paths.is_empty() {
        return Err("a hotspot claim needs absolute paths".into());
    }
    let instance = crate::pty::instance_token().to_string();
    let key = format!("pty:{instance}:{pty_id}");
    let id = app.state::<ContextBridge>().claims.next_id()?;
    let holder = ClaimIdentity {
        key,
        display: owner,
        pty_id: Some(pty_id),
        instance: Some(instance),
        run_id: None,
        attempt_id: None,
        process_started_at: crate::mesh::current_process_started_at(),
    };
    let reply = with_claims(&app, |claims| {
        hotspot_claim(claims, &holder, &paths, note, now_ms(), &id)
    });
    match reply {
        Some(ClaimReply::Ok(msg)) => Ok(msg),
        Some(ClaimReply::Conflict(msg)) | Some(ClaimReply::Bad(msg)) => Err(msg),
        None => Err("the claim store isn't available".into()),
    }
}

/// Every kept agent-to-agent message, oldest first — the evidence that used to
/// exist nowhere, and now outlives the app run (see mesh.rs).
#[tauri::command]
pub fn context_messages(state: tauri::State<'_, ContextBridge>) -> Vec<crate::mesh::MeshMessage> {
    state
        .mesh
        .all()
        .into_iter()
        .filter(|message| {
            [&message.from_cwd, &message.to_cwd]
                .into_iter()
                .flatten()
                .any(|path| mesh_surface_enabled(&state, path, MeshSurface::History))
        })
        .collect()
}

/// The pairs the user has severed in the agent control panel.
#[tauri::command]
pub fn context_mesh_severed(
    state: tauri::State<'_, ContextBridge>,
) -> Vec<crate::mesh::SeveredPair> {
    state.mesh.severed_pairs()
}

/// Sever or reconnect one pair, from the control panel. Always the current
/// launch's terminals: the panel can only click an edge between live sessions,
/// and a pty id means nothing outside the launch that minted it.
#[tauri::command]
pub fn context_mesh_sever(
    state: tauri::State<'_, ContextBridge>,
    a: u32,
    b: u32,
    severed: bool,
) -> Vec<crate::mesh::SeveredPair> {
    state
        .mesh
        .set_severed(a, b, crate::pty::instance_token(), severed, now_ms());
    state.mesh.severed_pairs()
}

/// The frontend's answer to a browser-control op: `data` is a JSON document
/// (or plain text) that becomes the waiting HTTP response's body. An id nobody
/// is waiting on (op timed out, duplicate answer) is dropped silently.
#[tauri::command]
pub fn browser_result(state: tauri::State<'_, ContextBridge>, id: u64, ok: bool, data: String) {
    if !ok {
        state.pending_spawns.lock().unwrap().remove(&id);
    }
    state.machine_op_end(id);
    if let Some(tx) = state.pending.lock().unwrap().remove(&id) {
        let value = serde_json::from_str(&data).unwrap_or(serde_json::Value::String(data));
        let _ = tx.send((ok, value));
    }
}

/// One step of a mesh job (approved, declined, started, done…) reported back to
/// the agent that submitted it: kept on the mesh under `ref {kind: "job", id}`
/// so canopy_mesh can list the whole job, and announced in its terminal the
/// way any mesh message is. Only the frontend calls this — it is the layer
/// that hears from the other workspace or machine — and it can only name the
/// terminal the bridge stamped on the submission, in this app run. With
/// `ref_kind` "relay" it is instead a cloud workspace agent's reply to a
/// message that terminal sent, tagged with that message's id.
#[tauri::command]
pub fn context_mesh_job_update(
    app: tauri::AppHandle,
    pty_id: u32,
    instance: String,
    job_id: String,
    text: String,
    ref_kind: Option<String>,
) -> Result<String, String> {
    // "awareness" is the workspace telling an agent what another agent just
    // changed (src/awareness): same store, same two-write delivery as a job
    // step, so the receiving agent reads it like any mesh message.
    let kind = match ref_kind.as_deref() {
        None | Some("job") => "job",
        Some("relay") => "relay",
        Some("awareness") => "awareness",
        // The user handing an agent a Teams chat message ("Send to agent"):
        // `job_id` is the chat message's id, so every forward of one message
        // lists together.
        Some("team-chat") => "team-chat",
        // A teammate wrote this Teams message for this agent, and its owner
        // let teammates reach their agents: `job_id` is the chat message's id,
        // which the agent passes back as `replyTo` to answer in its thread.
        Some("team-agent") => "team-agent",
        Some(other) => return Err(format!("unknown mesh update kind {other}")),
    };
    if instance != crate::pty::instance_token() {
        return Err("the submitting terminal belongs to an earlier Canopy run".into());
    }
    let job_id = job_id.trim();
    if job_id.is_empty() || job_id.len() > 64 {
        return Err("a job update needs its job id".into());
    }
    let text = text.trim();
    if text.is_empty() {
        return Err("a job update needs text".into());
    }
    let text: String = text.chars().take(MAX_MESH_TEXT).collect();
    let Some(target) = app.state::<crate::pty::PtyManager>().get(pty_id) else {
        return Err(format!("terminal {pty_id} has exited"));
    };
    let target_cwd = target.cwd.clone();
    may_message_terminal(pty_id, terminal_role(&app, pty_id))?;
    let bridge = app.state::<ContextBridge>();
    let record = bridge
        .mesh
        .record(new_message(
            &app,
            &Caller::Root,
            pty_id,
            target_cwd.clone(),
            text,
            Vec::new(),
            None,
            Some(crate::mesh::MeshRef {
                kind: kind.into(),
                id: job_id.to_string(),
            }),
        ))
        .map_err(|_| "the mesh refused this job update".to_string())?;
    let notice = match kind {
        "relay" => format!(
            "[canopy: cloud workspace reply to {job_id}] {}",
            mesh_notice_for(&record)
        ),
        "team-chat" => format!(
            "[canopy: from the user, via Teams chat] {}",
            mesh_notice_for(&record)
        ),
        "team-agent" => format!(
            "[canopy: a teammate's Teams message for you, id {job_id}] {}",
            mesh_notice_for(&record)
        ),
        "awareness" => format!(
            "[canopy workspace: another agent's change touches your work] {}",
            mesh_notice_for(&record)
        ),
        _ => format!("[canopy: mesh job {job_id}] {}", mesh_notice_for(&record)),
    };
    deliver_line(&app, pty_id, target_cwd, record.id.clone(), &notice)?;
    bridge.mesh.note_delivery(&record.id, &notice);
    Ok(record.id)
}

/// Bind a newly spawned PTY into the caller's delegation tree before its brief
/// is submitted. Only the ProjectView can invoke this native command; the MCP
/// caller cannot choose its own depth or parent.
#[tauri::command]
pub fn context_agent_spawn_ready(
    state: tauri::State<'_, ContextBridge>,
    id: u64,
    pty_id: u32,
) -> Result<(), String> {
    let pending = state
        .pending_spawns
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| "agent spawn is no longer pending".to_string())?;
    let mut agents = state.agents.lock().unwrap();
    let Some(child) = agents.values_mut().find(|agent| agent.pty_id == pty_id) else {
        return Err("spawned terminal has no Canopy agent identity".into());
    };
    if child.instance != pending.parent.instance {
        return Err("spawned terminal belongs to another Canopy app run".into());
    }
    child.spawn_depth = pending.child_depth;
    child.parent_pty_id = Some(pending.parent.pty_id);
    let (depth, parent) = (child.spawn_depth, child.parent_pty_id);
    drop(agents);
    if let Some(spawn) = state.pending_spawns.lock().unwrap().get_mut(&id) {
        spawn.child_pty_id = Some(pty_id);
    }
    // A hosted child can outlive this launch. Its position goes into its sealed
    // metadata now, before its brief is submitted, so the next launch does not
    // adopt it any shallower than this; until then it is sealed as unknown,
    // which adoption caps.
    crate::pty_hosted::reseal_lineage(pty_id, depth, parent);
    Ok(())
}

// ---- HTTP handlers --------------------------------------------------------

/// Who is asking, or `None` if the credential is not one Canopy issued.
///
/// Every handler that acts *for* a caller — claims, messages — must use this
/// rather than `authorized`, because the identity it returns is the only one
/// the caller did not choose for itself.
fn caller(app: &tauri::AppHandle, headers: &HeaderMap) -> Option<Caller> {
    let presented = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))?;
    app.state::<ContextBridge>().identify(presented)
}

/// For handlers that only serve context back and so do not care who asked.
fn authorized(app: &tauri::AppHandle, headers: &HeaderMap) -> bool {
    caller(app, headers).is_some()
}

/// The identity behind this credential. Hook events use this rather than their
/// mutable process environment when attaching durable task ids.
async fn identity(State(app): State<tauri::AppHandle>, headers: HeaderMap) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    let body = match &who {
        Caller::Agent(agent) => serde_json::json!({
            "ptyId": agent.pty_id,
            "instance": &agent.instance,
            "cwd": &agent.cwd,
            "runId": agent.run_id.as_deref(),
            "attemptId": agent.attempt_id.as_deref(),
        }),
        Caller::Attempt(attempt) => serde_json::json!({
            "ptyId": null,
            "instance": &attempt.instance,
            "cwd": &attempt.cwd,
            "runId": &attempt.run_id,
            "attemptId": &attempt.attempt_id,
        }),
        Caller::Root => serde_json::json!({
            "ptyId": null,
            "instance": null,
            "cwd": null,
            "runId": null,
            "attemptId": null,
        }),
    };
    (StatusCode::OK, body.to_string())
}

async fn snapshot(State(app): State<tauri::AppHandle>, headers: HeaderMap) -> (StatusCode, String) {
    if caller(&app, &headers).is_none() {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let bridge = app.state::<ContextBridge>();
    // Remember where every live terminal folds to, while its directory is still
    // there to answer. The roster gate reads a project's component paths and
    // the send gate reads the target's own cwd, so without this a worktree
    // removed between the two — routinely the last thing an isolated task does
    // — left the roster advertising an agent the send gate then refused.
    bridge.warm_worktree_roots(app.state::<crate::pty::PtyManager>().live_cwds());
    let projects: Vec<serde_json::Value> = app
        .state::<ContextBridge>()
        .snapshots
        .lock()
        .unwrap()
        .values()
        .cloned()
        .map(|mut project| {
            let mesh_enabled = project
                .get("components")
                .and_then(|value| value.as_array())
                .into_iter()
                .flatten()
                .filter_map(|component| component.get("path").and_then(|value| value.as_str()))
                .any(|path| mesh_surface_enabled(&bridge, path, MeshSurface::Roster));
            if !mesh_enabled {
                if let Some(object) = project.as_object_mut() {
                    object.insert("agents".into(), serde_json::json!([]));
                    object.insert("meshEnabled".into(), serde_json::Value::Bool(false));
                }
            } else if let Some(object) = project.as_object_mut() {
                object.insert("meshEnabled".into(), serde_json::Value::Bool(true));
            }
            project
        })
        .collect();
    (
        StatusCode::OK,
        serde_json::json!({ "projects": projects }).to_string(),
    )
}

/// The annotations the user has marked on preview pages, across open projects
/// — read-only, so an agent can pull the current visual feedback (element +
/// comment + which component serves it) without waiting for it to be typed in.
async fn annotations(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let list: Vec<serde_json::Value> = app
        .state::<ContextBridge>()
        .snapshots
        .lock()
        .unwrap()
        .values()
        .filter_map(|p| p.get("annotations").and_then(|a| a.as_array()).cloned())
        .flatten()
        .collect();
    (
        StatusCode::OK,
        serde_json::json!({ "annotations": list }).to_string(),
    )
}

/// What the user is looking at right now: the focused project, its open tabs,
/// the file in front of them, and where the caret sits. The context an agent is
/// otherwise missing when the ask is "fix this" or "make it match the other
/// one" — the IDE is the only thing that knows what "this" is.
async fn editor(State(app): State<tauri::AppHandle>, headers: HeaderMap) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let states: Vec<serde_json::Value> = app
        .state::<ContextBridge>()
        .snapshots
        .lock()
        .unwrap()
        .values()
        .filter_map(|p| {
            let e = p.get("editor")?.clone();
            let mut obj = e.as_object()?.clone();
            obj.insert("project".into(), p.get("name").cloned().unwrap_or_default());
            Some(serde_json::Value::Object(obj))
        })
        .collect();
    (
        StatusCode::OK,
        serde_json::json!({ "projects": states }).to_string(),
    )
}

// ---- research -------------------------------------------------------------
//
// Research is scoped to one project, and this handler is the only door an agent
// has to it. That scoping is not a filter applied to a global result — it is
// the first thing that happens: the caller's cwd resolves to exactly one open
// project, every action runs against that project's directory, and there is no
// argument an agent can pass to reach another one. A cwd inside no open project
// is an error, never a machine-wide list.

/// Which open project owns this directory. The longest matching component path
/// wins, so a component nested inside another (a sub-package registered in its
/// own right) resolves to the nearer one rather than to whichever was published
/// first.
/// Resolve a project the caller NAMED, rather than one inferred from where it
/// happens to be sitting.
///
/// Notes and research are scoped to a project, and until now the only way to
/// say which was the caller's cwd. That works for a coding agent, which lives
/// in exactly one checkout, and fails for the companion, which deliberately
/// lives in none — it could read every project's notes and write to none of
/// them, and had to explain that to the user as a limitation.
///
/// Matched on name, case-insensitively, because the name is what the user and
/// the companion both say out loud. An unknown name is None, so the caller gets
/// the "which project?" error rather than silently landing in another one.
/// Why a request found no project, said in the terms the caller can act on:
/// the name it gave was not one Canopy has, or it gave none and its directory
/// is not in one either.
fn scope_hint(project: Option<&str>, cwd: &str) -> String {
    match project {
        Some(p) if !p.trim().is_empty() => format!(" (no project called \"{p}\")"),
        _ => format!(" ({cwd} is not inside one)"),
    }
}

fn project_by_name(app: &tauri::AppHandle, name: &str) -> Option<ProjectCandidate> {
    let wanted = name.trim().to_lowercase();
    if wanted.is_empty() {
        return None;
    }
    let bridge = app.state::<ContextBridge>();
    let snapshots = bridge.snapshots.lock().unwrap();
    snapshots.values().find_map(|snap| {
        let id = snap.get("id").and_then(|v| v.as_str())?;
        if id.is_empty() {
            return None;
        }
        let name = snap.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if name.to_lowercase() != wanted {
            return None;
        }
        let roots: Vec<String> = snap
            .get("components")
            .and_then(|v| v.as_array())
            .map(|list| {
                list.iter()
                    .filter_map(|c| c.get("path").and_then(|p| p.as_str()))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Some((id.to_string(), name.to_string(), roots))
    })
}

/// The project a request is about: the one it named, else the one its cwd is
/// in. Naming wins, so an agent that knows which project it means is never
/// overruled by where it is running.
fn project_for_request(
    app: &tauri::AppHandle,
    project: Option<&str>,
    cwd: &str,
) -> Option<ProjectCandidate> {
    project
        .and_then(|p| project_by_name(app, p))
        .or_else(|| project_for_cwd(app, cwd))
}

/// The directory an action or a browser op should be *routed* by: the project
/// the caller named, else the directory it happens to be sitting in.
///
/// The cwd alone was the whole routing story, and for a coding agent it still
/// is — it lives in one checkout and that checkout is the answer. The companion
/// lives in none, so its cwd (`~/.canopy/companion`) matched no project and the
/// frontend fell back to "the single open project": correct with one project
/// open, and with two it refused outright — "an agent asked to act, but its
/// directory isn't in any open project" — so the companion could not put a
/// preview in front of the user at all. Naming the project is how an agent that
/// is in none says which one it means.
///
/// An unknown name is an error rather than a fallback, on the same terms as
/// notes and research: silently landing in another project is worse than being
/// told the name was wrong.
fn route_for_project(
    app: &tauri::AppHandle,
    project: Option<&str>,
    cwd: Option<&str>,
) -> Result<String, String> {
    match project.map(str::trim).filter(|p| !p.is_empty()) {
        Some(name) => project_by_name(app, name)
            .and_then(|(_, _, roots)| roots.into_iter().next())
            .ok_or_else(|| {
                format!("no project called \"{name}\" — canopy_workspace lists them by name")
            }),
        None => Ok(cwd.unwrap_or_default().to_string()),
    }
}

fn project_for_cwd(app: &tauri::AppHandle, cwd: &str) -> Option<ProjectCandidate> {
    let bridge = app.state::<ContextBridge>();
    let snapshots = bridge.snapshots.lock().unwrap();
    let candidates: Vec<ProjectCandidate> = snapshots
        .values()
        .filter_map(|snap| {
            let id = snap.get("id").and_then(|v| v.as_str())?;
            if id.is_empty() {
                return None;
            }
            let name = snap
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let roots: Vec<String> = snap
                .get("components")
                .and_then(|v| v.as_array())
                .map(|list| {
                    list.iter()
                        .filter_map(|c| c.get("path").and_then(|p| p.as_str()))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Some((id.to_string(), name, roots))
        })
        .collect();
    resolve_project(&candidates, cwd, main_worktree)
}

fn same_mesh_project(app: &tauri::AppHandle, a: &str, b: &str) -> bool {
    match (project_for_cwd(app, a), project_for_cwd(app, b)) {
        (Some(left), Some(right)) => left.0 == right.0,
        _ => false,
    }
}

#[derive(Debug, Clone)]
struct TerminalNameCandidate {
    id: u32,
    name: String,
    title: Option<String>,
    description: Option<String>,
    dir: Option<String>,
}

impl TerminalNameCandidate {
    /// Human-visible label shown on the user's tab strip: tab title first,
    /// falling back to the internal generated codename only when untitled.
    fn display_label(&self) -> &str {
        self.title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.name)
    }
}

fn normalize_lookup(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Resolve a user- or agent-supplied terminal reference (human tab title,
/// descriptive keywords from the title/focus/folder, or internal codename)
/// to a unique live PTY id.
fn resolve_terminal_name(
    candidates: &[TerminalNameCandidate],
    requested: &str,
) -> Result<u32, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("message_agent needs a non-empty name".into());
    }
    let query_norm = normalize_lookup(requested);
    let query_tokens: Vec<&str> = query_norm.split_whitespace().collect();

    // Tier 1: exact case-insensitive match on human tab title or codename.
    let mut matches: Vec<&TerminalNameCandidate> = candidates
        .iter()
        .filter(|c| {
            c.title
                .as_deref()
                .is_some_and(|t| t.trim().eq_ignore_ascii_case(requested))
                || c.name.eq_ignore_ascii_case(requested)
        })
        .collect();

    // Tier 2: normalized exact or substring match on the human tab title.
    if matches.is_empty() && !query_norm.is_empty() {
        matches = candidates
            .iter()
            .filter(|c| {
                c.title
                    .as_deref()
                    .map(normalize_lookup)
                    .is_some_and(|t| !t.is_empty() && t.contains(&query_norm))
            })
            .collect();
    }

    // Tier 3: every requested keyword appears across title, focus description,
    // directory basename, or codename.
    if matches.is_empty() && !query_tokens.is_empty() {
        matches = candidates
            .iter()
            .filter(|c| {
                let haystack = normalize_lookup(&format!(
                    "{} {} {} {}",
                    c.title.as_deref().unwrap_or(""),
                    c.description.as_deref().unwrap_or(""),
                    c.dir.as_deref().unwrap_or(""),
                    c.name,
                ));
                query_tokens.iter().all(|tok| haystack.contains(tok))
            })
            .collect();
    }

    matches.sort_by_key(|c| c.id);
    matches.dedup_by_key(|c| c.id);

    match matches.as_slice() {
        [only] => Ok(only.id),
        [] => {
            let mut available = candidates.to_vec();
            available.sort_by_key(|c| c.id);
            let labels: Vec<String> = available
                .iter()
                .map(|c| format!("\"{}\" (ptyId {})", c.display_label(), c.id))
                .collect();
            if labels.is_empty() {
                Err(format!(
                    "No running Canopy agent matching \"{requested}\" in this project (see canopy_agents)"
                ))
            } else {
                Err(format!(
                    "No running Canopy agent matching \"{requested}\" in this project. Running agents: {} (see canopy_agents)",
                    labels.join(", ")
                ))
            }
        }
        many => {
            let labels: Vec<String> = many
                .iter()
                .map(|c| format!("\"{}\" (ptyId {})", c.display_label(), c.id))
                .collect();
            Err(format!(
                "More than one running agent matches \"{requested}\": {}; use ptyId from canopy_agents",
                labels.join(", ")
            ))
        }
    }
}

/// Resolve a human-facing title, descriptive phrase, or codename back to the
/// PTY credential it labels. Project scope comes from the authenticated caller
/// whenever possible, so a name can never become a cross-project authority
/// shortcut.
fn terminal_for_name(
    app: &tauri::AppHandle,
    caller_cwd: &str,
    requested: &str,
) -> Result<u32, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("message_agent needs a non-empty name".into());
    }
    let caller_project = project_for_cwd(app, caller_cwd).map(|project| project.0);
    let manager = app.state::<crate::pty::PtyManager>();
    let sessions: Vec<_> = manager
        .sessions()
        .lock()
        .unwrap()
        .values()
        .cloned()
        .collect();
    let meta_by_pty = {
        let bridge = app.state::<ContextBridge>();
        let snaps = bridge.snapshots.lock().unwrap();
        let mut map = std::collections::HashMap::<
            u32,
            (Option<String>, Option<String>, Option<String>),
        >::new();
        for project in snaps.values() {
            let Some(agents) = project.get("agents").and_then(|a| a.as_array()) else {
                continue;
            };
            for a in agents {
                let Some(pty_id) = a.get("ptyId").and_then(|v| v.as_u64()) else {
                    continue;
                };
                map.insert(
                    pty_id as u32,
                    (
                        a.get("title").and_then(|v| v.as_str()).map(str::to_string),
                        a.get("description")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        a.get("dir").and_then(|v| v.as_str()).map(str::to_string),
                    ),
                );
            }
        }
        map
    };
    let candidates: Vec<TerminalNameCandidate> = sessions
        .into_iter()
        // A window onto a terminal on another machine is not an agent here.
        .filter(|session| !manager.is_proxy(session.id))
        .filter(|session| {
            caller_project.as_ref().is_none_or(|project_id| {
                project_for_cwd(app, &session.cwd).is_some_and(|target| &target.0 == project_id)
            })
        })
        .map(|session| {
            let (title, description, dir) = meta_by_pty
                .get(&session.id)
                .cloned()
                .unwrap_or((None, None, None));
            let name = session.name.lock().unwrap().clone();
            TerminalNameCandidate {
                id: session.id,
                name,
                title,
                description,
                dir,
            }
        })
        .collect();
    resolve_terminal_name(&candidates, requested)
}

/// A project a directory can resolve to: its id, its display name, and the
/// component paths that decide whether a directory belongs to it.
type ProjectCandidate = (String, String, Vec<String>);

/// The scoping rule itself, separated from where the snapshots came from so it
/// can be tested: longest containing component path wins.
/// The main checkout behind a directory, when that directory is a linked
/// worktree. `--git-common-dir` is the shared `.git` every worktree of a repo
/// points at, so its parent is the original checkout — which is the thing
/// actually registered as a project component.
///
/// A subprocess, on a path that only runs when the direct match already
/// failed. Research calls are a handful per session, not per tool call, so the
/// few milliseconds buy correctness cheaply.
fn main_worktree(cwd: &str) -> Option<String> {
    let mut command = std::process::Command::new("git");
    command.args([
        "-C",
        cwd,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
    ]);
    let out =
        crate::process_capture::output(&mut command, crate::process_capture::DEFAULT_STREAM_MAX)
            .ok()?;
    if !out.status.success() {
        return None;
    }
    let git_dir = std::str::from_utf8(&out.stdout).ok()?.trim().to_string();
    if git_dir.is_empty() {
        return None;
    }
    let root = std::path::Path::new(&git_dir).parent()?;
    Some(root.to_string_lossy().to_string())
}

/// Which project owns this directory, falling back to the repo it is a
/// worktree of.
///
/// Agents work in worktrees constantly — it is how every isolated micro-task
/// runs, including the one that implements research — and a worktree created
/// as `<repo>-wt-<branch>` is a *sibling* of the checkout, so no component path
/// contains it. Research therefore refused exactly the sessions most likely to
/// produce any, and an agent with no legitimate place to write improvised one
/// by hand-writing the store. Resolving through git is what removes the reason
/// to improvise.
///
/// `main_of` is injected so the rule can be tested without a repo on disk.
fn resolve_project(
    candidates: &[ProjectCandidate],
    cwd: &str,
    main_of: impl Fn(&str) -> Option<String>,
) -> Option<ProjectCandidate> {
    if let Some(hit) = pick_project(candidates, cwd) {
        return Some(hit);
    }
    let root = main_of(cwd)?;
    // Only worth a second look if git actually moved us somewhere else.
    if root == cwd {
        return None;
    }
    pick_project(candidates, &root)
}

fn pick_project(candidates: &[ProjectCandidate], cwd: &str) -> Option<ProjectCandidate> {
    let mut best: Option<(usize, &ProjectCandidate)> = None;
    for cand in candidates {
        for root in &cand.2 {
            let r = root.trim_end_matches('/');
            // Directory containment, not string prefix: /repo-old must not
            // resolve to /repo.
            if r.is_empty() || !(cwd == r || cwd.starts_with(&format!("{r}/"))) {
                continue;
            }
            // Spelled out rather than `is_none_or`, which is stable only since
            // 1.82 and this crate's MSRV is 1.77.2.
            let better = match best {
                Some((n, _)) => r.len() > n,
                None => true,
            };
            if better {
                best = Some((r.len(), cand));
            }
        }
    }
    best.map(|(_, c)| c.clone())
}

async fn research_op(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(req): Json<canopy_core::research::ResearchReq>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let Some((project_id, project_name, roots)) =
        project_for_request(&app, req.project.as_deref(), &req.cwd)
    else {
        return (
            StatusCode::BAD_REQUEST,
            format!(
                "Research is scoped to a project, and this call named none Canopy has open{}. \
                 Pass `project` with the project's name to say which — or run from inside one \
                 of its directories. Do not write to the research store by hand: an entry made \
                 that way skips the status rules, the size limits and the history.",
                scope_hint(req.project.as_deref(), &req.cwd)
            ),
        );
    };
    let out = canopy_core::research::op(
        &app.state::<crate::research::ResearchStore>(),
        canopy_core::project::Project {
            id: &project_id,
            name: &project_name,
            roots: &roots,
        },
        &req,
    );

    match out {
        Ok(value) => (StatusCode::OK, value.to_string()),
        // A tool failure, not a protocol failure: the agent reads the text and
        // corrects itself (a cap it exceeded, a transition it may not make).
        Err(text) => (StatusCode::BAD_REQUEST, text),
    }
}

// ---- the scratchpad ------------------------------------------------------
//
// The half of notes that agents get. The panel and ⌘K are how a human parks a
// thought; this is how an agent does — "I noticed three unrelated things while
// fixing this" is the case, and before this the only options were to derail
// onto them or to lose them.

async fn notes_op(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(req): Json<canopy_core::notes::NotesReq>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let Some((project_id, project_name, roots)) =
        project_for_request(&app, req.project.as_deref(), &req.cwd)
    else {
        return (
            StatusCode::BAD_REQUEST,
            format!(
                "A note belongs to a project, and this call named none Canopy has open{}. \
                 Pass `project` with the project's name to say which — or run from inside one \
                 of its directories.",
                scope_hint(req.project.as_deref(), &req.cwd)
            ),
        );
    };
    let ws = app.state::<crate::fsx::WorkspaceManager>();
    let out = canopy_core::notes::op(
        &app.state::<crate::notes::NotesStore>(),
        canopy_core::project::Project {
            id: &project_id,
            name: &project_name,
            roots: &roots,
        },
        &req,
        &|src| crate::fsx::check_scope(&ws, src),
    );

    match out {
        Ok(value) => (StatusCode::OK, value.to_string()),
        Err(text) => (StatusCode::BAD_REQUEST, text),
    }
}

/// Tool switches plus the running bridge's exact capability contract. A hook
/// built after the app can now suppress tools this process cannot service
/// instead of advertising calls that are guaranteed to 404.
fn bridge_disabled_tools(state: &ContextBridge) -> Vec<String> {
    let mut disabled = state
        .disabled_tools
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_default();
    if !state.agents_may_spawn.load(Ordering::Acquire)
        && !disabled.iter().any(|tool| tool == "canopy_spawn_agent")
    {
        disabled.push("canopy_spawn_agent".into());
    }
    disabled
}

async fn tools(State(app): State<tauri::AppHandle>, headers: HeaderMap) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let disabled = bridge_disabled_tools(&app.state::<ContextBridge>());
    (
        StatusCode::OK,
        serde_json::json!({
            "disabled": disabled,
            "buildId": env!("CANOPY_CONTEXT_BUILD_ID"),
            "supportedActions": SUPPORTED_ACTIONS,
            "supportedTools": SUPPORTED_TOOLS,
        })
        .to_string(),
    )
}

async fn claims_list(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    if !mesh_enabled_for(&app, &who, None, MeshSurface::Claims) {
        return (
            StatusCode::OK,
            serde_json::json!({
                "claims": [],
                "note": "The mesh is disabled here because Shared context is off."
            })
            .to_string(),
        );
    }
    // Held only. An agent asks this to find out what it must not touch, and a
    // claim somebody let go of is not that.
    //
    // Scoped to the caller's own tree. Unscoped, this shipped every open
    // project's claimed paths and owner directories to every agent — including
    // when the user had shared context switched off for the project, whose
    // whole promise is that one session cannot be read from another.
    let cwd = who.cwd().map(str::to_string);
    let claims = match app.state::<ContextBridge>().claims.held() {
        Ok(claims) => claims,
        Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let claims: Vec<Claim> = claims
        .into_iter()
        .filter(|c| c.released_at_ms.is_none())
        .filter(|c| match cwd.as_deref() {
            Some(cwd) => claim_concerns(&app, c, cwd),
            // The companion asks on the user's behalf, not an agent's.
            None => true,
        })
        .collect();
    (
        StatusCode::OK,
        serde_json::json!({ "claims": claims }).to_string(),
    )
}

/// Whether a claim belongs to the caller's configured project. A raw symmetric
/// ancestor test made a terminal at `/Users/alice` concern every repo below it;
/// project membership is the actual trust boundary and has no such wildcard.
fn claim_concerns(app: &tauri::AppHandle, claim: &Claim, cwd: &str) -> bool {
    claim_concerns_by(claim, cwd, |left, right| {
        same_mesh_project(app, left, right)
    })
}

fn claim_concerns_by(claim: &Claim, cwd: &str, same_project: impl Fn(&str, &str) -> bool) -> bool {
    claim_owner_cwd(&claim.owner).is_some_and(|owner_cwd| same_project(&owner_cwd, cwd))
        || claim.paths.iter().any(|path| same_project(path, cwd))
}

/// The directory out of a display owner string ("name (/path)"). Display-only
/// parsing, and never used to decide who holds what — that is `owner_key`.
fn claim_owner_cwd(owner: &str) -> Option<String> {
    let start = owner.rfind('(')?;
    let end = owner.rfind(')')?;
    (end > start).then(|| owner[start + 1..end].to_string())
}

#[derive(serde::Deserialize)]
struct ClaimReq {
    /// claim | release
    action: String,
    #[serde(default)]
    paths: Vec<String>,
    /// What to call the holder in the UI. Display only — see `Claim::owner`.
    owner: String,
    note: Option<String>,
}

/// Take or drop an advisory claim. A claim that overlaps someone else's is
/// refused with the holder's name: the point is to surface the collision at the
/// moment it would happen, while the agent can still pick different work.
async fn claims_post(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(mut req): Json<ClaimReq>,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    if !mesh_enabled_for(&app, &who, None, MeshSurface::Claims) {
        return (
            StatusCode::FORBIDDEN,
            "The mesh is disabled here because Shared context is off.".into(),
        );
    }
    let bridge = app.state::<ContextBridge>();
    let holder = ClaimIdentity::of(&who, &req.owner);
    // Relative paths are resolved against the caller's own directory, and `..`
    // is folded out, before anything compares them. Two agents claiming the
    // same file by different spellings both used to succeed: the overlap test
    // is string-prefix, so "src/auth" and "/repo/src/auth" never met.
    req.paths = req
        .paths
        .iter()
        .map(|p| normalize_claim_path(p, who.cwd()))
        .collect();
    if req.action == "history" {
        if req.paths.len() != 1 {
            return (
                StatusCode::BAD_REQUEST,
                "claim history needs exactly one path".into(),
            );
        }
        if who
            .cwd()
            .is_some_and(|cwd| !path_is_within(&req.paths[0], cwd))
        {
            return (
                StatusCode::FORBIDDEN,
                "claim history is outside this caller's workspace".into(),
            );
        }
        let history = match bridge.claims.history_for_path(&req.paths[0]) {
            Ok(history) => history,
            Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, error),
        };
        return (
            StatusCode::OK,
            serde_json::json!({ "path": req.paths[0], "claims": history }).to_string(),
        );
    }
    if req.action == "claim" {
        if holder.process_started_at.is_none() {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "claim process identity could not be established".into(),
            );
        }
        if let Some(attempt_id) = holder.attempt_id.as_deref() {
            let active = app
                .state::<crate::tasks::TaskStore>()
                .claim_attempt_active(attempt_id)
                .unwrap_or(false);
            if !active {
                return (
                    StatusCode::CONFLICT,
                    "this task attempt has already settled, so it cannot claim more paths".into(),
                );
            }
        }
    }
    let id = match bridge.claims.next_id() {
        Ok(id) => id,
        Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let reply = with_claims(&app, |claims| {
        let reply = apply_claim(claims, &req, &holder, now_ms(), &id);
        // A refusal is a write too — it is recorded against the claim that
        // turned it away — so it announces like any other.
        let changed = !matches!(reply, ClaimReply::Bad(_));
        (reply, changed)
    });
    if holder.attempt_id.is_some()
        && matches!(&reply, Some(ClaimReply::Ok(_)))
        && !app
            .state::<crate::tasks::TaskStore>()
            .claim_attempt_active(holder.attempt_id.as_deref().unwrap())
            .unwrap_or(false)
    {
        if let Err(error) =
            release_claims_for_attempt(&app, holder.attempt_id.as_deref().unwrap(), "settled")
        {
            return (StatusCode::INTERNAL_SERVER_ERROR, error);
        }
        return (
            StatusCode::CONFLICT,
            "this task attempt settled while its claim was being recorded".into(),
        );
    }
    match reply {
        Some(ClaimReply::Ok(msg)) => (StatusCode::OK, msg),
        Some(ClaimReply::Conflict(msg)) => (StatusCode::CONFLICT, msg),
        Some(ClaimReply::Bad(msg)) => (StatusCode::BAD_REQUEST, msg),
        // The bridge answered, so its own state must exist; saying so beats a
        // success the caller would believe.
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "the claim store isn't available".into(),
        ),
    }
}

/// The one door to the claim store, and therefore the one place that says it
/// moved.
///
/// `change.rs` argues this at length for the stores under ~/.canopy: announcing
/// from the callers is what leaves a write silent, and the fix is to put the
/// announce where the write is. Claims are in-memory and single-process, so
/// they keep their own event rather than joining the `store:change` channel —
/// but the boundary rule is the same one, and it is enforced by there being no
/// other way to reach the lock.
fn with_claims<R: tauri::Runtime, T>(
    app: &tauri::AppHandle<R>,
    f: impl FnOnce(&mut Vec<Claim>) -> (T, bool),
) -> Option<T> {
    // try_state, and generic over the runtime, so the sweep on pty exit comes
    // through this door too — a second way to write claims is how the announce
    // goes missing again.
    let bridge = app.try_state::<ContextBridge>()?;
    let (out, changed) = match bridge.claims.mutate(f) {
        Ok(result) => result,
        Err(error) => {
            log::warn!("claim store mutation failed: {error}");
            return None;
        }
    };
    if changed {
        let _ = app.emit("agent:claims", ());
    }
    Some(out)
}

/// Who a claim belongs to, resolved from the credential.
struct ClaimIdentity {
    key: String,
    display: String,
    pty_id: Option<u32>,
    instance: Option<String>,
    run_id: Option<String>,
    attempt_id: Option<String>,
    process_started_at: Option<u64>,
}

impl ClaimIdentity {
    fn of(who: &Caller, display: &str) -> Self {
        match who {
            Caller::Agent(a) => Self {
                key: a.key(),
                display: display.to_string(),
                pty_id: Some(a.pty_id),
                instance: Some(a.instance.clone()),
                run_id: a.run_id.clone(),
                attempt_id: a.attempt_id.clone(),
                process_started_at: crate::mesh::current_process_started_at(),
            },
            Caller::Attempt(a) => Self {
                key: format!("attempt:{}:{}", a.instance, a.attempt_id),
                display: display.to_string(),
                pty_id: None,
                instance: Some(a.instance.clone()),
                run_id: Some(a.run_id.clone()),
                attempt_id: Some(a.attempt_id.clone()),
                process_started_at: crate::mesh::current_process_started_at(),
            },
            // The companion has no terminal, so it cannot be told apart from
            // another root-token caller by anything but what it calls itself.
            // Keyed separately so it can never collide with a real agent's key.
            Caller::Root => Self {
                key: format!("root:{display}"),
                display: display.to_string(),
                pty_id: None,
                instance: None,
                run_id: None,
                attempt_id: None,
                process_started_at: crate::mesh::current_process_started_at(),
            },
        }
    }
}

/// Fold `.` and `..` out of a path and resolve a relative one against the
/// agent's directory, without touching the filesystem — a claim is often taken
/// on a file that does not exist yet.
fn normalize_claim_path(raw: &str, base: Option<&str>) -> String {
    // On Windows a backslash is a separator, and `..` spelled with them was
    // invisible to a `/`-only split — which put the traversal straight back,
    // backslash-spelled, into every check built on this. On Unix a backslash is
    // a legal filename character and must be left alone.
    let raw = if cfg!(windows) {
        std::borrow::Cow::Owned(raw.replace('\\', "/"))
    } else {
        std::borrow::Cow::Borrowed(raw)
    };
    let trimmed = raw.trim();
    let joined = match (trimmed.starts_with('/'), base) {
        (false, Some(base)) if !trimmed.is_empty() => {
            format!("{}/{}", base.trim_end_matches('/'), trimmed)
        }
        _ => trimmed.to_string(),
    };
    let absolute = joined.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                // A leading `..` on a relative path has nothing to pop and must
                // survive, or two different paths flatten into one.
                if matches!(out.last(), Some(&last) if last != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            p => out.push(p),
        }
    }
    let body = out.join("/");
    if absolute {
        format!("/{body}")
    } else {
        body
    }
}

fn path_is_within(path: &str, root: &str) -> bool {
    let path = path.trim_end_matches('/');
    let root = root.trim_end_matches('/');
    path == root || path.starts_with(&format!("{root}/"))
}

enum ClaimReply {
    Ok(String),
    Conflict(String),
    Bad(String),
}

/// The claim rules themselves, over the store the bridge holds.
///
/// Lifted out of the handler so they can be tested: that an ended claim blocks
/// nobody, that a refused claim is recorded against the one that turned it
/// away, and that neither of those quietly loses the history.
fn apply_claim(
    claims: &mut Vec<Claim>,
    req: &ClaimReq,
    who: &ClaimIdentity,
    now: u64,
    id: &str,
) -> ClaimReply {
    match req.action.as_str() {
        "release" => {
            // Keyed by identity, so releasing ends the caller's own claims and
            // only those. Keyed by the display string, as it was, an agent
            // could end anyone's claims simply by naming them — and two agents
            // in one checkout ended each other's without meaning to, because
            // they shared a name. With paths, only those are let go.
            if req.paths.is_empty() {
                let n = end_claims(claims, &who.key, now, "agent");
                return ClaimReply::Ok(format!("Released {n} claim(s)."));
            }
            release_paths(claims, who, &req.paths, now, id)
        }
        "claim" => {
            if req.paths.is_empty() {
                return ClaimReply::Bad("claim needs paths".into());
            }
            // A path that normalises to nothing, or to the root, overlaps
            // everything: `paths_overlap` is a prefix test, so an empty string
            // is a prefix of every path there is. Claiming one would collide
            // with every held claim in the app — reading back the first
            // holder's directory and note on the way — and, if nothing were
            // held, would take a claim that refused every other agent
            // everywhere until it was released.
            if let Some(bad) = req
                .paths
                .iter()
                .find(|p| p.is_empty() || p.as_str() == "/" || !p.starts_with('/'))
            {
                return ClaimReply::Bad(format!(
                    "\"{bad}\" isn't a file or directory this claim can name — claim the actual \
                     paths you're about to work on."
                ));
            }
            let colliding: Vec<usize> = claims
                .iter()
                .enumerate()
                .filter(|(_, c)| {
                    c.released_at_ms.is_none()
                        && c.owner_key != who.key
                        && c.paths
                            .iter()
                            .any(|held| req.paths.iter().any(|want| paths_overlap(held, want)))
                })
                .map(|(i, _)| i)
                .collect();
            if !colliding.is_empty() {
                // Recorded against every holder it collided with, not just the
                // first. A claim spanning files held by three agents used to
                // tell one of them and leave the other two believing their
                // files were uncontested.
                for &i in &colliding {
                    let held = &mut claims[i];
                    held.refusals.push(Refusal {
                        owner: who.display.clone(),
                        paths: req.paths.clone(),
                        note: req.note.clone(),
                        at_ms: now,
                        attempt_id: who.attempt_id.clone(),
                    });
                    if held.refusals.len() > MAX_REFUSALS {
                        let excess = held.refusals.len() - MAX_REFUSALS;
                        held.refusals.drain(0..excess);
                    }
                }
                let held = &claims[colliding[0]];
                let others = colliding.len() - 1;
                let also = match others {
                    0 => String::new(),
                    1 => " (and one other agent holds some of them too)".into(),
                    n => format!(" (and {n} other agents hold some of them too)"),
                };
                return ClaimReply::Conflict(format!(
                    "{} already claimed {} ({}){}. Pick different files, or ask that agent \
                     to release them.",
                    held.owner,
                    held.paths.join(", "),
                    held.note.clone().unwrap_or_else(|| "no note".into()),
                    also
                ));
            }
            end_claims(claims, &who.key, now, "superseded");
            claims.push(Claim {
                id: id.to_string(),
                paths: req.paths.clone(),
                owner: who.display.clone(),
                owner_key: who.key.clone(),
                pty_id: who.pty_id,
                instance: who.instance.clone(),
                process_id: Some(std::process::id()),
                process_started_at: who.process_started_at,
                run_id: who.run_id.clone(),
                attempt_id: who.attempt_id.clone(),
                note: req.note.clone(),
                at_ms: now,
                released_at_ms: None,
                released_by: None,
                refusals: Vec::new(),
            });
            prune_claims(claims);
            ClaimReply::Ok(format!("Claimed {} path(s).", req.paths.len()))
        }
        other => ClaimReply::Bad(format!("unknown claim action: {other}")),
    }
}

/// `canopy_claim release` with paths: let go of those, keep the rest
/// (canopy_core::claims::release_paths has the rules).
fn release_paths(
    claims: &mut Vec<Claim>,
    who: &ClaimIdentity,
    release: &[String],
    now: u64,
    id: &str,
) -> ClaimReply {
    let r = canopy_core::claims::release_paths(claims, &who.key, release, now, id);
    if r.dropped > 0 {
        prune_claims(claims);
    }
    ClaimReply::Ok(canopy_core::claims::partial_release_message(&r))
}

/// The claim Canopy takes for an agent that touched a hotspot another live
/// agent is also on. The agent's own held paths are carried over (a new claim
/// supersedes the holder's old ones), and the rules are `apply_claim`'s, so a
/// path someone else holds is refused and recorded against them. Returns the
/// reply and whether the store changed.
fn hotspot_claim(
    claims: &mut Vec<Claim>,
    holder: &ClaimIdentity,
    paths: &[String],
    note: Option<String>,
    now: u64,
    id: &str,
) -> (ClaimReply, bool) {
    let mine: Vec<&Claim> = claims
        .iter()
        .filter(|c| c.released_at_ms.is_none() && c.owner_key == holder.key)
        .collect();
    let mut held: Vec<String> = mine.iter().flat_map(|c| c.paths.clone()).collect();
    let covered = |p: &String| {
        held.iter().any(|h| {
            let h = h.trim_end_matches('/');
            p == h || p.starts_with(&format!("{h}/"))
        })
    };
    if paths.iter().all(covered) {
        return (ClaimReply::Ok("Already held.".into()), false);
    }
    let who = ClaimIdentity {
        key: holder.key.clone(),
        display: mine
            .first()
            .map(|c| c.owner.clone())
            .unwrap_or_else(|| holder.display.clone()),
        pty_id: holder.pty_id,
        instance: holder.instance.clone(),
        run_id: mine.first().and_then(|c| c.run_id.clone()),
        attempt_id: mine.first().and_then(|c| c.attempt_id.clone()),
        process_started_at: holder.process_started_at,
    };
    let note = mine.first().and_then(|c| c.note.clone()).or(note);
    for p in paths {
        if !held.contains(p) {
            held.push(p.clone());
        }
    }
    let req = ClaimReq {
        action: "claim".into(),
        paths: held,
        owner: who.display.clone(),
        note,
    };
    let reply = apply_claim(claims, &req, &who, now, id);
    let changed = !matches!(reply, ClaimReply::Bad(_));
    (reply, changed)
}

/// End every claim this identity still holds, and say how. Returns how many,
/// which is what the agent is told it released.
fn end_claims(claims: &mut [Claim], owner_key: &str, now: u64, how: &str) -> usize {
    let mut n = 0;
    for c in claims
        .iter_mut()
        .filter(|c| c.owner_key == owner_key && c.released_at_ms.is_none())
    {
        c.released_at_ms = Some(now);
        c.released_by = Some(how.to_string());
        n += 1;
    }
    n
}

fn end_claims_for_attempt(claims: &mut [Claim], attempt_id: &str, now: u64, how: &str) -> usize {
    let mut n = 0;
    for claim in claims.iter_mut().filter(|claim| {
        claim.attempt_id.as_deref() == Some(attempt_id) && claim.released_at_ms.is_none()
    }) {
        claim.released_at_ms = Some(now);
        claim.released_by = Some(how.to_string());
        n += 1;
    }
    n
}

/// Let go of everything a terminal was holding, because the terminal is gone.
///
/// Without this a crashed agent's claim was permanent until a human noticed the
/// row and pressed Release: the store is in memory, nothing watched pty exits,
/// and the claim carried no terminal to sweep by even if something had.
pub fn release_claims_for_pty<R: tauri::Runtime>(app: &tauri::AppHandle<R>, pty_id: u32) {
    crate::pty_hosted::forget_sealed(pty_id);
    let Some(identity) = app
        .try_state::<ContextBridge>()
        .and_then(|b| b.retire_agent(pty_id))
    else {
        return;
    };
    let target = ClaimRelease::Owner(identity.key());
    if let Err(error) = apply_claim_release(app, &target, "death") {
        log::warn!("claim death release failed, retrying: {error}");
        schedule_claim_release(app.clone(), target, "death".into());
    }
}

pub fn release_claims_for_attempt<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    attempt_id: &str,
    how: &str,
) -> Result<(), String> {
    let bridge = app
        .try_state::<ContextBridge>()
        .ok_or("claim store is not available")?;
    bridge.retire_attempt(attempt_id);
    let target = ClaimRelease::Attempt(attempt_id.to_string());
    if let Err(error) = apply_claim_release(app, &target, how) {
        schedule_claim_release(app.clone(), target, how.to_string());
        return Err(error);
    }
    Ok(())
}

#[derive(Clone)]
enum ClaimRelease {
    Owner(String),
    Attempt(String),
}

fn apply_claim_release<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    target: &ClaimRelease,
    how: &str,
) -> Result<(), String> {
    let bridge = app
        .try_state::<ContextBridge>()
        .ok_or("claim store is not available")?;
    let ((), changed) = bridge.claims.mutate(|claims| {
        let n = match target {
            ClaimRelease::Owner(owner) => end_claims(claims, owner, now_ms(), how),
            ClaimRelease::Attempt(attempt) => {
                end_claims_for_attempt(claims, attempt, now_ms(), how)
            }
        };
        ((), n > 0)
    })?;
    if changed {
        let _ = app.emit("agent:claims", ());
    }
    Ok(())
}

fn schedule_claim_release<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    target: ClaimRelease,
    how: String,
) {
    std::thread::spawn(move || {
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_secs(1));
            if apply_claim_release(&app, &target, &how).is_ok() {
                return;
            }
        }
        log::error!("claim release remained unavailable for one minute");
    });
}

/// Forget the oldest endings once the history is longer than it is useful. Only
/// ended claims are ever dropped — a held one is live state, however old.
fn prune_claims(claims: &mut Vec<Claim>) {
    let ended = claims.iter().filter(|c| c.released_at_ms.is_some()).count();
    if ended <= MAX_ENDED_CLAIMS {
        return;
    }
    let mut to_drop = ended - MAX_ENDED_CLAIMS;
    claims.retain(|c| {
        if to_drop > 0 && c.released_at_ms.is_some() {
            to_drop -= 1;
            return false;
        }
        true
    });
}

/// Same file, or one inside the other's directory — a claim on a directory
/// covers what's under it.
fn paths_overlap(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim_end_matches('/'), b.trim_end_matches('/'));
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

fn mesh_enabled_in(scopes: &[MeshScope], path: &str) -> bool {
    scopes
        .iter()
        .filter(|scope| scope.enabled)
        .flat_map(|scope| scope.roots.iter())
        .any(|root| !root.trim_matches('/').is_empty() && path_is_within(path, root))
}

/// The scope that owns a path, whether or not its switch is on. What tells
/// "this project has Shared context off" apart from "nothing here owns that
/// directory any more".
fn mesh_scope_for<'a>(scopes: &'a [MeshScope], path: &str) -> Option<&'a MeshScope> {
    scopes.iter().find(|scope| {
        scope
            .roots
            .iter()
            .any(|root| !root.trim_matches('/').is_empty() && path_is_within(path, root))
    })
}

fn mesh_surface_enabled(bridge: &ContextBridge, path: &str, _surface: MeshSurface) -> bool {
    bridge.mesh_enabled_path(path)
}

fn mesh_enabled_for(
    app: &tauri::AppHandle,
    who: &Caller,
    route: Option<&str>,
    surface: MeshSurface,
) -> bool {
    let path = who.cwd().or(route).unwrap_or_default();
    !path.is_empty() && mesh_surface_enabled(&app.state::<ContextBridge>(), path, surface)
}

/// Why a send was refused, in the caller's terms.
///
/// One string used to cover both cases, and it named a setting: a target whose
/// worktree had been removed reported "Shared context is off" while the switch
/// was plainly on and the roster was still advertising that agent as
/// messageable. Saying which half failed is the difference between a toggle to
/// flip and a directory that no longer exists.
fn mesh_refusal(app: &tauri::AppHandle, who: &Caller, target: &str) -> String {
    let bridge = app.state::<ContextBridge>();
    let unresolved = |path: &str| !bridge.mesh_path_resolves(path);
    if unresolved(target) {
        return format!(
            "No project here owns {target} — if that was a worktree, it may have been removed. \
             Shared context is not the problem."
        );
    }
    if who.cwd().is_some_and(|path| unresolved(path)) {
        return "No project here owns your own directory, so Canopy cannot tell whether the \
                mesh applies to you."
            .into();
    }
    "The mesh is disabled here because Shared context is off.".into()
}

fn mesh_enabled_between(app: &tauri::AppHandle, who: &Caller, target: &str) -> bool {
    let bridge = app.state::<ContextBridge>();
    let sender_enabled = match who.cwd() {
        Some(path) => mesh_surface_enabled(&bridge, path, MeshSurface::Send),
        // The companion is projectless; the target is the project it chose.
        None => true,
    };
    sender_enabled && mesh_surface_enabled(&bridge, target, MeshSurface::Send)
}

/// What the mesh read tool asks. One POST body rather than query params, the
/// same shape notes and research use, so nothing here needs URL-encoding.
#[derive(serde::Deserialize)]
struct MeshQuery {
    /// history | get
    action: String,
    id: Option<String>,
    #[serde(rename = "withPtyId")]
    with_pty_id: Option<u32>,
    #[serde(rename = "refKind")]
    ref_kind: Option<String>,
    #[serde(rename = "refId")]
    ref_id: Option<String>,
    limit: Option<usize>,
    since: Option<String>,
}

/// Which messages a caller may read: its own traffic, or traffic either end of
/// which lives in its tree. The tree test is what keeps history readable
/// across restarts — a relaunched agent is a new pty, but it is still working
/// where the old one was — and it is the same posture claims take: a shared
/// checkout is one trust domain. Root (the companion) asks for the user and
/// sees everything.
fn mesh_concerns(app: &tauri::AppHandle, m: &crate::mesh::MeshMessage, who: &Caller) -> bool {
    mesh_concerns_by(m, who, |left, right| same_mesh_project(app, left, right))
}

fn mesh_concerns_by(
    m: &crate::mesh::MeshMessage,
    who: &Caller,
    same_project: impl Fn(&str, &str) -> bool,
) -> bool {
    let Some(a) = who.agent() else {
        return true;
    };
    let same_instance = m.instance.as_deref().map_or(true, |i| i == a.instance);
    if same_instance && (m.from_pty_id == Some(a.pty_id) || m.to_pty_id == a.pty_id) {
        return true;
    }
    [&m.from_cwd, &m.to_cwd]
        .iter()
        .any(|c| c.as_deref().is_some_and(|c| same_project(c, &a.cwd)))
}

/// The numeric half of a mesh id, for `since` comparisons. A malformed id
/// compares as 0, which reads as "from the beginning" — the harmless reading.
fn mesh_seq(id: &str) -> u64 {
    id.strip_prefix('m')
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(0)
}

/// The mesh's read side: an agent's own message history, and one message in
/// full. Read-only by construction — the only write door is the action
/// handler's record calls.
async fn mesh_op(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(q): Json<MeshQuery>,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    if !mesh_enabled_for(&app, &who, None, MeshSurface::History) {
        return match q.action.as_str() {
            "history" => (
                StatusCode::OK,
                serde_json::json!({
                    "messages": [],
                    "total": 0,
                    "note": "The mesh is disabled here because Shared context is off."
                })
                .to_string(),
            ),
            _ => (
                StatusCode::NOT_FOUND,
                "The mesh is disabled here because Shared context is off.".into(),
            ),
        };
    }
    let bridge = app.state::<ContextBridge>();
    match q.action.as_str() {
        "get" => {
            let Some(id) = q.id.as_deref() else {
                return (StatusCode::BAD_REQUEST, "get needs id, e.g. m12".into());
            };
            match bridge.mesh.get(id).filter(|m| mesh_concerns(&app, m, &who)) {
                Some(m) => (
                    StatusCode::OK,
                    serde_json::json!({ "message": m }).to_string(),
                ),
                // One answer for absent and not-yours: a 404 that
                // distinguishes them confirms the id exists.
                None => (
                    StatusCode::NOT_FOUND,
                    format!("No mesh message {id} in your history (see canopy_mesh history)"),
                ),
            }
        }
        "history" => {
            let limit = q.limit.unwrap_or(50).clamp(1, 200);
            let since = q.since.as_deref().map(mesh_seq).unwrap_or(0);
            let mut messages: Vec<crate::mesh::MeshMessage> = bridge
                .mesh
                .all()
                .into_iter()
                .filter(|m| mesh_concerns(&app, m, &who))
                .filter(|m| since == 0 || mesh_seq(&m.id) > since)
                .filter(|m| {
                    q.with_pty_id.is_none()
                        || m.from_pty_id == q.with_pty_id
                        || Some(m.to_pty_id) == q.with_pty_id
                })
                .filter(|m| match (&q.ref_kind, &q.ref_id) {
                    (None, None) => true,
                    _ => m.reference.as_ref().is_some_and(|r| {
                        q.ref_kind.as_deref().map_or(true, |k| r.kind == k)
                            && q.ref_id.as_deref().map_or(true, |i| r.id == i)
                    }),
                })
                .collect();
            let total = messages.len();
            if messages.len() > limit {
                let excess = messages.len() - limit;
                messages.drain(0..excess);
            }
            (
                StatusCode::OK,
                serde_json::json!({
                    "messages": messages,
                    "total": total,
                    // Ids ascend with time; poll with your newest seen id.
                    "note": "oldest first; pass since=<last id> to fetch only what's new",
                })
                .to_string(),
            )
        }
        other => (
            StatusCode::BAD_REQUEST,
            format!("canopy_mesh has no action \"{other}\" — use history or get"),
        ),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Live CPU/memory for every Canopy terminal, with a per-process breakdown —
/// the same reading the status tray shows, served so an agent can see what a
/// build or dev server is costing (and which child process is the hog) without
/// a shell. Read straight from the monitor's latest tick.
async fn resources(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let stats = app
        .state::<crate::agents::StatsCache>()
        .0
        .lock()
        .unwrap()
        .clone();
    let terminals: Vec<serde_json::Value> = stats
        .iter()
        .map(|s| {
            serde_json::json!({
                "id": s.id,
                "title": s.title,
                "cwd": s.cwd,
                "cpuPercent": (s.total_cpu * 10.0).round() / 10.0,
                "memBytes": s.total_mem_bytes,
                "memHuman": human_bytes(s.total_mem_bytes),
                "ports": s.ports,
                "processes": s.procs.iter().map(|p| serde_json::json!({
                    "pid": p.pid,
                    "name": p.name,
                    "cmd": p.cmd,
                    "cpuPercent": (p.cpu * 10.0).round() / 10.0,
                    "memBytes": p.mem_bytes,
                    "memHuman": human_bytes(p.mem_bytes),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    (
        StatusCode::OK,
        serde_json::json!({ "terminals": terminals }).to_string(),
    )
}

fn human_bytes(n: u64) -> String {
    const U: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", U[i])
    }
}

/// How a message announces where it came from.
///
/// The receiving agent is otherwise being handed something indistinguishable
/// from its own user typing, so "another agent asked me to do this" was not a
/// thing it could establish — and anything carried in the message inherited the
/// user's authority by default. Both delivery routes use this, or the one that
/// doesn't becomes the way around it.
///
/// `request` is the companion request minted for this dispatch, if any: the
/// companion has no terminal to be answered in, so the id is the address an
/// agent replies to. Named here rather than appended at call sites so every
/// route carries it the same way.
fn sender_tag(app: &tauri::AppHandle, who: &Caller, request: Option<&str>) -> String {
    match who.agent() {
        Some(a) => {
            let (name, _agent, title) = agent_meta(app, a.pty_id);
            let label = title.filter(|t| !t.trim().is_empty()).or(name);
            match label {
                Some(label) => format!(
                    "[canopy: message from {label}, the agent in {} (terminal {})]",
                    a.cwd, a.pty_id
                ),
                None => format!(
                    "[canopy: message from the agent in {} (terminal {})]",
                    a.cwd, a.pty_id
                ),
            }
        }
        None => companion_tag(request),
    }
}

/// The companion's half of `sender_tag`, pure so its wording can be pinned.
fn companion_tag(request: Option<&str>) -> String {
    match request {
        Some(id) => format!(
            "[canopy: message from the Canopy companion, request {id}. Answer it with \
             canopy_companion_reply (requestId \"{id}\") once you have the answer, not \
             canopy_message_agent: the companion has no terminal. One reply closes it; it \
             expires in {} minutes.]",
            crate::companion_requests::REQUEST_TTL_MS / 60_000
        ),
        None => "[canopy: message from the Canopy companion]".to_string(),
    }
}

/// Mint the reply address for a companion dispatch, or `None` when there is
/// nobody to answer (an agent caller) or no way to (a CLI without Canopy's
/// MCP tools, which would read an instruction it cannot follow). The expiry
/// is armed here so no route can mint without one.
fn mint_companion_request(
    app: &tauri::AppHandle,
    who: &Caller,
    target_id: u32,
    target_cwd: &str,
    target_agent: Option<&str>,
) -> Option<String> {
    if !matches!(who, Caller::Root) || !agent_has_mesh_reader(target_agent) {
        return None;
    }
    let (fallback_name, _agent, title) = agent_meta(app, target_id);
    let name = title.filter(|t| !t.trim().is_empty()).or(fallback_name);
    let bridge = app.state::<ContextBridge>();
    let (request, evicted) = bridge.companion_requests.mint(
        target_id,
        crate::pty::instance_token(),
        name,
        target_cwd.to_string(),
        now_ms(),
    );
    for gone in &evicted {
        emit_companion_reply(app, gone, None);
    }
    let sweep = app.clone();
    tauri::async_runtime::spawn(async move {
        // Just past the deadline, so the sweep it wakes for has something to
        // find. Answered requests are skipped by the sweep itself.
        let wait = crate::companion_requests::REQUEST_TTL_MS + 250;
        tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
        let bridge = sweep.state::<ContextBridge>();
        for due in bridge.companion_requests.expire_due(now_ms()) {
            emit_companion_reply(&sweep, &due, None);
        }
    });
    Some(request.id)
}

/// What the companion is told about the request it just minted.
fn companion_request_note(request: Option<&str>) -> String {
    let Some(id) = request else {
        return String::new();
    };
    format!(
        "This is companion request {id}: the agent answers it with canopy_companion_reply, and \
         the answer arrives in this conversation as a reply from that agent — within {} \
         minutes, or you are told it went unanswered — so there is no need to poll \
         canopy_server_output. If this turn came from Slack, Canopy holds the Slack reply until \
         then and posts the answer you give to the agent's reply instead.",
        crate::companion_requests::REQUEST_TTL_MS / 60_000
    )
}

/// Hand the companion an agent's answer — or, with `text` None, the news that
/// the request went unanswered. One event for both, so the frontend cannot
/// handle one and forget the other.
fn emit_companion_reply(
    app: &tauri::AppHandle,
    request: &crate::companion_requests::CompanionRequest,
    text: Option<&str>,
) {
    let _ = app.emit(
        "companion:reply",
        serde_json::json!({
            "requestId": request.id,
            "ptyId": request.pty_id,
            "terminalName": request.agent_name,
            "cwd": request.cwd,
            "origin": request.origin,
            "expired": text.is_none(),
            "text": text,
        }),
    );
}

/// Longest answer an agent can hand the companion in one reply. Room for a
/// real report; bounded so one reply cannot own the companion's context.
const MAX_COMPANION_REPLY: usize = 16 * 1024;

/// What an agent's reply may carry into the companion's turn: line breaks
/// and tabs survive (it is read, not typed), every other control byte goes.
fn sanitize_reply(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .map(|c| {
            if c.is_control() && c != '\n' && c != '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.len() <= MAX_COMPANION_REPLY {
        return trimmed.to_string();
    }
    let mut end = MAX_COMPANION_REPLY;
    while !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{} … [truncated]", &trimmed[..end])
}

/// A refused companion reply, in the same register as `severed_refusal`: what
/// happened, and what to do instead, so the agent neither retries into a wall
/// nor assumes it was heard.
fn companion_reply_refusal(
    refusal: &crate::companion_requests::Refusal,
    id: &str,
) -> (StatusCode, String) {
    use crate::companion_requests::Refusal;
    let minutes = crate::companion_requests::REQUEST_TTL_MS / 60_000;
    match refusal {
        Refusal::Unknown => (
            StatusCode::NOT_FOUND,
            format!(
                "No open companion request {id}: check the id against the \"[canopy: message \
                 from the Canopy companion, request …]\" tag. Requests last {minutes} minutes \
                 and do not survive an app restart; if it is gone, tell the user in your own \
                 session instead."
            ),
        ),
        Refusal::WrongCaller { pty_id } => (
            StatusCode::FORBIDDEN,
            format!(
                "Companion request {id} was not sent to your terminal {pty_id}. Only the \
                 terminal it was typed into can answer it."
            ),
        ),
        Refusal::Expired => (
            StatusCode::GONE,
            format!(
                "Companion request {id} expired after {minutes} minutes unanswered, and the \
                 companion has been told. Your answer was not delivered; put it in your own \
                 session, or reach the user with canopy_notify."
            ),
        ),
        Refusal::Answered => (
            StatusCode::CONFLICT,
            format!(
                "Companion request {id} was already answered; one reply closes it. Anything \
                 further belongs in your own session, or with the user via canopy_notify."
            ),
        ),
    }
}

/// What a send between a severed pair gets back: the same 404 shape as a
/// terminal that doesn't exist. The pair is unreachable from this session and
/// the wording says why, so the sender neither retries into a wall nor
/// invents a crashed terminal.
fn severed_refusal(severed: &crate::mesh::Severed) -> (StatusCode, String) {
    (
        StatusCode::NOT_FOUND,
        format!(
            "No route to Canopy terminal {to} from your terminal {from}: the user disconnected \
             this pair in the agent control panel. It can be reconnected there; until then, \
             reach the user with canopy_notify (see canopy_agents).",
            to = severed.to_pty_id,
            from = severed.from_pty_id,
        ),
    )
}

/// What is safe to type into somebody else's terminal.
///
/// Newlines have to go because a newline in a TUI composer submits, and a
/// half-sent message is worse than a flattened one. Everything else in C0 has
/// to go because it is not text at all: ESC opens a control sequence the target
/// TUI will act on, ^C interrupts whatever it is doing, ^D ends its input. The
/// read direction has had `strip_ansi` since the beginning; this is the write
/// direction finally getting its counterpart.
fn sanitize_message(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last_space = false;
    for ch in text.chars() {
        let keep = if ch.is_control() { ' ' } else { ch };
        // Collapse the runs the substitution creates, so a multi-line handoff
        // does not arrive padded with the ghosts of its own line breaks.
        if keep == ' ' {
            if !last_space && !out.is_empty() {
                out.push(' ');
            }
            last_space = true;
        } else {
            out.push(keep);
            last_space = false;
        }
    }
    out.trim().to_string()
}

/// Longest mesh message body the store takes. Generous — a real handoff with
/// context fits — but bounded, so the log cannot be owned by one paste.
const MAX_MESH_TEXT: usize = 32 * 1024;

/// Most items one message can share. Eight files is a handoff; more is a
/// directory, which the receiver can list itself from one path.
const MAX_MESH_ITEMS: usize = 8;

/// How much of a mesh body the typed notice carries before pointing at the
/// store instead.
const MESH_NOTICE_CHARS: usize = 200;
const MESH_INLINE_CHARS: usize = 1_200;

fn agent_has_mesh_reader(agent: Option<&str>) -> bool {
    agent
        .and_then(crate::agent_cli::resolve)
        .map_or(true, |cli| cli.mesh_reader)
}

/// What the published snapshots know about the agent in a terminal: which CLI
/// it is, and the run's title — "what it is working on" as its tab shows it.
/// Both `None` for a terminal no snapshot names, which is not an error: the
/// message still records the pty and cwd it can prove.
fn agent_meta(
    app: &tauri::AppHandle,
    pty_id: u32,
) -> (Option<String>, Option<String>, Option<String>) {
    let name = app
        .state::<crate::pty::PtyManager>()
        .get(pty_id)
        .map(|session| session.name.lock().unwrap().clone());
    let bridge = app.state::<ContextBridge>();
    let snaps = bridge.snapshots.lock().unwrap();
    for project in snaps.values() {
        let Some(agents) = project.get("agents").and_then(|a| a.as_array()) else {
            continue;
        };
        for a in agents {
            if a.get("ptyId").and_then(|v| v.as_u64()) == Some(pty_id as u64) {
                return (
                    name,
                    a.get("agent").and_then(|v| v.as_str()).map(str::to_string),
                    a.get("title").and_then(|v| v.as_str()).map(str::to_string),
                );
            }
        }
    }
    (name, None, None)
}

/// Assemble a mesh record from what the bridge can prove: the sender from the
/// credential (never the body), both ends enriched with what the snapshots say
/// they are and are working on.
#[allow(clippy::too_many_arguments)]
fn new_message(
    app: &tauri::AppHandle,
    who: &Caller,
    to_pty_id: u32,
    to_cwd: String,
    text: String,
    items: Vec<crate::mesh::MeshItem>,
    reply_to: Option<String>,
    reference: Option<crate::mesh::MeshRef>,
) -> crate::mesh::NewMessage {
    let (from_name, from_agent, from_task) = who
        .agent()
        .map(|a| agent_meta(app, a.pty_id))
        .unwrap_or((None, None, None));
    let (to_name, to_agent, to_task) = agent_meta(app, to_pty_id);
    crate::mesh::NewMessage {
        from_pty_id: who.agent().map(|a| a.pty_id),
        from_cwd: who.agent().map(|a| a.cwd.clone()),
        from_name,
        from_agent,
        from_task,
        to_pty_id,
        to_cwd: Some(to_cwd),
        to_name,
        to_agent,
        to_task,
        text,
        items,
        reply_to,
        reference,
        instance: Some(crate::pty::instance_token().to_string()),
        at_ms: now_ms(),
    }
}

/// Check the items a mesh send shares: real files, by absolute path, few
/// enough to be a handoff. The kind is inferred from the extension when the
/// sender doesn't say.
fn validate_items(items: Option<Vec<MeshItemReq>>) -> Result<Vec<crate::mesh::MeshItem>, String> {
    let items = items.unwrap_or_default();
    if items.len() > MAX_MESH_ITEMS {
        return Err(format!(
            "a mesh message shares at most {MAX_MESH_ITEMS} items — share a directory path in \
             the text instead"
        ));
    }
    items
        .into_iter()
        .map(|item| {
            let path = item.path.trim().to_string();
            if !std::path::Path::new(&path).is_absolute() {
                return Err(format!(
                    "item path {path} isn't absolute — the receiver resolves nothing"
                ));
            }
            if !std::path::Path::new(&path).is_file() {
                return Err(format!("{path} isn't a file on this machine"));
            }
            Ok(crate::mesh::MeshItem {
                kind: item.kind.unwrap_or_else(|| item_kind(&path)),
                path,
                note: item.note,
            })
        })
        .collect()
}

fn item_kind(path: &str) -> String {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" => "image".into(),
        _ => "file".into(),
    }
}

/// The one-line notice a mesh send types into its target: the id first (it is
/// the part that must survive), a preview of the body, and a pointer at the
/// store whenever the preview isn't the whole message.
fn mesh_notice(id: &str, reply_to: Option<&str>, text: &str, items: usize) -> String {
    let flat = sanitize_message(text);
    let preview: String = flat.chars().take(MESH_NOTICE_CHARS).collect();
    let clipped = flat.chars().count() > MESH_NOTICE_CHARS || text.contains('\n');
    let reply = reply_to
        .map(|r| format!(", replying to {r}"))
        .unwrap_or_default();
    let mut notice = format!("[mesh {id}{reply}] {preview}");
    if clipped || items > 0 {
        notice.push_str(&format!(" … full message via canopy_mesh get {id}"));
        if items > 0 {
            notice.push_str(&format!(" ({items} shared item(s))"));
        }
    }
    notice
}

/// Aider and oh-my-pi have no MCP transport, so a pointer to canopy_mesh is a
/// dead instruction. Give those two the body inline (bounded for terminal
/// safety) and name shared paths directly; MCP-capable targets keep the compact
/// id-first notice and fetch the durable record themselves.
fn mesh_notice_for(message: &crate::mesh::MeshMessage) -> String {
    if agent_has_mesh_reader(message.to_agent.as_deref()) {
        return mesh_notice(
            &message.id,
            message.reply_to.as_deref(),
            &message.text,
            message.items.len(),
        );
    }
    let flat = sanitize_message(&message.text);
    let preview: String = flat.chars().take(MESH_INLINE_CHARS).collect();
    let clipped = flat.chars().count() > MESH_INLINE_CHARS;
    let reply = message
        .reply_to
        .as_deref()
        .map(|id| format!(", replying to {id}"))
        .unwrap_or_default();
    let mut notice = format!("[mesh {}{}] {}", message.id, reply, preview);
    if clipped {
        notice.push_str(" … [truncated]");
    }
    if !message.items.is_empty() {
        notice.push_str(" Shared files:");
        for item in &message.items {
            notice.push(' ');
            notice.push_str(&item.path);
        }
    }
    notice
}

/// Type a line into a terminal, then — a beat later, as its own write — the
/// return that submits it, updating the mesh record and telling the user
/// either way. Shared by message_agent and mesh_send: the delivery mechanics
/// are identical, only what the line says differs.
///
/// The split matters: an agent TUI reads a burst that ends in CR as a paste
/// and keeps the whole thing in its composer, so a message sent as one write
/// sat in the other agent's prompt box until the user pressed enter. And the
/// second write's result is re-checked because 250ms is long enough for the
/// terminal to have gone — discarded, a message sitting unsent in a dead
/// composer looks exactly like a delivered one.
fn deliver_line(
    app: &tauri::AppHandle,
    id: u32,
    target_cwd: String,
    msg_id: String,
    line: &str,
) -> Result<(), String> {
    let pending = canopy_core::terminals::PendingDelivery::begin(
        &*app.state::<crate::pty::PtyManager>(),
        id,
        target_cwd,
        msg_id,
        line,
    )?;
    let send = app.clone();
    tauri::async_runtime::spawn(async move {
        let terminals = send.state::<crate::pty::PtyManager>();
        let bridge = send.state::<ContextBridge>();
        let receipt = pending
            .finish(tokio::time::sleep, &*terminals, &bridge.mesh)
            .await;
        // Preserve the desktop attention event whether submission succeeds or
        // the child exits during the delay. The core owns the two-write rule.
        let _ = send.emit("agent:message", receipt);
    });
    Ok(())
}

/// A write the frontend has to perform (start a run command, open a preview
/// tab, restart a server): validated here against the published snapshots, then
/// handed to the UI over the app event bus. Kept an event (not a direct call)
/// because the target project's ProjectView owns the tab/PTY state — the same
/// path a phone-spawned PTY takes. Stopping is the exception: it's a pure
/// backend kill, done here directly. Best-effort by nature: the tool acks the
/// request, and the agent confirms with the read tools (canopy_project /
/// server output / resources).
#[derive(serde::Deserialize)]
struct Action {
    kind: String,
    /// The agent's cwd (the sidecar's), for routing to a project when no more
    /// specific target is given.
    cwd: Option<String>,
    /// open_preview: which project's window to open it in, by name. What an
    /// agent that is inside no project uses instead of its cwd.
    #[serde(default)]
    project: Option<String>,
    /// start_server: the component directory + the run command's name.
    dir: Option<String>,
    command: Option<String>,
    /// open_preview: the localhost URL to open in the embedded browser.
    url: Option<String>,
    /// stop_server / restart_server / message_agent / job_done / close_session:
    /// the terminal id to act on. For close_session it is the caller's own
    /// CANOPY_PTY — the tool takes no id, so it can name no other terminal.
    #[serde(rename = "ptyId")]
    pty_id: Option<u32>,
    /// message_agent: the stable Canopy-assigned display name, resolved back
    /// to a PTY inside the caller's project. It labels the credential; it does
    /// not replace it.
    name: Option<String>,
    /// open_file / show_diff: the file to put in front of the user, and where
    /// in it to land.
    path: Option<String>,
    line: Option<u32>,
    /// notify / message_agent: what to say.
    text: Option<String>,
    /// message_agent: a pull request number or url, instead of `ptyId` — reach
    /// whoever raised it without having to know who that was.
    pr: Option<String>,
    /// notify: info | success | warn | error.
    level: Option<String>,
    /// job_done: how the micro-task ended (done | blocked) and its one-line
    /// summary. The artifact URL, if any, rides in `url` above.
    status: Option<String>,
    summary: Option<String>,
    /// job_done: the agent's one-line reading of what it was asked for — the
    /// "before" the summary is the "after" of.
    asked: Option<String>,
    /// job_done / task_named: what the agent decided to call this run, the
    /// glyph it picked, and a few tags for the kind of work. Passed through
    /// unvalidated on purpose: the shape (one glyph, four tags, a title that
    /// fits a row) is a display concern, and it is enforced once, in
    /// taskIdentity.ts, rather than twice in two languages.
    title: Option<String>,
    description: Option<String>,
    icon: Option<String>,
    tags: Option<Vec<String>>,
    /// spawn_agent: the complete delegation brief plus launch presentation.
    /// The child starts hidden under its parent's Lineage panel (no forced split);
    /// `placement`, `relativeToPtyId`, and `direction` from older sidecars are
    /// accepted for compatibility.
    agent: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    provider: Option<String>,
    direction: Option<String>,
    /// spawn_agent: run the child as a one-shot task — it reports through
    /// canopy_job_done and Canopy closes its pane when the job is done.
    #[serde(rename = "autoClose")]
    auto_close: Option<bool>,
    /// job_done / close_session: the launching app instance (env
    /// CANOPY_INSTANCE), so a pty id recycled across an app restart can't
    /// close an unrelated tab.
    instance: Option<String>,
    /// mesh_send: files shared with the message, the message it replies to,
    /// and a typed reference ({kind, id}) the history can be queried by.
    items: Option<Vec<MeshItemReq>>,
    #[serde(rename = "replyTo")]
    reply_to: Option<String>,
    #[serde(rename = "ref")]
    mesh_ref: Option<crate::mesh::MeshRef>,
    /// companion_reply: the request id the companion's tag named.
    #[serde(rename = "requestId")]
    request_id: Option<String>,
}

const MAX_AGENT_SPAWN_DEPTH: u8 = 2;
const MAX_AGENT_SPAWN_CHILDREN: usize = 4;
const AGENT_SPAWN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(75);
/// How long after an abandoned agent spawn a new terminal may still be its child.
const ABANDONED_SPAWN_GRACE: std::time::Duration = std::time::Duration::from_secs(120);

/// Ends an agent spawn's bookkeeping however its request future ends, so a
/// dropped request (client gone, handler cancelled) cannot leave an entry that
/// keeps `spawn_pending()` true. Unless `settle`d it counts as abandoned.
struct SpawnGuard<'a> {
    bridge: &'a ContextBridge,
    id: u64,
    settled: bool,
}

impl SpawnGuard<'_> {
    fn settle(&mut self) {
        self.settled = true;
        self.bridge.end_spawn(self.id, false);
    }
}

impl Drop for SpawnGuard<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.bridge.end_spawn(self.id, true);
        }
    }
}

fn next_agent_spawn_depth(
    parent_depth: u8,
    live_children: usize,
    pending_children: usize,
) -> Result<u8, String> {
    if parent_depth >= MAX_AGENT_SPAWN_DEPTH {
        return Err(format!(
            "delegation depth limit reached ({MAX_AGENT_SPAWN_DEPTH}); continue this work yourself or message an existing agent"
        ));
    }
    if live_children + pending_children >= MAX_AGENT_SPAWN_CHILDREN {
        return Err(format!(
            "this agent already has {MAX_AGENT_SPAWN_CHILDREN} live or starting children; finish or close one before spawning another"
        ));
    }
    Ok(parent_depth + 1)
}

/// One shared item as the sender passes it: only the path is required, and the
/// kind is inferred from the extension when absent.
#[derive(serde::Deserialize)]
struct MeshItemReq {
    path: String,
    kind: Option<String>,
    note: Option<String>,
}

async fn action(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(act): Json<Action>,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    let snaps = app.state::<ContextBridge>();
    let msg = match act.kind.as_str() {
        "start_server" => {
            let (Some(dir), Some(command)) = (act.dir.as_deref(), act.command.as_deref()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    "start_server needs dir and command".into(),
                );
            };
            // Resolve the run command by name against the component's published
            // commands, so the agent can pass the friendly name and the UI gets
            // the exact command string to run — and an unknown one is rejected
            // now, with the valid list, instead of silently doing nothing.
            match resolve_command(&snaps, dir, command) {
                Ok((cmdline, component_id, run_command_id)) => {
                    let _ = app.emit(
                        "agent:action",
                        serde_json::json!({
                            "kind": "start_server",
                            "route": dir,
                            "dir": dir,
                            "name": command,
                            "command": cmdline,
                            "componentId": component_id,
                            "runCommandId": run_command_id,
                        }),
                    );
                    format!("Starting \"{command}\" in {dir}. Give it a few seconds, then call canopy_project to see it listening and canopy_server_output for its logs.")
                }
                Err(e) => return (StatusCode::BAD_REQUEST, e),
            }
        }
        "open_preview" => {
            let Some(url) = act.url.as_deref() else {
                return (StatusCode::BAD_REQUEST, "open_preview needs a url".into());
            };
            if !is_previewable_http(url) {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("{url} isn't an http:// or https:// URL — the preview opens web pages"),
                );
            }
            let route = match route_for_project(&app, act.project.as_deref(), act.cwd.as_deref()) {
                Ok(route) => route,
                Err(e) => return (StatusCode::BAD_REQUEST, e),
            };
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "open_preview",
                    "route": route,
                    "url": url,
                    "ptyId": act.pty_id,
                }),
            );
            match act
                .project
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                Some(p) => format!("Opened a preview of {url} in {p}."),
                None => format!("Opened a preview of {url} in Canopy."),
            }
        }
        "stop_server" => {
            let Some(id) = act.pty_id else {
                return (StatusCode::BAD_REQUEST, "stop_server needs ptyId".into());
            };
            if let Err(e) = may_act_on_terminal(&who, id, terminal_role(&app, id), "stop") {
                return (StatusCode::FORBIDDEN, e);
            }
            // A pure backend kill — no UI state to thread, and the pty:exit it
            // triggers updates the tab on its own. Scoped to real Canopy ptys:
            // an id that isn't one is refused, not silently ignored.
            match app.state::<crate::pty::PtyManager>().kill(id) {
                Ok(()) => format!("Stopped terminal {id}."),
                Err(_) => {
                    return (
                        StatusCode::NOT_FOUND,
                        format!("No running Canopy terminal with id {id} (see canopy_project)"),
                    )
                }
            }
        }
        "restart_server" => {
            let Some(id) = act.pty_id else {
                return (StatusCode::BAD_REQUEST, "restart_server needs ptyId".into());
            };
            if app.state::<crate::pty::PtyManager>().get(id).is_none() {
                return (
                    StatusCode::NOT_FOUND,
                    format!("No running Canopy terminal with id {id} (see canopy_project)"),
                );
            }
            if let Err(e) = may_act_on_terminal(&who, id, terminal_role(&app, id), "restart") {
                return (StatusCode::FORBIDDEN, e);
            }
            // Restart reuses the tab (and its command), which only the owning
            // ProjectView can do — route it there. `route` isn't a path here, so
            // App falls back to the single open project / broadcast by ptyId.
            let _ = app.emit(
                "agent:action",
                serde_json::json!({ "kind": "restart_server", "route": "", "ptyId": id }),
            );
            format!("Restarting terminal {id}. Call canopy_server_output shortly to watch it come back up.")
        }
        "job_done" => {
            let status = match act.status.as_deref() {
                Some(s @ ("done" | "blocked")) => s,
                _ => {
                    return (
                        StatusCode::BAD_REQUEST,
                        "job_done needs status: \"done\" (job complete) or \"blocked\" (you need the user)".into(),
                    )
                }
            };
            let Some(summary) = act.summary.as_deref().filter(|s| !s.trim().is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    "job_done needs a summary — one sentence on what happened or what you need"
                        .into(),
                );
            };
            // A sidecar left over from a previous app launch can hold a pty id
            // that now names someone else's terminal: ack it, act on nothing.
            let stale = act
                .instance
                .as_deref()
                .is_some_and(|i| i != crate::pty::instance_token());
            if !stale {
                let identity = who.agent();
                // Keyed by terminal like restart_server: route is empty, App
                // broadcasts, and the ProjectView owning the pty acts.
                let _ = app.emit(
                    "agent:action",
                    serde_json::json!({
                        "kind": "job_done",
                        "route": "",
                        "ptyId": identity.map(|agent| agent.pty_id).or(act.pty_id),
                        "runId": identity.and_then(|agent| agent.run_id.as_deref()),
                        "attemptId": identity.and_then(|agent| agent.attempt_id.as_deref()),
                        "status": status,
                        "summary": summary,
                        "asked": act.asked,
                        "url": act.url,
                        "cwd": act.cwd,
                        "title": act.title,
                        "icon": act.icon,
                        "tags": act.tags,
                    }),
                );
            }
            match status {
                "done" => "Acknowledged — the user has been told. If this terminal is a Canopy micro-task it now closes: say goodbye in one sentence and start nothing new.".to_string(),
                _ => "Noted — Canopy told the user what you need. This session stays open; wait for their reply here.".to_string(),
            }
        }
        "task_named" => {
            // A name is not an outcome: nothing is settled, nothing closes, and
            // an empty call is a no-op rather than an error — an agent that
            // sends only a title has still said something useful.
            if act.title.is_none()
                && act.description.is_none()
                && act.icon.is_none()
                && act.tags.is_none()
            {
                return (
                    StatusCode::BAD_REQUEST,
                    "canopy_name_task needs at least one of title, description, icon or tags"
                        .into(),
                );
            }
            let Some(identity) = who.agent() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent terminal can publish live working status.".into(),
                );
            };
            if let Some(description) = act.description.as_deref() {
                if description.trim().is_empty() {
                    return (
                        StatusCode::BAD_REQUEST,
                        "working-on status needs a non-empty description".into(),
                    );
                }
                if let Err(error) = crate::agents::update_session_working_on(
                    &identity.instance,
                    identity.pty_id,
                    description,
                ) {
                    return (StatusCode::INTERNAL_SERVER_ERROR, error);
                }
            }
            // The credential supplies terminal, instance and cwd. Body fields
            // are intentionally ignored: a display label or claimed pty id is
            // never allowed to become identity.
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "task_named",
                    "route": "",
                    "ptyId": identity.pty_id,
                    "cwd": identity.cwd,
                    "title": act.title,
                    "description": act.description,
                    "icon": act.icon,
                    "tags": act.tags,
                }),
            );
            "Noted — the run name and live description are updated. Carry on with the job."
                .to_string()
        }
        "close_session" => {
            // The id is the sidecar's own CANOPY_PTY, never an argument — an
            // agent has no way to name someone else's terminal here. It still
            // has to be a live Canopy pty of *this* app run: an id from a
            // previous launch names a different terminal now.
            let Some(id) = act.pty_id else {
                return (StatusCode::BAD_REQUEST, "close_session needs ptyId".into());
            };
            let stale = act
                .instance
                .as_deref()
                .is_some_and(|i| i != crate::pty::instance_token());
            if stale || app.state::<crate::pty::PtyManager>().get(id).is_none() {
                return (
                    StatusCode::NOT_FOUND,
                    format!("Terminal {id} isn't a live Canopy terminal in this window — nothing to close"),
                );
            }
            // Keyed by terminal like restart_server: route is empty, App
            // broadcasts, and the ProjectView owning the pty closes the tab
            // once this turn ends.
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "close_session",
                    "route": "",
                    "ptyId": id,
                    "cwd": act.cwd,
                }),
            );
            "Closing this terminal — Canopy waits for your turn to end first. Say goodbye in one sentence, start nothing new, and call no more tools.".to_string()
        }
        "open_file" | "show_diff" => {
            let Some(path) = act.path.as_deref() else {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("{} needs a path", act.kind),
                );
            };
            if !std::path::Path::new(path).is_file() {
                return (
                    StatusCode::NOT_FOUND,
                    format!("{path} isn't a file on this machine"),
                );
            }
            // Outside every workspace (an agent's scratchpad, say) it follows
            // Settings → Privacy → Files outside projects, and never opens a
            // credential folder like ~/.ssh.
            let inside = within_a_workspace(&app, path);
            if !inside {
                let ws = app.state::<crate::fsx::WorkspaceManager>();
                if let Err(reason) = crate::fsx::grant_outside_file(&ws, path) {
                    return (StatusCode::FORBIDDEN, format!("{path}: {reason}"));
                }
            }
            // The file's own directory routes it: an agent naming a path in a
            // project other than its cwd's still lands in the right window. A
            // file outside every project goes to the asking agent's window.
            let route = std::path::Path::new(path)
                .parent()
                .filter(|_| inside)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| act.cwd.clone().unwrap_or_default());
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": act.kind,
                    "route": route,
                    "path": path,
                    "line": act.line,
                }),
            );
            match (act.kind.as_str(), act.line) {
                ("show_diff", _) => format!("Showing {path} as a diff against git HEAD in Canopy."),
                (_, Some(l)) => format!("Opened {path} at line {l} in Canopy."),
                _ => format!("Opened {path} in Canopy."),
            }
        }
        "notify" => {
            let Some(text) = act.text.as_deref() else {
                return (StatusCode::BAD_REQUEST, "notify needs text".into());
            };
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "notify",
                    "route": act.cwd.clone().unwrap_or_default(),
                    // Absent for an agent running outside a Canopy terminal;
                    // the frontend then falls back to routing by cwd.
                    "ptyId": act.pty_id,
                    "text": text,
                    "level": act.level.as_deref().unwrap_or("info"),
                }),
            );
            "Told the user.".to_string()
        }
        "spawn_agent" => {
            if !snaps.agents_may_spawn.load(Ordering::Acquire) {
                return (
                    StatusCode::FORBIDDEN,
                    "Agent delegation is off in Settings → Agents; ask the user to enable ‘Agents may spawn new agent tabs’."
                        .into(),
                );
            }
            let Some(parent) = who.agent().cloned() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent terminal can spawn a child agent; the companion uses canopy_start_session."
                        .into(),
                );
            };
            if !mesh_enabled_for(&app, &who, None, MeshSurface::Send) {
                return (
                    StatusCode::FORBIDDEN,
                    "The mesh is disabled here because Shared context is off.".into(),
                );
            }
            let body = act
                .text
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string);
            let Some(body) = body else {
                return (StatusCode::BAD_REQUEST, "spawn_agent needs a brief".into());
            };
            if body.len() > MAX_MESH_TEXT {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("spawn_agent brief is capped at {} KB", MAX_MESH_TEXT / 1024),
                );
            }
            // The child starts hidden under its parent's Lineage panel rather
            // than splitting the parent's terminal or adding a top-level tab.
            // The user opens and switches between parent/child threads from
            // the right-hand Lineage section whenever they want to inspect one.
            if let Some(dir) = act.direction.as_deref() {
                if !matches!(dir, "left" | "right" | "top" | "bottom") {
                    return (
                        StatusCode::BAD_REQUEST,
                        "direction must be left, right, top or bottom".into(),
                    );
                }
            }
            let live_children = snaps
                .agents
                .lock()
                .unwrap()
                .values()
                .filter(|agent| {
                    agent.instance == parent.instance && agent.parent_pty_id == Some(parent.pty_id)
                })
                .count();
            let pending_children = snaps
                .pending_spawns
                .lock()
                .unwrap()
                .values()
                .filter(|spawn| spawn.parent.key() == parent.key() && spawn.child_pty_id.is_none())
                .count();
            let child_depth =
                match next_agent_spawn_depth(parent.spawn_depth, live_children, pending_children) {
                    Ok(depth) => depth,
                    Err(error) => return (StatusCode::TOO_MANY_REQUESTS, error),
                };
            let id = snaps.next_op.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = tokio::sync::oneshot::channel();
            snaps.pending.lock().unwrap().insert(id, tx);
            snaps.pending_spawns.lock().unwrap().insert(
                id,
                PendingAgentSpawn {
                    parent: parent.clone(),
                    child_depth,
                    child_pty_id: None,
                },
            );
            let mut guard = SpawnGuard {
                bridge: &*snaps,
                id,
                settled: false,
            };
            let delivered = format!("{} {body}", sender_tag(&app, &who, None));
            let _ = app.emit(
                "agent:action",
                serde_json::json!({
                    "kind": "spawn_agent",
                    "route": parent.cwd,
                    "cwd": parent.cwd,
                    "parentPtyId": parent.pty_id,
                    "spawnDepth": child_depth,
                    "opId": id,
                    "text": delivered,
                    "brief": body,
                    "title": act.title,
                    "agent": act.agent,
                    "model": act.model,
                    "effort": act.effort,
                    "provider": act.provider,
                    "placement": "hidden",
                    "relativeToPtyId": parent.pty_id,
                    "autoClose": act.auto_close.unwrap_or(false),
                }),
            );
            return match tokio::time::timeout(AGENT_SPAWN_TIMEOUT, rx).await {
                Ok(Ok((true, data))) => {
                    guard.settle();
                    let Some(child_id) = data.get("ptyId").and_then(|value| value.as_u64()) else {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "Canopy started a child but did not report its terminal id".into(),
                        );
                    };
                    let child_id = child_id as u32;
                    let target_cwd = data
                        .get("cwd")
                        .and_then(|value| value.as_str())
                        .unwrap_or(&parent.cwd)
                        .to_string();
                    // The opening brief uses the same write door as every
                    // other mesh delivery. `record` owns severed-pair
                    // enforcement; treating its Result as an infallible row
                    // here would both fail to compile and, worse, create a
                    // second path that could claim a refused brief landed.
                    let record = match snaps.mesh.record(new_message(
                        &app,
                        &who,
                        child_id,
                        target_cwd,
                        body,
                        Vec::new(),
                        None,
                        None,
                    )) {
                        Ok(record) => record,
                        Err(cut) => {
                            return (
                                StatusCode::CONFLICT,
                                format!(
                                    "Started child agent in terminal {child_id}, but its opening brief was refused because the connection between terminals {} and {} is severed",
                                    cut.from_pty_id, cut.to_pty_id
                                ),
                            )
                        }
                    };
                    snaps.mesh.note_delivery(&record.id, &delivered);
                    snaps.mesh.mark_submitted(&record.id);
                    let agent_label = match (
                        data.get("agentName")
                            .or_else(|| data.get("agent"))
                            .and_then(|v| v.as_str()),
                        data.get("model").and_then(|v| v.as_str()),
                    ) {
                        (Some(cli), Some(model)) => format!(" ({cli}, model {model})"),
                        (Some(cli), None) => format!(" ({cli})"),
                        (None, Some(model)) => format!(" (model {model})"),
                        (None, None) => String::new(),
                    };
                    (
                        StatusCode::OK,
                        format!(
                            "Started child agent{agent_label} in terminal {child_id} as task {} (attempt {}). Opening brief recorded as mesh message {}.",
                            data.get("runId").and_then(|v| v.as_str()).unwrap_or("unknown"),
                            data.get("attemptId").and_then(|v| v.as_str()).unwrap_or("unknown"),
                            record.id,
                        ),
                    )
                }
                Ok(Ok((false, data))) => {
                    guard.settle();
                    (StatusCode::BAD_REQUEST, body_text(data))
                }
                // Nobody answered: the guard abandons the spawn on the way out.
                Ok(Err(_)) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Canopy dropped this agent spawn request".into(),
                ),
                Err(_) => {
                    // The child may still appear: the guard keeps new terminals
                    // from being sealed as roots for a while.
                    (
                        StatusCode::GATEWAY_TIMEOUT,
                        "Canopy did not report the child launch in time; check canopy_agents before retrying"
                            .into(),
                    )
                }
            };
        }
        "message_agent" => {
            let Some(text) = act.text.as_deref() else {
                return (StatusCode::BAD_REQUEST, "message_agent needs text".into());
            };
            if act.pty_id.is_some() && act.name.is_some() {
                return (
                    StatusCode::BAD_REQUEST,
                    "message_agent accepts either ptyId or name, not both".into(),
                );
            }
            let addressed_id = if let Some(id) = act.pty_id {
                Some(id)
            } else if let Some(name) = act.name.as_deref() {
                let caller_cwd = who
                    .agent()
                    .map(|agent| agent.cwd.as_str())
                    .or(act.cwd.as_deref())
                    .unwrap_or_default();
                match terminal_for_name(&app, caller_cwd, name) {
                    Ok(id) => Some(id),
                    Err(error) => return (StatusCode::NOT_FOUND, error),
                }
            } else {
                None
            };
            // The `pr` form names a pull request rather than a terminal, and
            // resolving it is the frontend's job: only it holds the pty→session
            // binding, and only it can reopen an ended conversation or open a
            // tab for a fresh agent. So this hands over rather than answering.
            if addressed_id.is_none() {
                let Some(pr) = act.pr.as_deref() else {
                    return (
                        StatusCode::BAD_REQUEST,
                        "message_agent needs ptyId, name, or pr".into(),
                    );
                };
                // Prepared here, exactly as the ptyId form is. The frontend
                // types this string into a terminal verbatim, so leaving it
                // raw meant the whole route around a PR skipped the flattening,
                // the control-byte stripping and the provenance tag — every
                // property the other branch had just gained.
                let body = sanitize_message(text);
                if body.is_empty() {
                    return (
                        StatusCode::BAD_REQUEST,
                        "message_agent needs text with something in it".into(),
                    );
                }
                if who.cwd().is_some() && !mesh_enabled_for(&app, &who, None, MeshSurface::Send) {
                    return (
                        StatusCode::FORBIDDEN,
                        "The mesh is disabled here because Shared context is off.".into(),
                    );
                }
                // Waited on rather than fired off. The frontend is the only
                // thing that knows whether this landed — it may find no open PR
                // by that number, no project to route it to, or a conversation
                // that cannot be resumed — and an ack that described the
                // intention instead of the outcome is how an agent came to
                // believe it had handed work off that nobody ever received.
                // Same ticket/oneshot machinery the ui ops use.
                let id = snaps.next_op.fetch_add(1, Ordering::Relaxed);
                let (tx, rx) = tokio::sync::oneshot::channel();
                snaps.pending.lock().unwrap().insert(id, tx);
                let _ = app.emit(
                    "agent:action",
                    serde_json::json!({
                        "kind": "message_agent",
                        "route": act.cwd.clone().unwrap_or_default(),
                        "cwd": act.cwd,
                        "pr": pr,
                        "opId": id,
                        "text": body,
                    }),
                );
                // Generous, because the honest answers are the slow ones:
                // reopening an ended conversation waits for the CLI to come up,
                // and a PR with nothing left to reopen gets a fresh agent in a
                // workspace that has to be prepared first.
                return match tokio::time::timeout(MESSAGE_PR_TIMEOUT, rx).await {
                    Ok(Ok((true, data))) => {
                        if data.get("cold").and_then(|v| v.as_bool()) == Some(true) {
                            let route = data.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                            if !mesh_enabled_between(&app, &who, route) {
                                return (StatusCode::FORBIDDEN, mesh_refusal(&app, &who, route));
                            }
                            // Cold PRs become durable task-store runs, not a
                            // PTY write. Start only after the bridge authorizes
                            // the resolved project's mesh scope.
                            let start_id = snaps.next_op.fetch_add(1, Ordering::Relaxed);
                            let (start_tx, start_rx) = tokio::sync::oneshot::channel();
                            snaps.pending.lock().unwrap().insert(start_id, start_tx);
                            let _ = app.emit(
                                "agent:action",
                                serde_json::json!({
                                    "kind": "message_agent_start",
                                    "route": route,
                                    "pr": pr,
                                    "opId": start_id,
                                    "text": body,
                                }),
                            );
                            return match tokio::time::timeout(MESSAGE_PR_TIMEOUT, start_rx).await {
                                Ok(Ok((true, started))) => (
                                    StatusCode::OK,
                                    started
                                        .get("note")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("Started a fresh agent for the PR.")
                                        .to_string(),
                                ),
                                Ok(Ok((false, failed))) => {
                                    (StatusCode::BAD_REQUEST, body_text(failed))
                                }
                                Ok(Err(_)) => (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "Canopy dropped the approved PR start".into(),
                                ),
                                Err(_) => {
                                    snaps.pending.lock().unwrap().remove(&start_id);
                                    (
                                        StatusCode::GATEWAY_TIMEOUT,
                                        format!("Canopy didn't start an agent for {pr} in time"),
                                    )
                                }
                            };
                        }
                        let Some(target_id) = data
                            .get("ptyId")
                            .and_then(|v| v.as_u64())
                            .and_then(|v| u32::try_from(v).ok())
                        else {
                            return (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "Canopy resolved the PR without a target terminal".into(),
                            );
                        };
                        let manager = app.state::<crate::pty::PtyManager>();
                        let Some(target) = manager.get(target_id) else {
                            return (
                                StatusCode::NOT_FOUND,
                                format!("The agent for {pr} stopped before delivery"),
                            );
                        };
                        if !mesh_enabled_between(&app, &who, &target.cwd) {
                            return (StatusCode::FORBIDDEN, mesh_refusal(&app, &who, &target.cwd));
                        }
                        if let Err(e) =
                            may_message_terminal(target_id, terminal_role(&app, target_id))
                        {
                            return (StatusCode::FORBIDDEN, e);
                        }
                        if who.agent().is_some_and(|a| a.pty_id == target_id) {
                            return (
                                StatusCode::BAD_REQUEST,
                                "That's your own terminal — say it to the user instead.".into(),
                            );
                        }
                        let routed = data
                            .get("line")
                            .and_then(|v| v.as_str())
                            .map(sanitize_message)
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| body.clone());
                        let record = match snaps.mesh.record(new_message(
                            &app,
                            &who,
                            target_id,
                            target.cwd.clone(),
                            body.clone(),
                            Vec::new(),
                            None,
                            Some(crate::mesh::MeshRef {
                                kind: "pr".into(),
                                id: pr.to_string(),
                            }),
                        )) {
                            Ok(record) => record,
                            Err(severed) => return severed_refusal(&severed),
                        };
                        let request = mint_companion_request(
                            &app,
                            &who,
                            target_id,
                            &target.cwd,
                            record.to_agent.as_deref(),
                        );
                        let line =
                            format!("{} {routed}", sender_tag(&app, &who, request.as_deref()));
                        if let Err(e) = deliver_line(
                            &app,
                            target_id,
                            target.cwd.clone(),
                            record.id.clone(),
                            &line,
                        ) {
                            if let Some(r) = &request {
                                snaps.companion_requests.cancel(r);
                            }
                            return (StatusCode::BAD_REQUEST, e);
                        }
                        snaps.mesh.note_delivery(&record.id, &line);
                        (
                            StatusCode::OK,
                            format!(
                                "Sent to the agent for {pr} as mesh message {}. {} {}",
                                record.id,
                                data.get("note").and_then(|v| v.as_str()).unwrap_or(""),
                                companion_request_note(request.as_deref()),
                            )
                            .trim()
                            .to_string(),
                        )
                    }
                    Ok(Ok((false, data))) => (StatusCode::BAD_REQUEST, body_text(data)),
                    Ok(Err(_)) => (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Canopy dropped this request".into(),
                    ),
                    Err(_) => {
                        app.state::<ContextBridge>()
                            .pending
                            .lock()
                            .unwrap()
                            .remove(&id);
                        (
                            StatusCode::GATEWAY_TIMEOUT,
                            format!(
                                "Canopy didn't report back on {pr} in time. Whether it was \
                                 delivered is unknown — check canopy_agents for a session working \
                                 on it before sending it again."
                            ),
                        )
                    }
                };
            }
            let Some(id) = addressed_id else {
                return (
                    StatusCode::BAD_REQUEST,
                    "message_agent needs ptyId or name and text".into(),
                );
            };
            // Straight into the other agent's stdin, exactly as if the user had
            // typed it — that IS the interface every agent CLI exposes. Which
            // is also why the target has to be an agent: the check used to be
            // "is there a terminal with this id", and pty ids are small
            // sequential integers, so a message aimed at a plain shell tab was
            // a line of text followed by a return — a command, run as the user.
            let manager = app.state::<crate::pty::PtyManager>();
            let Some(target) = manager.get(id) else {
                return (
                    StatusCode::NOT_FOUND,
                    format!("No running Canopy terminal with id {id} (see canopy_agents)"),
                );
            };
            let target_cwd = target.cwd.clone();
            if !mesh_enabled_between(&app, &who, &target_cwd) {
                return (StatusCode::FORBIDDEN, mesh_refusal(&app, &who, &target_cwd));
            }
            if let Err(e) = may_message_terminal(id, terminal_role(&app, id)) {
                return (StatusCode::FORBIDDEN, e);
            }
            if who.agent().is_some_and(|a| a.pty_id == id) {
                return (
                    StatusCode::BAD_REQUEST,
                    "That's your own terminal — say it to the user instead.".into(),
                );
            }
            // Everything below C0 goes, not just the newlines. The old flatten
            // passed ESC and the rest through untouched, so a message could
            // carry ^C to interrupt the target mid-turn, or CSI sequences that
            // drive its TUI's keybindings rather than landing in its composer.
            let body = sanitize_message(text);
            if body.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    "message_agent needs text with something in it".into(),
                );
            }
            // Minted before the record so the mesh entry can name it: the
            // whole exchange is then one canopy_mesh refKind query away.
            let request = mint_companion_request(
                &app,
                &who,
                id,
                &target_cwd,
                agent_meta(&app, id).1.as_deref(),
            );
            let record = match snaps.mesh.record(new_message(
                &app,
                &who,
                id,
                target_cwd.clone(),
                // What was actually delivered — after flattening and
                // sanitising, not what the sender passed. The record is of
                // the delivery.
                body.clone(),
                Vec::new(),
                None,
                request.as_ref().map(|r| crate::mesh::MeshRef {
                    kind: "companion-request".into(),
                    id: r.clone(),
                }),
            )) {
                Ok(record) => record,
                Err(severed) => {
                    if let Some(r) = &request {
                        snaps.companion_requests.cancel(r);
                    }
                    return severed_refusal(&severed);
                }
            };
            // The receiving agent is told where this came from. Without it a
            // message is indistinguishable from the user typing, so "another
            // agent asked me to do this" was not a thing the target could
            // establish — and anything carried in the message inherited the
            // user's authority by default.
            let line = format!("{} {body}", sender_tag(&app, &who, request.as_deref()));
            if let Err(e) = deliver_line(&app, id, target_cwd, record.id.clone(), &line) {
                if let Some(r) = &request {
                    snaps.companion_requests.cancel(r);
                }
                return (StatusCode::BAD_REQUEST, e);
            }
            if request.is_some() {
                format!(
                    "Sent to terminal {id} as mesh message {rid}. {}",
                    companion_request_note(request.as_deref()),
                    rid = record.id
                )
            } else {
                format!(
                    "Sent to terminal {id} as mesh message {rid}, tagged as coming from you. It \
                     answers in its own session — read its reply with canopy_server_output({id}). \
                     The send is on the mesh: canopy_mesh keeps it, and a reply can name it via \
                     replyTo.",
                    rid = record.id
                )
            }
        }
        "mesh_send" => {
            if act.pty_id.is_some() && act.name.is_some() {
                return (
                    StatusCode::BAD_REQUEST,
                    "mesh_send accepts either ptyId or name, not both".into(),
                );
            }
            let id = if let Some(id) = act.pty_id {
                id
            } else if let Some(name) = act.name.as_deref() {
                let caller_cwd = who
                    .agent()
                    .map(|agent| agent.cwd.as_str())
                    .or(act.cwd.as_deref())
                    .unwrap_or_default();
                match terminal_for_name(&app, caller_cwd, name) {
                    Ok(id) => id,
                    Err(error) => return (StatusCode::NOT_FOUND, error),
                }
            } else {
                return (
                    StatusCode::BAD_REQUEST,
                    "mesh_send needs ptyId or name (a terminal title, description, or id from canopy_agents)"
                        .into(),
                );
            };
            let Some(text) = act.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
                return (StatusCode::BAD_REQUEST, "mesh_send needs text".into());
            };
            if text.len() > MAX_MESH_TEXT {
                return (
                    StatusCode::BAD_REQUEST,
                    format!(
                        "mesh_send text is capped at {} KB — share the rest as a file item",
                        MAX_MESH_TEXT / 1024
                    ),
                );
            }
            let manager = app.state::<crate::pty::PtyManager>();
            let Some(target) = manager.get(id) else {
                return (
                    StatusCode::NOT_FOUND,
                    format!("No running Canopy terminal with id {id} (see canopy_agents)"),
                );
            };
            let target_cwd = target.cwd.clone();
            if !mesh_enabled_between(&app, &who, &target_cwd) {
                return (StatusCode::FORBIDDEN, mesh_refusal(&app, &who, &target_cwd));
            }
            // The same bar as message_agent, because the notice arrives the
            // same way: typed into the target. A shell would run it.
            if let Err(e) = may_message_terminal(id, terminal_role(&app, id)) {
                return (StatusCode::FORBIDDEN, e);
            }
            if who.agent().is_some_and(|a| a.pty_id == id) {
                return (
                    StatusCode::BAD_REQUEST,
                    "That's your own terminal — say it to the user instead.".into(),
                );
            }
            let items = match validate_items(act.items) {
                Ok(items) => items,
                Err(e) => return (StatusCode::BAD_REQUEST, e),
            };
            // A reply must name a message that exists: a dangling replyTo is a
            // typo now, not a thread later.
            if let Some(r) = act.reply_to.as_deref() {
                if snaps.mesh.get(r).is_none() {
                    return (
                        StatusCode::BAD_REQUEST,
                        format!("replyTo \"{r}\" names no mesh message (see canopy_mesh)"),
                    );
                }
            }
            let record = match snaps.mesh.record(new_message(
                &app,
                &who,
                id,
                target_cwd.clone(),
                text.to_string(),
                items,
                act.reply_to.clone(),
                act.mesh_ref.clone(),
            )) {
                Ok(record) => record,
                Err(severed) => return severed_refusal(&severed),
            };
            // The full body lives on the mesh; what lands in the terminal is a
            // one-line notice carrying the id, so the target knows to look —
            // and a 40-line handoff stops arriving as 40 keystroke lines.
            let request =
                mint_companion_request(&app, &who, id, &target_cwd, record.to_agent.as_deref());
            let notice = format!(
                "{} {}",
                sender_tag(&app, &who, request.as_deref()),
                mesh_notice_for(&record)
            );
            if let Err(e) = deliver_line(&app, id, target_cwd, record.id.clone(), &notice) {
                if let Some(r) = &request {
                    snaps.companion_requests.cancel(r);
                }
                return (StatusCode::BAD_REQUEST, e);
            }
            // A failed first PTY write means nothing was delivered. Record the
            // concrete notice only after that write succeeds; `submitted`
            // remains the separate truth about the delayed Return.
            snaps.mesh.note_delivery(&record.id, &notice);
            if request.is_some() {
                format!(
                    "Sent mesh message {rid} to terminal {id}. {}",
                    companion_request_note(request.as_deref()),
                    rid = record.id,
                )
            } else if agent_has_mesh_reader(record.to_agent.as_deref()) {
                format!(
                    "Sent mesh message {rid} to terminal {id}: a one-line notice with the id was \
                     typed into its session, and the full message ({}between you on the mesh). It \
                     can read it with canopy_mesh get {rid} and reply with canopy_mesh_send \
                     replyTo \"{rid}\".",
                    if record.items.is_empty() {
                        "kept "
                    } else {
                        "with its shared items, kept "
                    },
                    rid = record.id,
                )
            } else {
                format!(
                    "Sent mesh message {} to terminal {id}. That CLI has no mesh reader, so its \
                     bounded body and shared file paths were typed inline.",
                    record.id
                )
            }
        }
        "companion_reply" => {
            // The terminal credential is the identity; the request id only
            // says which question this answers. Anything without a terminal —
            // the companion itself, a structured attempt — has nothing to
            // answer with.
            let Some(agent) = who.agent() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only the agent terminal a companion request was sent to can answer it.".into(),
                );
            };
            let Some(id) = act.request_id.as_deref().map(str::trim) else {
                return (
                    StatusCode::BAD_REQUEST,
                    "companion_reply needs requestId — the id in the companion's tag".into(),
                );
            };
            if !crate::companion_requests::valid_id(id) {
                return companion_reply_refusal(
                    &crate::companion_requests::Refusal::Unknown,
                    "(malformed)",
                );
            }
            let body = sanitize_reply(act.text.as_deref().unwrap_or_default());
            if body.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    "companion_reply needs text with something in it".into(),
                );
            }
            match snaps
                .companion_requests
                .answer(id, agent.pty_id, &agent.instance, now_ms())
            {
                Ok(request) => {
                    emit_companion_reply(&app, &request, Some(&body));
                    format!(
                        "Delivered to the companion as your answer to request {id}. The request \
                         is now closed; it relays your answer to whoever asked."
                    )
                }
                Err(refusal) => return companion_reply_refusal(&refusal, id),
            }
        }
        other => return (StatusCode::BAD_REQUEST, format!("unknown action: {other}")),
    };
    (StatusCode::OK, msg)
}

/// A browser-control op (canopy_browser_* tools): drive the embedded preview —
/// navigate, snapshot the DOM, click, type, eval, read the console. Unlike
/// /ctx/action these are request/response: the op is handed to the UI with a
/// ticket id, the handler parks on a oneshot, and the frontend (ultimately the
/// script injected into the previewed page) answers through `browser_result`.
#[derive(serde::Deserialize)]
struct BrowserOp {
    op: String,
    cwd: Option<String>,
    /// The agent terminal issuing the operation. When navigation creates a
    /// preview, this becomes the tab's default feedback destination.
    #[serde(rename = "ptyId")]
    pty_id: Option<u32>,
    /// Which project's preview to drive, by name — for an agent (the
    /// companion) whose cwd is inside none of them.
    #[serde(default)]
    project: Option<String>,
    /// screenshot: browser (default) | ide.
    scope: Option<String>,
    url: Option<String>,
    /// navigate: back | forward | reload (when no url is given).
    action: Option<String>,
    /// resize: CSS viewport dimensions, or reset to fill the preview pane.
    width: Option<u32>,
    height: Option<u32>,
    reset: Option<bool>,
    /// click / type: element address — a snapshot ref or a CSS selector.
    r#ref: Option<u64>,
    selector: Option<String>,
    /// type
    text: Option<String>,
    submit: Option<bool>,
    append: Option<bool>,
    /// point: what to call the thing being pointed at, shown on the cursor.
    label: Option<String>,
    /// eval
    code: Option<String>,
    /// console
    lines: Option<u64>,
    clear: Option<bool>,
    /// snapshot
    max: Option<u64>,
}

/// How long the app + page get to answer a browser op. Covers a preview tab
/// mounting and its page loading; the sidecar's own read timeout is longer.
const BROWSER_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

fn validate_browser_resize(
    width: Option<u32>,
    height: Option<u32>,
    reset: bool,
) -> Result<(), &'static str> {
    if reset {
        return if width.is_none() && height.is_none() {
            Ok(())
        } else {
            Err("resize takes either reset = true or width and height, not both")
        };
    }
    let valid = |n: Option<u32>| n.is_some_and(|n| (200..=7680).contains(&n));
    if valid(width) && valid(height) {
        Ok(())
    } else {
        Err("resize needs width and height between 200 and 7680 CSS pixels, or reset = true")
    }
}

/// An Android device op (canopy_device_* tools).
///
/// Unlike the browser ops, these never round-trip through the frontend: a
/// device is reachable from the backend directly, so an agent can drive one
/// with no device tab open and without depending on a window being on screen.
/// The tab, when there is one, is just another viewer of the same device.
#[derive(serde::Deserialize)]
struct DeviceOp {
    op: String,
    serial: Option<String>,
    #[serde(rename = "projectDir")]
    project_dir: Option<String>,
    x: Option<i32>,
    y: Option<i32>,
    x2: Option<i32>,
    y2: Option<i32>,
    ms: Option<u32>,
    text: Option<String>,
    key: Option<String>,
    package: Option<String>,
    lines: Option<u32>,
    name: Option<String>,
    apk: Option<String>,
}

async fn device(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(op): Json<DeviceOp>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    // Tell the IDE an agent is acting on a device, so a floating phone preview
    // can show "Agent driving". Reading ops (screenshot, snapshot) stay quiet.
    if matches!(op.op.as_str(), "tap" | "type" | "key" | "swipe" | "run") {
        use tauri::Emitter;
        let _ = app.emit(
            "device:agent-op",
            serde_json::json!({ "serial": op.serial, "op": op.op }),
        );
    }
    match run_device_op(op).await {
        Ok(value) => (StatusCode::OK, value.to_string()),
        Err(e) => (StatusCode::BAD_REQUEST, e),
    }
}

/// A device op for an agent in a cloud workspace: its Canopy service relays
/// the op to the IDE that has the workspace open, and the IDE runs it here,
/// on the computer the devices are attached to (remoteExecution/deviceRelay.ts).
#[tauri::command]
pub async fn context_device_op(op: serde_json::Value) -> Result<serde_json::Value, String> {
    let op: DeviceOp = serde_json::from_value(op).map_err(|e| format!("invalid device op: {e}"))?;
    run_device_op(op).await
}

/// One `canopy_device_*` op against this computer's Android tooling.
async fn run_device_op(op: DeviceOp) -> Result<serde_json::Value, String> {
    let dir = op.project_dir.clone();
    let bad = |e: String| -> Result<serde_json::Value, String> { Err(e) };

    // Ops that address the SDK rather than one device resolve no serial.
    if op.op == "list" {
        let status = crate::android::resolve(dir.as_deref());
        let sdk = match &status.sdk {
            Some(s) => s.clone(),
            None => return bad(status.missing.join("; ")),
        };
        let devices = match crate::android::devices(&sdk) {
            Ok(d) => d,
            Err(e) => return bad(e),
        };
        // Absent cmdline-tools this simply has no emulators to report, which is
        // already said in `missing` — no reason to fail the whole listing.
        let avds = crate::android::android_avds(dir.clone()).unwrap_or_default();
        return Ok(serde_json::json!({
            "devices": devices,
            "emulators": avds,
            "missing": status.missing,
        }));
    }
    if op.op == "emulator_start" {
        let Some(name) = op.name.clone() else {
            return bad("emulator_start needs a name (from canopy_device_list)".into());
        };
        return match crate::android::android_emulator_start(dir, name).await {
            Ok(serial) => Ok(serde_json::json!({ "serial": serial })),
            Err(e) => bad(e),
        };
    }
    if op.op == "describe" {
        let Some(project) = dir else {
            return bad("describe needs a projectDir".into());
        };
        return match crate::android::android_describe(project).await {
            Ok(out) => Ok(serde_json::json!({ "describe": out })),
            Err(e) => bad(e),
        };
    }

    // Everything below acts on one device. Naming it is optional while exactly
    // one is attached, which is the common case and saves a round trip.
    let serial = match op.serial.clone() {
        Some(s) if !s.is_empty() => s,
        _ => match crate::android::only_device(dir.as_deref()) {
            Ok(s) => s,
            Err(e) => return bad(e),
        },
    };

    let result: Result<serde_json::Value, String> = match op.op.as_str() {
        "screenshot" => crate::android::screencap_bytes(dir, serial.clone())
            .await
            .map(|bytes| {
                use base64::Engine;
                serde_json::json!({
                    "image": base64::engine::general_purpose::STANDARD.encode(&bytes),
                    "mimeType": "image/png",
                    "serial": serial,
                })
            }),
        "snapshot" => crate::android::android_layout(dir, serial)
            .await
            .map(|json| serde_json::json!({ "layout": json })),
        "foreground" => crate::android::android_foreground(dir, serial)
            .await
            .map(|c| serde_json::json!({ "component": c })),
        "tap" => match (op.x, op.y) {
            (Some(x), Some(y)) => crate::android::android_tap(dir, serial, x, y)
                .await
                .map(|_| serde_json::json!({ "tapped": [x, y] })),
            _ => Err(
                "tap needs x and y in device pixels (canopy_device_snapshot reports the \
                      centre of every node)"
                    .into(),
            ),
        },
        "type" => match op.text.clone() {
            Some(t) => crate::android::android_text(dir, serial, t)
                .await
                .map(|_| serde_json::json!({ "typed": true })),
            None => Err("type needs text".into()),
        },
        "key" => match op.key.clone() {
            Some(k) => crate::android::android_key(dir, serial, k)
                .await
                .map(|_| serde_json::json!({ "pressed": true })),
            None => Err("key needs a keyevent name, e.g. BACK or ENTER".into()),
        },
        "swipe" => match (op.x, op.y, op.x2, op.y2) {
            (Some(x), Some(y), Some(x2), Some(y2)) => {
                crate::android::android_swipe(dir, serial, x, y, x2, y2, op.ms)
                    .await
                    .map(|_| serde_json::json!({ "swiped": true }))
            }
            _ => Err("swipe needs x, y, x2 and y2".into()),
        },
        "logcat" => crate::android::android_logcat(dir, serial, op.package.clone(), op.lines)
            .await
            .map(|log| serde_json::json!({ "logcat": log })),
        "emulator_stop" => crate::android::android_emulator_stop(dir, serial)
            .await
            .map(|_| serde_json::json!({ "stopped": true })),
        "run" => match (op.project_dir.clone(), op.apk.clone()) {
            (Some(project), Some(apk)) => crate::android::android_run(project, apk, serial)
                .await
                .map(|out| serde_json::json!({ "run": out })),
            _ => Err(
                "run needs projectDir and apk (canopy_device_describe reports APK paths)".into(),
            ),
        },
        other => Err(format!("unknown device op: {other}")),
    };

    result
}

async fn browser(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(op): Json<BrowserOp>,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    // Everything checkable without the page is checked here, so the agent gets
    // an immediate 4xx to correct against instead of a UI round-trip.
    match op.op.as_str() {
        "navigate" => match (&op.url, op.action.as_deref()) {
            (Some(u), _) if !is_previewable_http(u) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("{u} isn't an http:// or https:// URL — the preview opens web pages"),
                );
            }
            (Some(_), _) | (None, Some("back" | "forward" | "reload")) => {}
            _ => {
                return (
                    StatusCode::BAD_REQUEST,
                    "navigate needs a url, or action = back | forward | reload".into(),
                )
            }
        },
        "click" | "type" | "point" => {
            if op.r#ref.is_none() && op.selector.is_none() {
                return (
                    StatusCode::BAD_REQUEST,
                    format!(
                        "{} needs a ref (from canopy_browser_snapshot) or a selector",
                        op.op
                    ),
                );
            }
            if op.op == "type" && op.text.is_none() {
                return (StatusCode::BAD_REQUEST, "type needs text".into());
            }
        }
        "resize" => {
            if let Err(message) =
                validate_browser_resize(op.width, op.height, op.reset.unwrap_or(false))
            {
                return (StatusCode::BAD_REQUEST, message.into());
            }
        }
        "eval" => {
            if op.code.as_deref().map_or(true, |c| c.trim().is_empty()) {
                return (StatusCode::BAD_REQUEST, "eval needs code".into());
            }
        }
        // `network` used to be answered here, from the preview proxy's own
        // request log. The webview engine has no proxy to log anything, so the
        // page collects its own traffic (see preview_picker.js) and this became
        // an ordinary page round-trip like the rest. `/ctx/network` below still
        // reads the proxy log directly, for a preview running that engine.
        "snapshot" | "console" | "network" => {}
        "screenshot" => {
            if !matches!(op.scope.as_deref(), None | Some("browser") | Some("ide")) {
                return (
                    StatusCode::BAD_REQUEST,
                    "scope must be browser or ide".into(),
                );
            }
        }
        other => {
            return (
                StatusCode::BAD_REQUEST,
                format!("unknown browser op: {other}"),
            )
        }
    }

    // Which window's preview this drives. Checked before a ticket is minted:
    // an unknown project name must come back as an error the agent can read,
    // not as a request nobody answers until the timeout.
    let route = if op.op == "screenshot" && op.scope.as_deref() == Some("ide") {
        op.cwd.clone().unwrap_or_default()
    } else {
        match route_for_project(&app, op.project.as_deref(), op.cwd.as_deref()) {
            Ok(route) => route,
            Err(e) => return (StatusCode::BAD_REQUEST, e),
        }
    };

    let bridge = app.state::<ContextBridge>();
    let id = bridge.next_op.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    bridge.pending.lock().unwrap().insert(id, tx);

    let _ = app.emit(
        "agent:browser",
        serde_json::json!({
            "id": id,
            "op": op.op,
            "route": route,
            "ptyId": op.pty_id,
            "attemptId": who.attempt_id(),
            "scope": op.scope,
            "url": op.url,
            "action": op.action,
            "width": op.width,
            "height": op.height,
            "reset": op.reset,
            "ref": op.r#ref,
            "selector": op.selector,
            "text": op.text,
            "label": op.label,
            "submit": op.submit,
            "append": op.append,
            "code": op.code,
            "lines": op.lines,
            "clear": op.clear,
            "max": op.max,
        }),
    );

    match tokio::time::timeout(BROWSER_OP_TIMEOUT, rx).await {
        Ok(Ok((true, data))) => (StatusCode::OK, body_text(data)),
        Ok(Ok((false, data))) => (StatusCode::BAD_REQUEST, body_text(data)),
        // Sender dropped without answering — shouldn't happen, but don't hang.
        Ok(Err(_)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "the preview dropped this request".into(),
        ),
        Err(_) => {
            app.state::<ContextBridge>()
                .pending
                .lock()
                .unwrap()
                .remove(&id);
            (
                StatusCode::GATEWAY_TIMEOUT,
                "The preview didn't answer in time. The page may still be loading, or the \
                 Canopy window may be busy — try again, or call canopy_project to check the \
                 server is running."
                    .into(),
            )
        }
    }
}

/// The request/response ops that need something only the running UI can answer:
/// the language server it keeps warm (diagnostics, references, definition), the
/// trackers it holds keys for (tickets, reviews), a question put to the user, a
/// picture of the previewed page. Same ticket/oneshot machinery as the browser
/// ops — the frontend answers through `browser_result` — but with a per-op
/// deadline, because "ask the user" and "read a marker" are not the same wait.
#[derive(serde::Deserialize)]
struct UiOp {
    op: String,
    cwd: Option<String>,
    /// The agent terminal issuing the operation. A question uses this to take
    /// the user back to the exact session waiting for the answer.
    #[serde(rename = "ptyId")]
    pty_id: Option<u32>,
    /// diagnostics / references / definition / hover / symbols: where to look.
    path: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    symbol: Option<String>,
    /// symbols: a name to search the workspace for, instead of a file to outline.
    query: Option<String>,
    /// diagnostics: how long the caller is prepared to wait. The edit hook asks
    /// for a couple of seconds; without it a cold server would stall the agent's
    /// loop behind an index it never asked for.
    #[serde(rename = "waitMs")]
    wait_ms: Option<u64>,
    /// ask: the question, its options, and how long the agent will hold.
    question: Option<String>,
    #[serde(default)]
    options: Vec<String>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
    /// vault: list | fill | read.
    #[serde(rename = "vaultOp")]
    vault_op: Option<String>,
    /// vault: a specific entry, when the agent has already listed them.
    #[serde(rename = "entryId")]
    entry_id: Option<String>,
    /// The companion's cross-project ops. Scoped to one project by name when
    /// given; every one of them answers for the whole workspace otherwise,
    /// which is the point of the companion having them at all.
    project: Option<String>,
    /// machine: which machine-channel op (list, run, sync, copy, workflow) and
    /// its arguments, relayed to the window as they are.
    #[serde(rename = "machineOp")]
    machine_op: Option<String>,
    #[serde(rename = "machineArgs")]
    machine_args: Option<serde_json::Value>,
    /// confirm: what the agent proposes to do, and the specifics the user needs
    /// in order to judge it.
    action: Option<String>,
    detail: Option<String>,
    /// open_project: one line the user sees explaining why their window moved.
    why: Option<String>,
    /// start_session: which component to work in, the brief the new agent is
    /// given, what to call the run, and which CLI to run it on.
    dir: Option<String>,
    prompt: Option<String>,
    label: Option<String>,
    agent: Option<String>,
    /// workspace_search: how many rows to return.
    limit: Option<u32>,
    /// Companion PR operations. The repo path is checked against the workspace
    /// by the UI before any existing GitHub command is called.
    repo: Option<String>,
    number: Option<u64>,
    #[serde(rename = "includeDiff")]
    include_diff: Option<bool>,
    #[serde(rename = "includeLogs")]
    include_logs: Option<bool>,
    body: Option<String>,
    review: Option<String>,
    #[serde(default)]
    reviewers: Vec<String>,
    #[serde(rename = "threadId")]
    thread_id: Option<String>,
    resolved: Option<bool>,
    method: Option<String>,
    enable: Option<bool>,
    #[serde(rename = "deleteBranch")]
    delete_branch: Option<bool>,
    /// mesh_submit: who on the team the job goes to ("me" for this account's
    /// other machine), and optionally which of their devices. Absent means a
    /// workspace in this window, named by `project`.
    member: Option<String>,
    device: Option<String>,
    /// mesh_message_cloud: the target agent's terminal in the cloud workspace.
    #[serde(rename = "targetPtyId")]
    target_pty_id: Option<u32>,
    #[serde(rename = "replyTo")]
    reply_to: Option<String>,
    /// mesh_message_cloud / mesh_submit: the send's id. A retry that reuses it
    /// is answered by the first attempt instead of being delivered again.
    #[serde(rename = "requestId")]
    request_id: Option<String>,
    /// mesh_submit: repositories the job is about, as the agent named them
    /// (`owner/name` or a clone URL); the first is where it should run. The
    /// frontend parses them; the bridge only bounds how much it forwards.
    #[serde(default)]
    repos: Vec<String>,
}

/// The most repositories one mesh job may name, and how long each name may be.
const MAX_MESH_JOB_REPOS: usize = 5;
const MAX_MESH_JOB_REPO_LEN: usize = 300;

/// The repository a mesh job's submitter is working in, read from the
/// submitting terminal's own directory (the credential's, never the body's):
/// origin's URL, the folder inside the repo, and the branch. The frontend
/// reduces the URL to host + `owner/name` before anything leaves the machine,
/// so no local path is ever sent. None when the directory is not a checkout
/// with an origin.
fn sender_repo(cwd: &str) -> Option<serde_json::Value> {
    let git = |args: &[&str]| -> Option<String> {
        let mut command = std::process::Command::new("git");
        command.arg("-C").arg(cwd).args(args);
        let out = crate::process_capture::output(
            &mut command,
            crate::process_capture::DEFAULT_STREAM_MAX,
        )
        .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let origin = git(&["remote", "get-url", "origin"]).filter(|o| !o.is_empty())?;
    let path = git(&["rev-parse", "--show-prefix"]).unwrap_or_default();
    // Detached HEAD has no branch to name; an unborn one still does.
    let branch = git(&["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_default();
    Some(serde_json::json!({
        "origin": origin,
        "path": path.trim_end_matches('/'),
        "branch": branch,
    }))
}

/// The mesh sends below reach the network through every team session, each a
/// directory lookup and an encrypted relay POST of up to 20s. Their deadlines
/// outlast that so a send is not reported as failed and then delivered.
const MESH_MESSAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);
const MESH_SUBMIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(150);

/// A caller-supplied send id, or a fresh one. Ids are opaque tokens the
/// frontend uses as the message/job id, so only a short safe alphabet passes.
fn mesh_request_id(supplied: Option<&str>) -> Result<String, String> {
    match supplied.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) if id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => {
            Ok(id.to_string())
        }
        Some(_) => Err("requestId must be the id a timed-out send returned".into()),
        None => {
            let mut bytes = [0u8; 16];
            getrandom::getrandom(&mut bytes).map_err(|e| e.to_string())?;
            Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
        }
    }
}

/// The longest job brief the mesh carries. A team envelope holds 32 KB of
/// payload, and the brief shares it with the job's routing fields.
const MAX_MESH_JOB_BRIEF: usize = 16 * 1024;
/// A Teams chat message's text limit in bytes (teamMessaging's 16000), less
/// room for the line naming the agent that sent it.
const MAX_TEAM_MESSAGE: usize = 15_500;

const UI_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
/// PR reads shell out to GitHub and failing logs may require several downloads.
/// Keep the bridge alive past git.rs's network ceilings so a write never lands
/// after its caller was told it failed and invited to retry.
const PR_UI_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);
/// A question waits on a human, so it gets minutes — bounded so a forgotten
/// dialog can't pin an agent forever.
const MAX_ASK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);
/// Reaching whoever raised a pull request can mean resuming an ended
/// conversation, or preparing a workspace for a fresh agent. Long enough to
/// cover both, short enough that a window that never answers is not forever.
const MESSAGE_PR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// A machine-channel op can be a workflow of several long runs.
const MACHINE_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3 * 60 * 60 + 60);

async fn ui_op(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Json(op): Json<UiOp>,
) -> (StatusCode, String) {
    let Some(who) = caller(&app, &headers) else {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    };
    // The terminal a mesh job reports back to. Taken from the credential, never
    // the body: every later step of the job is typed into this terminal.
    let mut submitter: Option<u32> = None;
    let mut from_name: Option<String> = None;
    let mut request_id: Option<String> = None;
    let mut submitter_repo: Option<serde_json::Value> = None;
    let deadline = match op.op.as_str() {
        "mesh_targets" | "team_people" => UI_OP_TIMEOUT,
        // Posts into the user's encrypted Teams chat, as the user. Only an
        // agent terminal may, so the message can say which agent wrote it.
        "team_send" => {
            let Some(agent) = who.agent() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent terminal can post in Teams chat.".into(),
                );
            };
            let text = op.prompt.as_deref().unwrap_or_default();
            if text.trim().is_empty() {
                return (StatusCode::BAD_REQUEST, "team_send needs text".into());
            }
            if text.len() > MAX_TEAM_MESSAGE {
                return (
                    StatusCode::BAD_REQUEST,
                    format!(
                        "a Teams message is capped at {} KB — share the detail as a file or split it",
                        MAX_TEAM_MESSAGE / 1000
                    ),
                );
            }
            if op.member.as_deref().map_or(true, |m| m.trim().is_empty())
                && op.reply_to.as_deref().map_or(true, |r| r.trim().is_empty())
            {
                return (
                    StatusCode::BAD_REQUEST,
                    "team_send needs `to` (a teammate, or \"channel\") or `replyTo`".into(),
                );
            }
            // The agent named in the message's footer is this terminal's.
            submitter = Some(agent.pty_id);
            std::time::Duration::from_secs(30)
        }
        "mesh_message_cloud" => {
            let Some(agent) = who.agent() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent terminal can message a cloud workspace's agents.".into(),
                );
            };
            if op.prompt.as_deref().map_or(true, |t| t.trim().is_empty()) {
                return (StatusCode::BAD_REQUEST, "a mesh message needs text".into());
            }
            // The agent's reply is typed into this terminal.
            submitter = Some(agent.pty_id);
            from_name = agent_meta(&app, agent.pty_id).0;
            request_id = match mesh_request_id(op.request_id.as_deref()) {
                Ok(id) => Some(id),
                Err(e) => return (StatusCode::BAD_REQUEST, e),
            };
            MESH_MESSAGE_TIMEOUT
        }
        "mesh_submit" => {
            let Some(agent) = who.agent() else {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent terminal can submit a mesh job — its updates are delivered back to that terminal."
                        .into(),
                );
            };
            let brief = op.prompt.as_deref().map(str::trim).unwrap_or_default();
            if brief.is_empty() {
                return (StatusCode::BAD_REQUEST, "mesh_submit needs a brief".into());
            }
            if brief.len() > MAX_MESH_JOB_BRIEF {
                return (
                    StatusCode::BAD_REQUEST,
                    format!(
                        "a job brief is capped at {} KB — put the detail in a file the receiver can reach, or split the job",
                        MAX_MESH_JOB_BRIEF / 1024
                    ),
                );
            }
            if op.repos.len() > MAX_MESH_JOB_REPOS
                || op.repos.iter().any(|r| r.len() > MAX_MESH_JOB_REPO_LEN)
            {
                return (
                    StatusCode::BAD_REQUEST,
                    format!(
                        "a job names at most {MAX_MESH_JOB_REPOS} repositories, each as owner/name or its clone URL"
                    ),
                );
            }
            submitter = Some(agent.pty_id);
            request_id = match mesh_request_id(op.request_id.as_deref()) {
                Ok(id) => Some(id),
                Err(e) => return (StatusCode::BAD_REQUEST, e),
            };
            // The project the job belongs to travels with it, so the receiver
            // can run it in its own checkout of the same repository.
            let cwd = agent.cwd.clone();
            submitter_repo = tokio::task::spawn_blocking(move || sender_repo(&cwd))
                .await
                .ok()
                .flatten();
            // Starting a local job waits on a launch (bounded at 60s by the
            // frontend); a remote one on the encrypted send.
            MESH_SUBMIT_TIMEOUT
        }
        "diagnostics" | "tickets" => UI_OP_TIMEOUT,
        // Shells out to GitHub once per repo, and for a caller that is in no
        // project that is every repo in the workspace.
        "reviews" => PR_UI_OP_TIMEOUT,
        "references" | "definition" | "hover" => {
            if op.path.is_none() {
                return (StatusCode::BAD_REQUEST, format!("{} needs a path", op.op));
            }
            if op.symbol.is_none() && op.line.is_none() {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("{} needs a symbol, or a line and column", op.op),
                );
            }
            UI_OP_TIMEOUT
        }
        "symbols" => {
            if op.query.as_deref().map_or(true, |q| q.trim().is_empty()) && op.path.is_none() {
                return (
                    StatusCode::BAD_REQUEST,
                    "symbols needs a query to search for, or a path to outline".into(),
                );
            }
            UI_OP_TIMEOUT
        }
        "ask" => {
            if op.question.as_deref().map_or(true, |q| q.trim().is_empty()) {
                return (StatusCode::BAD_REQUEST, "ask needs a question".into());
            }
            op.timeout_ms
                .map(std::time::Duration::from_millis)
                .unwrap_or(std::time::Duration::from_secs(120))
                .min(MAX_ASK_TIMEOUT)
        }
        "vault" => {
            match op.vault_op.as_deref().unwrap_or("list") {
                "list" | "fill" | "read" => {}
                other => {
                    return (
                        StatusCode::BAD_REQUEST,
                        format!("unknown vault op: {other} (list, fill or read)"),
                    )
                }
            }
            // A fill the user has not approved yet puts a prompt on screen, so
            // this waits on a person exactly like `ask` does.
            MAX_ASK_TIMEOUT
        }
        // These read state the app already holds, so they answer as fast as the
        // language-server ops do.
        "workspace" | "workspace_git" | "workspace_agents" | "open_project" => UI_OP_TIMEOUT,
        // These delegate to GitHub. A details call can download several failing
        // logs, and writes must not time out locally while the remote succeeds.
        "workspace_prs" | "pr_details" | "pr_action" => PR_UI_OP_TIMEOUT,
        // Starting a session waits on the app: a project to open or wake, a
        // worktree to prepare, a CLI to come up. The frontend bounds it and
        // answers either way, so this only has to outlast that.
        "start_session" => {
            if op.prompt.as_deref().map_or(true, |p| p.trim().is_empty()) {
                return (
                    StatusCode::BAD_REQUEST,
                    "start_session needs a prompt: what the session should do".into(),
                );
            }
            if op.dir.as_deref().map_or(true, |d| d.trim().is_empty())
                && op.project.as_deref().map_or(true, |p| p.trim().is_empty())
            {
                return (
                    StatusCode::BAD_REQUEST,
                    "start_session needs dir (a component path from canopy_workspace) or project"
                        .into(),
                );
            }
            MAX_ASK_TIMEOUT
        }
        "workspace_search" => {
            if op.query.as_deref().map_or(true, |q| q.trim().is_empty()) {
                return (
                    StatusCode::BAD_REQUEST,
                    "workspace_search needs a query".into(),
                );
            }
            UI_OP_TIMEOUT
        }
        // The companion asking permission. Waits on a person, exactly like
        // `ask` — and for the same reason it must not time out early: an agent
        // that stops waiting does not know whether it may proceed.
        "confirm" => {
            if op.action.as_deref().map_or(true, |a| a.trim().is_empty()) {
                return (StatusCode::BAD_REQUEST, "confirm needs an action".into());
            }
            op.timeout_ms
                .map(std::time::Duration::from_millis)
                .unwrap_or(std::time::Duration::from_secs(120))
                .min(MAX_ASK_TIMEOUT)
        }
        // Run, sync or copy between the user's machines, or a whole workflow
        // of those. The window always answers (a result or a reason), so this
        // only has to outlast the longest workflow; the caller holds its own,
        // tighter, per-op timeout.
        "machine" => {
            match op.machine_op.as_deref() {
                Some("list" | "run" | "sync" | "copy" | "workflow") => {}
                other => {
                    return (
                        StatusCode::BAD_REQUEST,
                        format!("unknown machine op: {}", other.unwrap_or("(none)")),
                    )
                }
            }
            // The repository worked on is the caller's own: a caller with no
            // working directory (not a session) has none.
            if who.cwd().is_none() {
                return (
                    StatusCode::FORBIDDEN,
                    "Only a Canopy agent session can use the machine tools.".into(),
                );
            }
            MACHINE_OP_TIMEOUT
        }
        other => return (StatusCode::BAD_REQUEST, format!("unknown ui op: {other}")),
    };

    let bridge = app.state::<ContextBridge>();
    let id = bridge.next_op.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    bridge.pending.lock().unwrap().insert(id, tx);

    let mut payload = serde_json::json!({
        "id": id,
        "op": op.op,
        "route": op.cwd.clone().unwrap_or_default(),
        "ptyId": submitter.or(op.pty_id),
        "instance": crate::pty::instance_token(),
        "member": op.member,
        "device": op.device,
        "path": op.path,
        "line": op.line,
        "column": op.column,
        "symbol": op.symbol,
        "query": op.query,
        "waitMs": op.wait_ms,
        "question": op.question,
        "options": op.options,
        "vaultOp": op.vault_op,
        "entryId": op.entry_id,
        "project": op.project,
        "action": op.action,
        "detail": op.detail,
        "why": op.why,
        "dir": op.dir,
        "prompt": op.prompt,
        "label": op.label,
        "agent": op.agent,
        "limit": op.limit,
        "repo": op.repo,
        "number": op.number,
        "includeDiff": op.include_diff,
        "includeLogs": op.include_logs,
        "body": op.body,
        "review": op.review,
        "reviewers": op.reviewers,
        "threadId": op.thread_id,
        "resolved": op.resolved,
        "method": op.method,
        "enable": op.enable,
        "deleteBranch": op.delete_branch,
    });
    // Set apart from the literal above, which is at serde_json's macro limit.
    if op.op == "machine" {
        payload["machineOp"] = serde_json::json!(op.machine_op);
        payload["machineArgs"] = op.machine_args.clone().unwrap_or(serde_json::Value::Null);
    }
    payload["targetPtyId"] = serde_json::json!(op.target_pty_id);
    payload["replyTo"] = serde_json::json!(op.reply_to);
    payload["requestId"] = serde_json::json!(request_id);
    if op.op == "mesh_submit" {
        payload["repos"] = serde_json::json!(op.repos);
        payload["senderRepo"] = submitter_repo.unwrap_or(serde_json::Value::Null);
    }
    if let Some(name) = from_name {
        payload["fromName"] = name.into();
    }
    if op.op == "machine" {
        if let Some(payload) = bridge.machine_op_begin(id, payload) {
            let _ = app.emit("agent:ui", payload);
        } else {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(MACHINE_OP_HELD_LIMIT).await;
                if let Some(tx) = app.state::<ContextBridge>().machine_op_lapse(id) {
                    let _ = tx.send((
                        false,
                        serde_json::Value::String(MACHINE_OP_NOT_TAKEN.into()),
                    ));
                }
            });
        }
    } else {
        let _ = app.emit("agent:ui", payload);
    }

    let answer = tokio::time::timeout(deadline, rx).await;
    if op.op == "machine" {
        app.state::<ContextBridge>().machine_op_end(id);
    }
    match answer {
        Ok(Ok((true, data))) => (StatusCode::OK, body_text(data)),
        Ok(Ok((false, data))) => (StatusCode::BAD_REQUEST, body_text(data)),
        Ok(Err(_)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Canopy dropped this request".into(),
        ),
        Err(_) => {
            app.state::<ContextBridge>()
                .pending
                .lock()
                .unwrap()
                .remove(&id);
            if let Some(request) = &request_id {
                return (
                    StatusCode::GATEWAY_TIMEOUT,
                    format!(
                        "The send did not confirm within {}s, so its outcome is unknown: it may still be delivered, and a reply or job update would arrive in this terminal tagged with id {request}. Do not send it again as new. To retry, pass requestId \"{request}\" — the same id is never delivered twice.",
                        deadline.as_secs()
                    ),
                );
            }
            let why = if op.op == "machine" {
                "The Canopy window did not answer in time, so the outcome is unknown: look at the machine before trying again."
            } else if op.op == "pr_action" {
                "The GitHub action did not finish in time. Its outcome is unknown — inspect the pull request before deciding whether to try anything again."
            } else if op.op == "ask" || op.op == "vault" || op.op == "confirm" {
                "The user didn't answer in time — carry on without them, or ask again."
            } else {
                "Canopy didn't answer in time. The window may be busy, or the language server \
                 may still be warming up — try again."
            };
            (StatusCode::GATEWAY_TIMEOUT, why.into())
        }
    }
}

/// Block until a terminal does something worth waking up for: prints a matching
/// line, starts listening on a port, or goes quiet. The alternative is the agent
/// polling canopy_server_output in a loop, which costs a turn and a few hundred
/// tokens per look — the supervisor can just wait.
#[derive(serde::Deserialize)]
struct WaitParams {
    server: u32,
    /// Substring to wait for in new output (case-insensitive).
    pattern: Option<String>,
    /// listening | idle | output (default: pattern when given, else listening).
    until: Option<String>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
    /// idle: how long the output must stay quiet to count.
    #[serde(rename = "idleMs")]
    idle_ms: Option<u64>,
}

const WAIT_POLL: std::time::Duration = std::time::Duration::from_millis(250);

async fn wait(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Query(p): Query<WaitParams>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let ptys = app.state::<crate::pty::PtyManager>();
    let read = |id: u32| {
        ptys.scrollback_tail(id, MAX_OUTPUT_BYTES)
            .map(|b| strip_ansi(&b))
    };
    let Some(initial) = read(p.server) else {
        return (
            StatusCode::NOT_FOUND,
            format!(
                "no running terminal with id {} — it may have exited",
                p.server
            ),
        );
    };
    let until = p.until.clone().unwrap_or_else(|| {
        if p.pattern.is_some() {
            "output".into()
        } else {
            "listening".into()
        }
    });
    let timeout =
        std::time::Duration::from_millis(p.timeout_ms.unwrap_or(60_000).clamp(1_000, 600_000));
    let idle_for = std::time::Duration::from_millis(p.idle_ms.unwrap_or(2_000).clamp(200, 60_000));
    let needle = p.pattern.as_deref().map(str::to_lowercase);

    // Everything is measured against what was already on screen when the call
    // arrived, so a pattern that matched an hour ago doesn't return instantly.
    let mut base = initial.chars().count();
    let mut last_len = base;
    let mut last_change = std::time::Instant::now();
    let started = std::time::Instant::now();

    loop {
        let Some(text) = read(p.server) else {
            return (
                StatusCode::OK,
                format!("Terminal {} exited while waiting.", p.server),
            );
        };
        let len = text.chars().count();
        // Scrollback rolls; when it does, the old offset points past the start.
        if len < base {
            base = 0;
        }
        if len != last_len {
            last_len = len;
            last_change = std::time::Instant::now();
        }
        let fresh: String = text.chars().skip(base).collect();

        match until.as_str() {
            "output" => {
                if let Some(n) = &needle {
                    if let Some(line) = fresh
                        .lines()
                        .find(|l| l.to_lowercase().contains(n.as_str()))
                    {
                        return (
                            StatusCode::OK,
                            format!(
                                "Matched after {:.1}s:\n{line}\n\n--- new output ---\n{}",
                                started.elapsed().as_secs_f32(),
                                tail_lines(&fresh, 40)
                            ),
                        );
                    }
                } else if !fresh.trim().is_empty() {
                    return (
                        StatusCode::OK,
                        format!(
                            "New output after {:.1}s:\n{}",
                            started.elapsed().as_secs_f32(),
                            tail_lines(&fresh, 40)
                        ),
                    );
                }
            }
            "listening" => {
                let ports: Vec<u16> = app
                    .state::<crate::agents::StatsCache>()
                    .0
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|s| s.id == p.server)
                    .map(|s| s.ports.clone())
                    .unwrap_or_default();
                if !ports.is_empty() {
                    return (
                        StatusCode::OK,
                        format!(
                            "Terminal {} is listening on {} after {:.1}s. Open it with \
                             canopy_browser_navigate (http://localhost:{}).",
                            p.server,
                            ports
                                .iter()
                                .map(|x| x.to_string())
                                .collect::<Vec<_>>()
                                .join(", "),
                            started.elapsed().as_secs_f32(),
                            ports[0]
                        ),
                    );
                }
            }
            "idle" => {
                if last_change.elapsed() >= idle_for {
                    return (
                        StatusCode::OK,
                        format!(
                            "Quiet for {:.1}s (waited {:.1}s). Last output:\n{}",
                            last_change.elapsed().as_secs_f32(),
                            started.elapsed().as_secs_f32(),
                            tail_lines(&text, 40)
                        ),
                    );
                }
            }
            other => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("unknown wait target: {other} (use output | listening | idle)"),
                )
            }
        }

        if started.elapsed() >= timeout {
            return (
                StatusCode::OK,
                format!(
                    "Gave up after {:.0}s waiting for {until}{}. Last output:\n{}",
                    timeout.as_secs_f32(),
                    needle
                        .as_ref()
                        .map(|n| format!(" matching \"{n}\""))
                        .unwrap_or_default(),
                    tail_lines(&text, 40)
                ),
            );
        }
        tokio::time::sleep(WAIT_POLL).await;
    }
}

fn tail_lines(text: &str, n: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(n)..].join("\n")
}

/// A result payload as an HTTP body: strings verbatim, JSON otherwise.
fn body_text(data: serde_json::Value) -> String {
    match data {
        serde_json::Value::String(s) => s,
        other => other.to_string(),
    }
}

/// The preview proxy's request log — served straight from PreviewManager.
fn network_response(app: &tauri::AppHandle, url: Option<&str>) -> (StatusCode, String) {
    let previews = app.state::<crate::preview::PreviewManager>();
    let origin = match url {
        Some(u) => match origin_of(u) {
            Some(o) => Some(o),
            None => return (StatusCode::BAD_REQUEST, format!("not an http:// URL: {u}")),
        },
        None => None,
    };
    match previews.network_log(origin.as_deref(), 100) {
        Some(log) => (StatusCode::OK, log.to_string()),
        None => {
            let running = previews.origins();
            let hint = if running.is_empty() {
                "no preview is open — open one with canopy_browser_navigate first".to_string()
            } else {
                format!("previews are open for: {}", running.join(", "))
            };
            (
                StatusCode::NOT_FOUND,
                format!(
                    "no preview proxy for {} ({hint})",
                    origin.unwrap_or_default()
                ),
            )
        }
    }
}

#[derive(serde::Deserialize)]
struct NetworkParams {
    url: Option<String>,
}

async fn network(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Query(params): Query<NetworkParams>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    network_response(&app, params.url.as_deref())
}

/// `http://host:port/...` → `http://host:port` (the proxy map's key shape).
fn origin_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    Some(format!("http://{authority}"))
}

/// Look up a component's run command by name in the published snapshots,
/// returning its command line and stable project IDs. Errs (with the available names) when the
/// directory isn't a known component or the name isn't one of its commands.
fn resolve_command(
    bridge: &ContextBridge,
    dir: &str,
    name: &str,
) -> Result<(String, Option<String>, Option<String>), String> {
    let snaps = bridge.snapshots.lock().unwrap();
    for project in snaps.values() {
        let Some(components) = project.get("components").and_then(|c| c.as_array()) else {
            continue;
        };
        for comp in components {
            if comp.get("path").and_then(|p| p.as_str()) != Some(dir) {
                continue;
            }
            let commands = comp.get("commands").and_then(|c| c.as_array());
            let names: Vec<&str> = commands
                .into_iter()
                .flatten()
                .filter_map(|c| c.get("name").and_then(|n| n.as_str()))
                .collect();
            let found = comp
                .get("commands")
                .and_then(|c| c.as_array())
                .into_iter()
                .flatten()
                .find(|c| c.get("name").and_then(|n| n.as_str()) == Some(name));
            return match found {
                Some(cmd) => match cmd.get("command").and_then(|v| v.as_str()) {
                    Some(line) => Ok((
                        line.to_string(),
                        comp.get("id")
                            .and_then(|value| value.as_str())
                            .map(str::to_string),
                        cmd.get("id")
                            .and_then(|value| value.as_str())
                            .map(str::to_string),
                    )),
                    None => Err(format!("\"{name}\" has no command line in {dir}")),
                },
                None => Err(format!(
                    "\"{name}\" isn't a run command of {dir}. Configured commands: {}",
                    if names.is_empty() {
                        "(none)".into()
                    } else {
                        names.join(", ")
                    }
                )),
            };
        }
    }
    Err(format!(
        "{dir} isn't a component of any open Canopy project (call canopy_project for the list)"
    ))
}

/// A URL the embedded preview will accept: any http(s) page with a host.
///
/// It used to be loopback-only, on the theory that a preview is a dev server.
/// It isn't only that — a staging deployment, a hosted docs page, an API
/// console are all things an agent is asked to open and look at — and the proxy
/// serves a remote origin the same way it serves localhost. What stays out is
/// the schemes that aren't a page: file://, data:, javascript:.
fn is_previewable_http(url: &str) -> bool {
    let rest = match url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
    {
        Some(r) => r,
        None => return false,
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty() && !host.starts_with(':')
}

#[derive(serde::Deserialize)]
struct OutputParams {
    lines: Option<usize>,
}

async fn server_output(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<u32>,
    Query(params): Query<OutputParams>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    let Some(raw) = app
        .state::<crate::pty::PtyManager>()
        .scrollback_tail(id, MAX_OUTPUT_BYTES)
    else {
        return (
            StatusCode::NOT_FOUND,
            format!("no running terminal with id {id} — it may have exited"),
        );
    };
    let text = strip_ansi(&raw);
    let lines = params.lines.unwrap_or(200).clamp(1, 5000);
    let tail: Vec<&str> = {
        let all: Vec<&str> = text.lines().collect();
        all[all.len().saturating_sub(lines)..].to_vec()
    };
    (StatusCode::OK, tail.join("\n"))
}

#[derive(serde::Deserialize)]
struct FilesParams {
    dir: String,
    max: Option<usize>,
}

async fn files(
    State(app): State<tauri::AppHandle>,
    headers: HeaderMap,
    Query(params): Query<FilesParams>,
) -> (StatusCode, String) {
    if !authorized(&app, &headers) {
        return (StatusCode::UNAUTHORIZED, "bad token".into());
    }
    // Only directories the workspace actually contains: the bridge must not be
    // a token-gated read of arbitrary paths. A published component (or a
    // subdirectory of one) is in scope; anything else is refused.
    //
    // Normalised first. `Path::starts_with` compares components and does not
    // resolve `..`, so "/repo/../../etc" started with "/repo" and was allowed
    // straight back out of the workspace it was being checked against.
    let normalized = normalize_claim_path(&params.dir, None);
    let dir = std::path::PathBuf::from(&normalized);
    let allowed = within_a_workspace(&app, &normalized);
    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            format!(
                "{} is not inside any component of an open Canopy project",
                params.dir
            ),
        );
    }
    let max = params.max.unwrap_or(MAX_FILES_DEFAULT).clamp(1, 5000);
    let (list, truncated) = walk(&dir, max);
    (
        StatusCode::OK,
        serde_json::json!({ "files": list, "truncated": truncated }).to_string(),
    )
}

/// Whether a normalised path sits inside a component of some open project.
///
/// One answer, shared by every handler that takes a path from an agent, so a
/// new one cannot quietly be laxer than the others — which is how `open_file`
/// came to accept anything on the disk while `/ctx/files` was checking roots
/// two hundred lines away.
fn within_a_workspace(app: &tauri::AppHandle, path: &str) -> bool {
    let normalized = normalize_claim_path(path, None);
    let target = std::path::Path::new(&normalized);
    let bridge = app.state::<ContextBridge>();
    let snaps = bridge.snapshots.lock().unwrap();
    snaps.values().any(|p| {
        p.get("components")
            .and_then(|c| c.as_array())
            .is_some_and(|comps| {
                comps.iter().any(|c| {
                    c.get("path")
                        .and_then(|p| p.as_str())
                        .is_some_and(|root| target.starts_with(normalize_claim_path(root, None)))
                })
            })
    })
}

/// What a terminal is running, as far as the monitor has been able to tell.
///
/// Read from the same `agent_hint` the frontend renders agent cards from, so
/// the tools' idea of "that is an agent" is the user's idea of it. Every PTY
/// Canopy opens holds a bridge credential — that is about identity, not about
/// what is running — so the registry cannot answer this and must not be asked.
///
/// `Unknown` is a third answer and not a synonym for either of the others. The
/// monitor classifies on a tick, so a freshly spawned terminal has no verdict
/// yet, and a CLI it cannot name never gets one. Both consumers below have to
/// decide what to do about that, and they decide *differently* — which is the
/// whole reason this is not a bool.
#[derive(Clone, Copy, PartialEq, Debug)]
enum TerminalRole {
    Agent,
    NotAgent,
    Unknown,
}

fn terminal_role(app: &tauri::AppHandle, pty_id: u32) -> TerminalRole {
    match app
        .state::<crate::agents::StatsCache>()
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.id == pty_id)
    {
        Some(s) if s.agent_hint.is_some() => TerminalRole::Agent,
        Some(_) => TerminalRole::NotAgent,
        None => TerminalRole::Unknown,
    }
}

/// Whether this caller may type into that terminal.
///
/// Only a terminal known to be running an agent. An unclassified one is
/// refused, because the cost of being wrong here is that a line of text plus a
/// return runs as a command in somebody's shell.
fn may_message_terminal(pty_id: u32, role: TerminalRole) -> Result<(), String> {
    match role {
        TerminalRole::Agent => Ok(()),
        TerminalRole::NotAgent => Err(format!(
            "Terminal {pty_id} isn't an agent session — it's a shell or a run, and typing into \
             it would execute what you sent. canopy_agents lists the sessions you can message."
        )),
        TerminalRole::Unknown => Err(format!(
            "Canopy can't yet tell what terminal {pty_id} is running, so it won't type into it. \
             If it has only just started, call canopy_agents again in a moment."
        )),
    }
}

/// Whether this caller may stop or restart that terminal.
///
/// An agent owns its own terminal and nobody else's. `close_session` has always
/// been careful about this — it takes no id at all, so it can name no other
/// terminal — but `stop_server` took an arbitrary one with no check, which made
/// the restriction decorative: any agent could SIGTERM any other agent's
/// session by guessing a small integer.
///
/// `Unknown` is refused here for the same reason `Agent` is, and this is the
/// half that is easy to get backwards: reading "not classified yet" as "not an
/// agent" would leave a newly spawned session killable for as long as the
/// monitor takes to reach it, and a CLI the monitor cannot name killable
/// forever. Stopping a dev server one tick later costs nothing; the reverse
/// mistake ends somebody's work.
fn may_act_on_terminal(
    who: &Caller,
    pty_id: u32,
    role: TerminalRole,
    verb: &str,
) -> Result<(), String> {
    if role == TerminalRole::NotAgent {
        return Ok(());
    }
    // Your own session, or the user's own control surface acting for them —
    // the companion is how a runaway agent gets stopped.
    if who.agent().is_none_or(|a| a.pty_id == pty_id) {
        return Ok(());
    }
    let what = match role {
        TerminalRole::Unknown => "may be another agent's session",
        _ => "is another agent's session",
    };
    Err(format!(
        "Terminal {pty_id} {what}, not a server — you can't {verb} it. Send it a message with \
         canopy_message_agent, or ask the user."
    ))
}

/// Breadth-first file walk, relative paths, ignore-list applied. BFS so a cap
/// hit still yields the shallow (orienting) layers rather than one deep corner.
fn walk(root: &std::path::Path, max: usize) -> (Vec<String>, bool) {
    let mut out = Vec::new();
    let mut queue = std::collections::VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = queue.pop_front() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    queue.push_back(path);
                }
                continue;
            }
            if out.len() >= max {
                return (out, true);
            }
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().to_string());
            }
        }
    }
    (out, false)
}

/// Terminal output minus the terminal: CSI/OSC escape sequences and carriage
/// returns dropped, so agents read text, not control codes.
fn strip_ansi(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == 0x1b {
            i += 1;
            match bytes.get(i) {
                // CSI: parameters then one final byte in 0x40..=0x7e.
                Some(b'[') => {
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    i += 1;
                }
                // OSC: until BEL or ST (ESC \).
                Some(b']') => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && bytes.get(i + 1) == Some(&b'\\') {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // Two-byte escapes (charset selection etc.).
                Some(_) => i += 1,
                None => {}
            }
            continue;
        }
        if b != b'\r' {
            out.push(b);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A machine op as `ui_op` parks it: a waiting sender and a ticket.
    fn park(
        bridge: &ContextBridge,
        id: u64,
    ) -> (
        Option<serde_json::Value>,
        tokio::sync::oneshot::Receiver<(bool, serde_json::Value)>,
    ) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        bridge.pending.lock().unwrap().insert(id, tx);
        (
            bridge.machine_op_begin(id, serde_json::json!({ "id": id, "op": "machine" })),
            rx,
        )
    }

    #[test]
    fn machine_op_switch_waits_for_answers_then_holds_new_work() {
        let bridge = ContextBridge::default();
        bridge.machine_ops_listening();
        assert!(park(&bridge, 1).0.is_some());
        assert_eq!(bridge.pause_if_idle().unwrap(), None);
        bridge.machine_op_end(1);
        let generation = bridge.pause_if_idle().unwrap().unwrap();
        assert!(park(&bridge, 2).0.is_none());
        assert!(bridge.machine_ops_listening().is_empty());
        assert!(bridge.machine_ops_page_started().is_empty());
        assert!(bridge.cancel_switch(generation).is_empty());
        assert_eq!(bridge.machine_ops_listening()[0]["id"], 2);
        assert!(bridge.machine_ops_listening().is_empty());
    }

    #[test]
    fn machine_op_failed_switch_resumes_only_its_own_page() {
        let bridge = ContextBridge::default();
        bridge.machine_ops_listening();
        let first = bridge.pause_if_idle().unwrap().unwrap();
        assert!(bridge.pause_if_idle().is_err());
        assert!(bridge.cancel_switch(first).is_empty());
        let second = bridge.pause_if_idle().unwrap().unwrap();
        assert!(park(&bridge, 3).0.is_none());
        assert!(bridge.cancel_switch(first).is_empty());
        assert_eq!(bridge.cancel_switch(second)[0]["id"], 3);
        assert!(park(&bridge, 4).0.is_some());
    }

    #[test]
    fn a_machine_op_waits_for_a_page_that_listens_and_is_handed_to_it_once() {
        let bridge = ContextBridge::default();
        bridge.machine_ops_page_started();
        // The page is loading: nobody would hear it, so it is not emitted.
        let (now, _rx) = park(&bridge, 1);
        assert!(now.is_none());
        let handed = bridge.machine_ops_listening();
        assert_eq!(handed.len(), 1);
        assert_eq!(handed[0]["id"], 1);
        // Not again: it was handed out.
        assert!(bridge.machine_ops_listening().is_empty());
        // A page that is listening gets the next one at once.
        let (now, _rx2) = park(&bridge, 2);
        assert_eq!(now.unwrap()["id"], 2);
    }

    #[test]
    fn an_op_no_page_takes_in_time_is_answered_and_never_handed_out_later() {
        let bridge = ContextBridge::default();
        bridge.machine_ops_page_started();
        let (_, mut held) = park(&bridge, 1);
        let tx = bridge.machine_op_lapse(1).expect("it was still held");
        let _ = tx.send((
            false,
            serde_json::Value::String(MACHINE_OP_NOT_TAKEN.into()),
        ));
        let (ok, why) = held.try_recv().unwrap();
        assert!(!ok);
        assert!(why.as_str().unwrap().contains("nothing was started"));
        // A page that turns up later is not handed a command nobody waits on.
        assert!(bridge.machine_ops_listening().is_empty());
        // One a page took is left to that page.
        let (_, _taken) = park(&bridge, 2);
        assert!(bridge.machine_op_lapse(2).is_none());
    }

    #[test]
    fn a_reload_answers_what_the_old_page_took_and_keeps_what_it_never_saw() {
        let bridge = ContextBridge::default();
        bridge.machine_ops_page_started();
        bridge.machine_ops_listening();
        let (_, mut taken) = park(&bridge, 1);
        let (_, mut answered) = park(&bridge, 2);
        // One the page answered is forgotten (browser_result).
        bridge.pending.lock().unwrap().remove(&2);
        bridge.machine_op_end(2);
        // The renderer is replaced.
        let orphaned = bridge.machine_ops_page_started();
        assert_eq!(orphaned.len(), 1);
        for tx in orphaned {
            let _ = tx.send((false, serde_json::Value::String(MACHINE_OP_ORPHANED.into())));
        }
        let (ok, why) = taken.try_recv().unwrap();
        assert!(!ok);
        assert!(why.as_str().unwrap().contains("outcome is unknown"));
        assert!(answered.try_recv().is_err());
        // One that arrives while the new page loads waits for it, and is the
        // only thing handed to it.
        let (now, mut waiting) = park(&bridge, 3);
        assert!(now.is_none());
        let handed = bridge.machine_ops_listening();
        assert_eq!(handed.len(), 1);
        assert_eq!(handed[0]["id"], 3);
        assert!(waiting.try_recv().is_err(), "still waiting on its answer");
    }

    #[test]
    fn mesh_request_ids_are_minted_or_safely_reused() {
        let fresh = mesh_request_id(None).unwrap();
        assert_eq!(fresh.len(), 32);
        assert_ne!(fresh, mesh_request_id(Some("  ")).unwrap());
        assert_eq!(mesh_request_id(Some(" 3f2a-91 ")).unwrap(), "3f2a-91");
        for bad in ["a b", "../x", "id\"x", &"a".repeat(65)] {
            assert!(mesh_request_id(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn sender_repo_reads_origin_folder_and_branch_from_the_checkout() {
        let dir = std::env::temp_dir().join(format!("canopy-sender-repo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.as_path();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .arg("-C")
                .arg(root)
                .args(args)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "feat/x"]);
        assert!(
            sender_repo(&root.to_string_lossy()).is_none(),
            "no origin, no scope"
        );
        git(&["remote", "add", "origin", "git@github.com:Acme/api.git"]);
        let sub = root.join("services/billing");
        std::fs::create_dir_all(&sub).unwrap();
        let found = sender_repo(&sub.to_string_lossy()).unwrap();
        assert_eq!(found["origin"], "git@github.com:Acme/api.git");
        assert_eq!(found["path"], "services/billing");
        // An unborn branch still names itself.
        assert_eq!(found["branch"], "feat/x");
        assert_eq!(sender_repo(&root.to_string_lossy()).unwrap()["path"], "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn task_detail(status: &str, metadata: serde_json::Value) -> crate::tasks::TaskEnvelopeDetail {
        crate::tasks::TaskEnvelopeDetail {
            envelope: crate::tasks::TaskEnvelope {
                summary: crate::tasks::TaskEnvelopeSummary {
                    run_id: "run-1".into(),
                    project_id: "project-1".into(),
                    component_id: "app".into(),
                    kind: "vibe-turn".into(),
                    title: Some("Installing dependencies".into()),
                    status: status.into(),
                    attempt_count: 1,
                    created_at: 1_700_000_000_000,
                    updated_at: 1_700_000_001_000,
                    metadata,
                },
                schema_version: 1,
                worktree_path: "/project".into(),
                goal: "Make the app work".into(),
                acceptance: Vec::new(),
                task_classes: serde_json::json!({}),
                context_summary: String::new(),
                risk_class: "reversible".into(),
                authority_policy: serde_json::json!({}),
                failover_policy: serde_json::json!({}),
                deadline_at: None,
                attempt_cap: 1,
                base_baseline_id: None,
                last_green_baseline_id: None,
            },
            attempts: Vec::new(),
        }
    }

    #[test]
    fn mcp_task_status_never_improves_ready_or_generic_blocked_evidence() {
        let ready = mcp_task_result(&task_detail("ready", serde_json::json!({}))).unwrap();
        assert_eq!(ready["status"], "working");
        assert_eq!(ready["resultType"], "complete");
        let blocked = mcp_task_result(&task_detail("blocked", serde_json::json!({}))).unwrap();
        assert_eq!(blocked["status"], "working");
    }

    #[test]
    fn mcp_task_input_required_needs_a_recorded_plain_language_card() {
        let task = mcp_task_result(&task_detail(
            "running",
            serde_json::json!({
                "mcpTask": {
                    "statusMessage": "Choose an account",
                    "inputRequests": {
                        "account": {
                            "method": "elicitation/create",
                            "params": {
                                "mode": "form", "message": "Choose an account",
                                "requestedSchema": { "type": "object" }
                            },
                            "_meta": { "reason": "account-link",
                                "actions": [{ "label": "Team", "response": "team" }] }
                        }
                    }
                }
            }),
        ))
        .unwrap();
        assert_eq!(task["status"], "input_required");
        assert_eq!(
            task["inputRequests"]["account"]["_meta"]["reason"],
            "account-link"
        );
        assert!(task.get("output").is_none());
    }

    #[test]
    fn mcp_task_reserves_failed_for_recorded_json_rpc_errors() {
        let build_failure = mcp_task_result(&task_detail("failed", serde_json::json!({}))).unwrap();
        assert_eq!(build_failure["status"], "completed");
        assert_eq!(build_failure["result"]["isError"], true);

        let rpc_failure = mcp_task_result(&task_detail(
            "failed",
            serde_json::json!({
                "mcpTask": {
                    "rpcError": { "code": -32603, "message": "Internal error" }
                }
            }),
        ))
        .unwrap();
        assert_eq!(rpc_failure["status"], "failed");
        assert_eq!(rpc_failure["error"]["code"], -32603);
        assert!(rpc_failure.get("result").is_none());
    }

    #[test]
    fn mcp_task_updates_accept_only_standard_accepted_form_responses() {
        let accepted = serde_json::json!({
            "action": "accept",
            "content": { "response": "opaque:team" }
        });
        assert_eq!(
            accepted_input_value(&accepted),
            Some(&serde_json::json!("opaque:team"))
        );
        assert!(accepted_input_value(&serde_json::json!({
            "action": "decline"
        }))
        .is_none());
        assert!(accepted_input_value(&serde_json::json!("opaque:team")).is_none());
    }

    #[test]
    fn configured_server_resolution_carries_stable_ids() {
        let bridge = ContextBridge::default();
        bridge.snapshots.lock().unwrap().insert(
            "p1".into(),
            serde_json::json!({
                "components": [{
                    "id": "cmp-web",
                    "path": "/repo/web",
                    "commands": [{
                        "id": "run-dev",
                        "name": "dev",
                        "command": "npm run dev"
                    }]
                }]
            }),
        );

        assert_eq!(
            resolve_command(&bridge, "/repo/web", "dev"),
            Ok((
                "npm run dev".into(),
                Some("cmp-web".into()),
                Some("run-dev".into())
            ))
        );
    }

    #[test]
    fn strip_ansi_drops_csi_osc_and_cr() {
        let input = b"\x1b[31mred\x1b[0m plain\r\n\x1b]0;title\x07next\n\x1b[2K\x1b[1Gprompt";
        assert_eq!(strip_ansi(input), "red plain\nnext\nprompt");
    }

    #[test]
    fn strip_ansi_passes_utf8_through() {
        assert_eq!(strip_ansi("héllo → wörld".as_bytes()), "héllo → wörld");
    }

    #[test]
    fn browser_resize_requires_a_complete_size_or_reset() {
        assert!(validate_browser_resize(Some(390), Some(844), false).is_ok());
        assert!(validate_browser_resize(None, None, true).is_ok());
        assert!(validate_browser_resize(Some(390), None, false).is_err());
        assert!(validate_browser_resize(Some(199), Some(844), false).is_err());
        assert!(validate_browser_resize(Some(390), Some(844), true).is_err());
    }

    #[test]
    fn walk_caps_and_skips_dependency_dirs() {
        let root = std::env::temp_dir().join(format!("canopy-ctx-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/dep")).unwrap();
        std::fs::write(root.join("a.txt"), "x").unwrap();
        std::fs::write(root.join("src/b.txt"), "x").unwrap();
        std::fs::write(root.join("node_modules/dep/c.txt"), "x").unwrap();

        let (files, truncated) = walk(&root, 10);
        assert!(!truncated);
        assert_eq!(files, vec!["a.txt".to_string(), "src/b.txt".into()]);

        let (files, truncated) = walk(&root, 1);
        assert!(truncated);
        assert_eq!(files.len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claims_collide_on_containment_not_just_equality() {
        assert!(paths_overlap("/w/src/auth.ts", "/w/src/auth.ts"));
        // A directory claim covers what's under it, in both directions —
        // otherwise claiming a folder would silently permit claiming its files.
        assert!(paths_overlap("/w/src", "/w/src/auth.ts"));
        assert!(paths_overlap("/w/src/auth.ts", "/w/src"));
        assert!(paths_overlap("/w/src/", "/w/src"));
        // Neighbours with a shared prefix are not the same directory.
        assert!(!paths_overlap("/w/src", "/w/srcs/a.ts"));
        assert!(!paths_overlap("/w/src/a.ts", "/w/src/b.ts"));
    }

    #[test]
    fn claim_history_scope_accepts_descendants_but_never_ancestors() {
        assert!(path_is_within("/repo/src/auth.ts", "/repo"));
        assert!(path_is_within("/repo", "/repo"));
        assert!(!path_is_within("/", "/repo"));
        assert!(!path_is_within("/other/file.ts", "/repo"));
    }

    fn claim_req(action: &str, owner: &str, paths: &[&str]) -> ClaimReq {
        ClaimReq {
            action: action.into(),
            paths: paths.iter().map(|p| p.to_string()).collect(),
            owner: owner.into(),
            note: Some(format!("{owner}'s work")),
        }
    }

    /// An agent in its own terminal. The identity is the terminal, so two of
    /// these are two agents however alike their display names are.
    fn who(name: &str, pty_id: u32) -> ClaimIdentity {
        ClaimIdentity {
            key: format!("pty:test:{pty_id}"),
            display: name.into(),
            pty_id: Some(pty_id),
            instance: Some("test".into()),
            run_id: None,
            attempt_id: None,
            process_started_at: Some(1),
        }
    }

    /// Distinct agents whose display names differ, which is the easy case.
    fn named(name: &str) -> ClaimIdentity {
        let pty = name
            .bytes()
            .fold(0u32, |a, b| a.wrapping_mul(31) + b as u32);
        who(name, pty)
    }

    fn claim(
        claims: &mut Vec<Claim>,
        w: &ClaimIdentity,
        paths: &[&str],
        now: u64,
        id: &str,
    ) -> ClaimReply {
        apply_claim(claims, &claim_req("claim", &w.display, paths), w, now, id)
    }

    fn release(claims: &mut Vec<Claim>, w: &ClaimIdentity, now: u64) -> ClaimReply {
        apply_claim(
            claims,
            &claim_req("release", &w.display, &[]),
            w,
            now,
            "unused",
        )
    }

    fn ok(reply: ClaimReply) -> String {
        match reply {
            ClaimReply::Ok(m) => m,
            ClaimReply::Conflict(m) | ClaimReply::Bad(m) => panic!("expected success, got {m}"),
        }
    }

    fn conflict(reply: ClaimReply) -> String {
        match reply {
            ClaimReply::Conflict(m) => m,
            ClaimReply::Ok(m) | ClaimReply::Bad(m) => {
                panic!("expected an overlapping claim to be refused, got {m}")
            }
        }
    }

    fn held(claims: &[Claim]) -> Vec<&Claim> {
        claims
            .iter()
            .filter(|c| c.released_at_ms.is_none())
            .collect()
    }

    fn hotspot(
        claims: &mut Vec<Claim>,
        w: &ClaimIdentity,
        paths: &[&str],
        now: u64,
        id: &str,
    ) -> (ClaimReply, bool) {
        let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
        hotspot_claim(claims, w, &paths, Some("Canopy: hotspot".into()), now, id)
    }

    #[test]
    fn a_hotspot_claim_carries_over_what_the_agent_already_holds() {
        let (mut claims, alice) = (Vec::new(), named("alice"));
        ok(claim(&mut claims, &alice, &["/w/src/a.ts"], 100, "c1"));
        let (reply, changed) = hotspot(&mut claims, &alice, &["/w/src/routes.ts"], 200, "c2");
        assert!(changed);
        ok(reply);
        let live = held(&claims);
        assert_eq!(live.len(), 1, "the new claim supersedes the old one");
        assert_eq!(live[0].id, "c2");
        assert_eq!(
            live[0].paths,
            vec!["/w/src/a.ts".to_string(), "/w/src/routes.ts".into()]
        );
        // The agent's own note wins over Canopy's.
        assert_eq!(live[0].note.as_deref(), Some("alice's work"));
    }

    #[test]
    fn a_hotspot_already_covered_is_not_claimed_again() {
        let (mut claims, alice) = (Vec::new(), named("alice"));
        ok(claim(&mut claims, &alice, &["/w/src"], 100, "c1"));
        let (reply, changed) = hotspot(&mut claims, &alice, &["/w/src/routes.ts"], 200, "c2");
        assert!(!changed);
        assert_eq!(ok(reply), "Already held.");
        assert_eq!(held(&claims)[0].id, "c1");
    }

    #[test]
    fn a_hotspot_someone_else_holds_is_refused_and_recorded_against_them() {
        let (mut claims, alice, bob) = (Vec::new(), named("alice"), named("bob"));
        ok(claim(&mut claims, &bob, &["/w/src/routes.ts"], 100, "c1"));
        let (reply, changed) = hotspot(&mut claims, &alice, &["/w/src/routes.ts"], 200, "c2");
        assert!(changed, "a refusal is a write");
        assert!(conflict(reply).contains("bob"));
        assert_eq!(claims[0].refusals.len(), 1);
        assert_eq!(claims[0].refusals[0].owner, "alice");
        assert_eq!(held(&claims).len(), 1);
    }

    #[test]
    fn a_hotspot_claim_with_no_prior_claim_uses_the_given_owner_and_note() {
        let (mut claims, alice) = (Vec::new(), named("alice"));
        let (reply, _) = hotspot(&mut claims, &alice, &["/w/package.json"], 200, "c1");
        ok(reply);
        assert_eq!(held(&claims)[0].owner, "alice");
        assert_eq!(held(&claims)[0].note.as_deref(), Some("Canopy: hotspot"));
    }

    #[test]
    fn releasing_a_hotspot_path_keeps_the_agents_other_claims() {
        let (mut claims, alice) = (Vec::new(), named("alice"));
        ok(claim(&mut claims, &alice, &["/w/src/a.ts"], 100, "c1"));
        ok(hotspot(&mut claims, &alice, &["/w/src/routes.ts"], 200, "c2").0);
        let msg = ok(apply_claim(
            &mut claims,
            &claim_req("release", "alice", &["/w/src/routes.ts"]),
            &alice,
            300,
            "c3",
        ));
        assert_eq!(msg, "Released 1 path(s); still holding 1.");
        let live = held(&claims);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].paths, vec!["/w/src/a.ts".to_string()]);
        // A bare release still lets go of everything.
        ok(release(&mut claims, &alice, 400));
        assert!(held(&claims).is_empty());
    }

    #[test]
    fn a_released_claim_keeps_its_history_and_blocks_nobody() {
        let (mut claims, alice, bob) = (Vec::new(), named("alice"), named("bob"));
        ok(claim(&mut claims, &alice, &["/w/src/auth.ts"], 100, "c1"));
        ok(release(&mut claims, &alice, 200));
        // The row survives the release — this is the whole point: "when did
        // that agent let go of it" used to be unanswerable because the release
        // deleted the only record there was.
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].released_at_ms, Some(200));
        assert_eq!(claims[0].released_by.as_deref(), Some("agent"));
        assert!(held(&claims).is_empty());
        // And it is history, not a holder: the next agent gets the file.
        ok(claim(&mut claims, &bob, &["/w/src/auth.ts"], 300, "c3"));
        assert_eq!(held(&claims).len(), 1);
        assert_eq!(held(&claims)[0].owner, "bob");
    }

    #[test]
    fn attempt_claims_link_and_release_as_one_lifecycle() {
        let mut claims = Vec::new();
        let holder = ClaimIdentity {
            key: "pty:test:7".into(),
            display: "builder (/w)".into(),
            pty_id: Some(7),
            instance: Some("test".into()),
            run_id: Some("run_1".into()),
            attempt_id: Some("attempt_1".into()),
            process_started_at: Some(1),
        };
        ok(claim(&mut claims, &holder, &["/w/src/auth.ts"], 100, "c1"));
        assert_eq!(claims[0].run_id.as_deref(), Some("run_1"));
        assert_eq!(claims[0].attempt_id.as_deref(), Some("attempt_1"));
        assert_eq!(
            end_claims_for_attempt(&mut claims, "attempt_1", 200, "settled"),
            1
        );
        assert_eq!(claims[0].released_by.as_deref(), Some("settled"));
        assert_eq!(claims[0].released_at_ms, Some(200));
    }

    #[test]
    fn a_refused_claim_is_recorded_against_the_one_that_refused_it() {
        let (mut claims, alice, bob) = (Vec::new(), named("alice"), named("bob"));
        ok(claim(&mut claims, &alice, &["/w/src"], 100, "c1"));
        let msg = conflict(claim(&mut claims, &bob, &["/w/src/auth.ts"], 150, "c2"));
        assert!(msg.contains("alice"));
        // Refusing bob must not give bob a claim, and must leave a trace on
        // alice's — the collision is the most useful thing a claim records.
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].refusals.len(), 1);
        assert_eq!(claims[0].refusals[0].owner, "bob");
        assert_eq!(claims[0].refusals[0].paths, vec!["/w/src/auth.ts"]);
        assert_eq!(claims[0].refusals[0].at_ms, 150);
        // Once alice lets go, the same claim goes through and the refusal is
        // still there to explain the wait.
        ok(release(&mut claims, &alice, 200));
        ok(claim(&mut claims, &bob, &["/w/src/auth.ts"], 250, "c4"));
        assert_eq!(claims[0].refusals.len(), 1);
        assert_eq!(held(&claims).len(), 1);
    }

    /// The defect claims existed for and could not survive: the conflict test
    /// was owner-string against owner-string, and `claim_owner` built that
    /// string out of the cwd — so the agents most likely to collide, the ones
    /// sharing a checkout, were the one pair that never could.
    #[test]
    fn two_agents_in_one_checkout_still_collide() {
        let mut claims = Vec::new();
        // Same display name, because they really are in the same directory.
        let (first, second) = (who("canopy (/w)", 1), who("canopy (/w)", 2));
        ok(claim(&mut claims, &first, &["/w/src/auth.ts"], 100, "c1"));
        let msg = conflict(claim(&mut claims, &second, &["/w/src/auth.ts"], 150, "c2"));
        assert!(msg.contains("/w/src/auth.ts"));
        // And the second agent's attempt must not have quietly taken the first
        // one's claim away, which is what superseding by owner string did.
        assert_eq!(held(&claims).len(), 1);
        assert_eq!(held(&claims)[0].id, "c1");
        assert_eq!(held(&claims)[0].owner_key, first.key);
    }

    /// Releasing ends your own claims and nobody else's. Keyed by the display
    /// string, `release` ended every claim that named the same directory — so
    /// one agent finishing dropped its neighbour's protection too.
    #[test]
    fn releasing_cannot_reach_another_agents_claims() {
        let mut claims = Vec::new();
        let (first, second) = (who("canopy (/w)", 1), who("canopy (/w)", 2));
        ok(claim(&mut claims, &first, &["/w/a.ts"], 100, "c1"));
        ok(claim(&mut claims, &second, &["/w/b.ts"], 110, "c2"));
        assert_eq!(
            ok(release(&mut claims, &second, 200)),
            "Released 1 claim(s)."
        );
        let still = held(&claims);
        assert_eq!(still.len(), 1);
        assert_eq!(still[0].id, "c1");
    }

    /// A claim spanning files held by several agents told the first one and
    /// left the rest believing their files were uncontested.
    #[test]
    fn every_holder_it_collided_with_hears_about_it() {
        let (mut claims, a, b, greedy) = (Vec::new(), named("a"), named("b"), named("greedy"));
        ok(claim(&mut claims, &a, &["/w/one.ts"], 100, "c1"));
        ok(claim(&mut claims, &b, &["/w/two.ts"], 110, "c2"));
        let msg = conflict(claim(
            &mut claims,
            &greedy,
            &["/w/one.ts", "/w/two.ts"],
            120,
            "c3",
        ));
        assert!(msg.contains("one other agent"), "got: {msg}");
        assert_eq!(claims[0].refusals.len(), 1);
        assert_eq!(claims[1].refusals.len(), 1);
    }

    /// An agent that answers a 409 by retrying — which the refusal text
    /// invites — must not be able to grow the holder's record without limit.
    #[test]
    fn refusals_are_capped() {
        let (mut claims, holder, pest) = (Vec::new(), named("holder"), named("pest"));
        ok(claim(&mut claims, &holder, &["/w/hot.ts"], 100, "c1"));
        for n in 0..MAX_REFUSALS + 25 {
            conflict(claim(
                &mut claims,
                &pest,
                &["/w/hot.ts"],
                200 + n as u64,
                "cx",
            ));
        }
        assert_eq!(claims[0].refusals.len(), MAX_REFUSALS);
        // The newest survive: an old refusal says nothing a recent one doesn't.
        let last = claims[0].refusals.last().unwrap().at_ms;
        assert_eq!(last, 200 + (MAX_REFUSALS + 24) as u64);
    }

    /// A dead agent's claim used to be permanent until a human pressed
    /// Release. The sweep needs the terminal on the claim to find it.
    #[test]
    fn a_claim_records_the_terminal_behind_it() {
        let mut claims = Vec::new();
        let agent = who("canopy (/w)", 7);
        ok(claim(&mut claims, &agent, &["/w/a.ts"], 100, "c1"));
        assert_eq!(claims[0].pty_id, Some(7));
        assert_eq!(claims[0].instance.as_deref(), Some("test"));
        // Which is exactly what the exit sweep ends them by.
        assert_eq!(end_claims(&mut claims, &agent.key, 200, "canopy"), 1);
        assert_eq!(claims[0].released_by.as_deref(), Some("canopy"));
    }

    #[test]
    fn reclaiming_supersedes_rather_than_erases() {
        let (mut claims, alice) = (Vec::new(), named("alice"));
        ok(claim(&mut claims, &alice, &["/w/a.ts"], 100, "c1"));
        ok(claim(&mut claims, &alice, &["/w/b.ts"], 200, "c2"));
        assert_eq!(claims.len(), 2);
        assert_eq!(claims[0].released_by.as_deref(), Some("superseded"));
        assert_eq!(held(&claims).len(), 1);
        assert_eq!(held(&claims)[0].id, "c2");
    }

    #[test]
    fn the_history_is_capped_but_never_at_a_held_claim() {
        let mut claims = Vec::new();
        for n in 0..MAX_ENDED_CLAIMS + 10 {
            let agent = who(&format!("agent-{n}"), n as u32 + 1);
            ok(claim(
                &mut claims,
                &agent,
                &[&format!("/w/{n}.ts")],
                n as u64,
                &format!("c{n}"),
            ));
            ok(release(&mut claims, &agent, n as u64 + 1));
        }
        ok(claim(
            &mut claims,
            &named("live"),
            &["/w/live.ts"],
            9999,
            "c-live",
        ));
        assert_eq!(
            claims.iter().filter(|c| c.released_at_ms.is_some()).count(),
            MAX_ENDED_CLAIMS
        );
        // The oldest endings go first, and the held one is never a candidate.
        assert_eq!(claims[0].id, "c10");
        assert_eq!(held(&claims).len(), 1);
        assert_eq!(held(&claims)[0].id, "c-live");
    }

    /// Two spellings of one file must meet. Prefix comparison alone let an
    /// agent claim `src/auth.ts` while another held `/w/src/auth.ts`, and both
    /// walked away believing they had it exclusively.
    #[test]
    fn claim_paths_are_normalised_before_they_are_compared() {
        let base = Some("/w");
        assert_eq!(normalize_claim_path("src/auth.ts", base), "/w/src/auth.ts");
        assert_eq!(
            normalize_claim_path("./src/auth.ts", base),
            "/w/src/auth.ts"
        );
        assert_eq!(
            normalize_claim_path("/w/src/../src/auth.ts", base),
            "/w/src/auth.ts"
        );
        assert_eq!(normalize_claim_path("/w/src/", base), "/w/src");
        // With no base to resolve against, a relative path stays relative
        // rather than being invented into an absolute one.
        assert_eq!(normalize_claim_path("src/auth.ts", None), "src/auth.ts");
        // A leading `..` has nothing to pop and must survive, or two unrelated
        // paths flatten into the same string.
        assert_eq!(
            normalize_claim_path("../sibling/a.ts", None),
            "../sibling/a.ts"
        );

        let (mut claims, a, b) = (Vec::new(), named("a"), named("b"));
        ok(claim(&mut claims, &a, &["/w/src/auth.ts"], 100, "c1"));
        let spelled_differently = normalize_claim_path("src/../src/auth.ts", base);
        conflict(claim(&mut claims, &b, &[&spelled_differently], 150, "c2"));
    }

    /// `Path::starts_with` compares components and does not resolve `..`, so
    /// this exact string passed the workspace check and walked straight back
    /// out of the workspace it was being checked against.
    #[test]
    fn traversal_cannot_escape_a_workspace_root() {
        let escape = normalize_claim_path("/Users/me/repo/../../../etc", None);
        assert_eq!(escape, "/etc");
        assert!(!std::path::Path::new(&escape).starts_with("/Users/me/repo"));
        // And the honest case still resolves inside.
        let inside = normalize_claim_path("/Users/me/repo/src/../lib", None);
        assert!(std::path::Path::new(&inside).starts_with("/Users/me/repo"));
    }

    /// Everything that is not text is stripped, not just the newlines. A
    /// message used to be able to carry ^C to interrupt the target mid-turn,
    /// or escape sequences its TUI would act on rather than display.
    #[test]
    fn a_message_carries_no_control_bytes() {
        assert_eq!(sanitize_message("hello\r\nworld"), "hello world");
        assert_eq!(sanitize_message("stop\u{3}now"), "stop now");
        assert_eq!(sanitize_message("\u{1b}[201~escaped"), "[201~escaped");
        assert_eq!(sanitize_message("a\u{4}\u{7}b"), "a b");
        // Runs left by the substitution collapse, and the edges are trimmed,
        // so a multi-line handoff does not arrive padded with its line breaks.
        assert_eq!(sanitize_message("  a\n\n\n  b  "), "a b");
        assert_eq!(sanitize_message("\r\n\u{3}"), "");
        // Ordinary text, including non-ASCII, is untouched.
        assert_eq!(
            sanitize_message("rebase onto main — then push"),
            "rebase onto main — then push"
        );
    }

    /// The identity is the terminal, so two agents in one directory are two
    /// identities — and the same terminal in a later app run is not the same
    /// agent, because pty ids restart at 1.
    #[test]
    fn an_identity_is_a_terminal_not_a_directory() {
        let a = AgentIdentity {
            pty_id: 1,
            instance: "run-a".into(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        let b = AgentIdentity {
            pty_id: 2,
            instance: "run-a".into(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        let recycled = AgentIdentity {
            pty_id: 1,
            instance: "run-b".into(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        assert_ne!(a.key(), b.key());
        assert_ne!(a.key(), recycled.key());
        assert_eq!(
            a.key(),
            AgentIdentity {
                pty_id: 1,
                instance: "run-a".into(),
                cwd: "/elsewhere".into(),
                run_id: Some("run_task".into()),
                attempt_id: Some("attempt_task".into()),
                spawn_depth: 0,
                parent_pty_id: None,
            }
            .key()
        );
    }

    #[test]
    fn browser_attempt_identity_comes_from_the_authenticated_caller() {
        let terminal = Caller::Agent(AgentIdentity {
            pty_id: 7,
            instance: "run-a".into(),
            cwd: "/w".into(),
            run_id: Some("run-1".into()),
            attempt_id: Some("attempt-terminal".into()),
            spawn_depth: 0,
            parent_pty_id: None,
        });
        let structured = Caller::Attempt(AttemptIdentity {
            instance: "run-a".into(),
            cwd: "/w".into(),
            run_id: "run-2".into(),
            attempt_id: "attempt-structured".into(),
        });

        assert_eq!(terminal.attempt_id(), Some("attempt-terminal"));
        assert_eq!(structured.attempt_id(), Some("attempt-structured"));
        assert_eq!(Caller::Root.attempt_id(), None);
    }

    #[test]
    fn agent_spawn_gate_bounds_depth_and_live_plus_starting_children() {
        assert_eq!(next_agent_spawn_depth(0, 0, 0).unwrap(), 1);
        assert_eq!(next_agent_spawn_depth(1, 3, 0).unwrap(), 2);
        assert!(next_agent_spawn_depth(2, 0, 0)
            .unwrap_err()
            .contains("depth limit"));
        assert!(next_agent_spawn_depth(0, 3, 1)
            .unwrap_err()
            .contains("4 live or starting children"));
    }

    #[test]
    fn agent_spawn_permission_defaults_on_and_changes_at_the_bridge() {
        let bridge = ContextBridge::default();
        assert!(bridge.agents_may_spawn.load(Ordering::Acquire));
        assert!(!bridge_disabled_tools(&bridge)
            .iter()
            .any(|tool| tool == "canopy_spawn_agent"));
        bridge.agents_may_spawn.store(false, Ordering::Release);
        assert!(!bridge.agents_may_spawn.load(Ordering::Acquire));
        assert!(bridge_disabled_tools(&bridge)
            .iter()
            .any(|tool| tool == "canopy_spawn_agent"));
    }

    /// A relaunch that adopts a hosted terminal has only what the host kept:
    /// identity and the verifier. The token the agent already holds must name
    /// the same terminal on the new bridge, and nothing else may.
    #[test]
    fn an_adopted_terminal_keeps_its_credential_across_a_relaunch() {
        let instance = crate::pty::instance_token().to_string();
        let first = ContextBridge::default();
        let _ = first.port.set(4242);
        let (_, token) = first.mint_agent(7, "/w/app", None).unwrap();
        let verifier = super::verifier(&token);
        assert_eq!(verifier.len(), 64);
        assert!(
            !verifier.contains(&token),
            "the verifier must not carry the token"
        );

        // The next launch: a fresh bridge, a different port, no tokens at all.
        let next = ContextBridge::default();
        let _ = next.port.set(5353);
        assert_eq!(next.identify(&token), None);
        let identity = |pty_id| AgentIdentity {
            pty_id,
            instance: instance.clone(),
            cwd: "/w/app".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 1,
            parent_pty_id: Some(3),
        };
        assert!(next.readopt_agent(&verifier, identity(7), Some((1, Some(3)))));
        match next.identify(&token) {
            Some(Caller::Agent(a)) => {
                assert_eq!(
                    (a.pty_id, a.instance.as_str(), a.cwd.as_str()),
                    (7, instance.as_str(), "/w/app")
                );
                assert_eq!((a.spawn_depth, a.parent_pty_id), (1, Some(3)));
            }
            other => panic!("the held token must name the adopted terminal, got {other:?}"),
        }
        assert_eq!(next.identify("not a token"), None);
        assert_eq!(
            next.identify(&verifier),
            None,
            "the verifier is not a credential"
        );

        // A second claim on the same verifier or the same terminal is refused,
        // and so is anything that is not a verifier.
        assert!(!next.readopt_agent(&verifier, identity(8), None));
        assert!(!next.readopt_agent(&super::verifier("other"), identity(7), None));
        assert!(!next.readopt_agent("short", identity(9), None));
        assert!(!next.readopt_agent(&"G".repeat(64), identity(9), None));

        // Exit retires it like any terminal.
        assert_eq!(next.retire_agent(7).map(|a| a.pty_id), Some(7));
        assert_eq!(next.identify(&token), None);
    }

    /// HIGH 2 of the review: a delegated child whose position was never sealed
    /// (an old host, a write that did not land, a quit in between) must not
    /// come back as an uncapped root.
    #[test]
    fn an_adopted_terminal_with_no_sealed_lineage_cannot_delegate() {
        let instance = crate::pty::instance_token().to_string();
        let bridge = ContextBridge::default();
        let token = "1".repeat(32);
        let identity = AgentIdentity {
            pty_id: 71,
            instance: instance.clone(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        assert!(bridge.readopt_agent(&super::verifier(&token), identity, None));
        let Some(Caller::Agent(agent)) = bridge.identify(&token) else {
            panic!("the token must still name the terminal");
        };
        assert_eq!(
            (agent.spawn_depth, agent.parent_pty_id),
            (MAX_AGENT_SPAWN_DEPTH, None)
        );
        assert!(next_agent_spawn_depth(agent.spawn_depth, 0, 0).is_err());
        // A sealed root position is honoured, and may delegate.
        let token = "2".repeat(32);
        let root = AgentIdentity {
            pty_id: 72,
            instance,
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        assert!(bridge.readopt_agent(&super::verifier(&token), root, Some((0, None))));
        let Some(Caller::Agent(agent)) = bridge.identify(&token) else {
            panic!("the token must name the root");
        };
        assert_eq!(next_agent_spawn_depth(agent.spawn_depth, 0, 0), Ok(1));
        let _ = bridge.retire_agent(71);
        let _ = bridge.retire_agent(72);
    }

    fn pending_spawn_for(bridge: &ContextBridge, id: u64, bound: Option<u32>) {
        let parent = AgentIdentity {
            pty_id: 1,
            instance: "i".into(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        bridge.pending.lock().unwrap().insert(id, {
            let (tx, _rx) = tokio::sync::oneshot::channel();
            tx
        });
        bridge.pending_spawns.lock().unwrap().insert(
            id,
            PendingAgentSpawn {
                parent,
                child_depth: 1,
                child_pty_id: bound,
            },
        );
    }

    /// Review finding 4: a request future that is dropped must not leave its
    /// entry behind, and an abandoned spawn must not let a late child be sealed
    /// as a root.
    #[test]
    fn a_dropped_or_timed_out_agent_spawn_cleans_up_and_seals_the_late_child_as_unknown() {
        let bridge = ContextBridge::default();
        // Answered: gone, and nothing lingers.
        pending_spawn_for(&bridge, 1, None);
        let mut guard = SpawnGuard {
            bridge: &bridge,
            id: 1,
            settled: false,
        };
        assert!(bridge.spawn_pending());
        guard.settle();
        drop(guard);
        assert!(!bridge.spawn_pending());
        assert!(bridge.pending.lock().unwrap().is_empty());

        // Dropped without an answer: the entry is gone, the child may still
        // come, so new terminals are sealed with an unknown position for a while.
        pending_spawn_for(&bridge, 2, None);
        drop(SpawnGuard {
            bridge: &bridge,
            id: 2,
            settled: false,
        });
        assert!(bridge.pending_spawns.lock().unwrap().is_empty());
        assert!(bridge.pending.lock().unwrap().is_empty());
        assert!(bridge.spawn_pending());
        let mut meta = crate::pty_hosted::HostedMeta {
            v: 1,
            id: 3,
            bridge: Some("ab".repeat(32)),
            ..Default::default()
        };
        crate::pty_hosted::seal_for_spawn(
            &mut meta,
            &crate::adoption_seal::key().unwrap(),
            bridge.spawn_pending(),
        );
        assert_eq!(meta.depth, None);
        // The window closes.
        *bridge.spawn_unbound_until.lock().unwrap() =
            Some(std::time::Instant::now() - std::time::Duration::from_secs(1));
        assert!(!bridge.spawn_pending());
    }

    #[test]
    fn a_spawn_already_bound_to_its_child_is_not_pending_for_other_terminals() {
        let bridge = ContextBridge::default();
        pending_spawn_for(&bridge, 4, Some(9));
        assert!(!bridge.spawn_pending());
    }

    #[test]
    fn a_terminal_spawned_while_an_agent_spawn_is_pending_is_not_sealed_as_a_root() {
        let bridge = ContextBridge::default();
        assert!(!bridge.spawn_pending());
        let parent = AgentIdentity {
            pty_id: 1,
            instance: "i".into(),
            cwd: "/w".into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        };
        bridge.pending_spawns.lock().unwrap().insert(
            5,
            PendingAgentSpawn {
                parent,
                child_depth: 1,
                child_pty_id: None,
            },
        );
        assert!(bridge.spawn_pending());
        let mut meta = crate::pty_hosted::HostedMeta {
            v: 1,
            id: 2,
            bridge: Some("ab".repeat(32)),
            ..Default::default()
        };
        crate::pty_hosted::seal_for_spawn(
            &mut meta,
            &crate::adoption_seal::key().unwrap(),
            bridge.spawn_pending(),
        );
        assert_eq!(meta.depth, None, "unknown, so adoption caps it");
    }

    #[test]
    fn the_socket_rides_beside_the_port_only_when_there_is_one() {
        let bridge = ContextBridge::default();
        assert_eq!(
            bridge.socket(),
            None,
            "no socket unless start() claimed one"
        );
        let keys =
            |env: Vec<(&'static str, String)>| env.into_iter().map(|(k, _)| k).collect::<Vec<_>>();
        assert_eq!(
            keys(super::agent_env(4242, "t", None)),
            ["CANOPY_CTX_PORT", "CANOPY_CTX_TOKEN"]
        );
        let socket = std::path::Path::new("/h/.canopy/pty-host/ctx.sock");
        let env = super::agent_env(4242, "t", Some(socket));
        assert_eq!(
            env.last(),
            Some(&(
                "CANOPY_CTX_SOCKET",
                "/h/.canopy/pty-host/ctx.sock".to_string()
            ))
        );
        assert_eq!(env[0], ("CANOPY_CTX_PORT", "4242".to_string()));
        assert_eq!(env[1], ("CANOPY_CTX_TOKEN", "t".to_string()));
    }

    /// The registry is what makes "who is calling" answerable, and what tells
    /// an agent session apart from the user's own shell — the question
    /// `message_agent` was never asking before it typed into one.
    #[test]
    fn a_terminals_credential_names_it_and_dies_with_it() {
        let bridge = ContextBridge::default();
        let _ = bridge.port.set(4242);

        let task = crate::tasks::AttemptBinding {
            run_id: "run_task".into(),
            attempt_id: "attempt_task".into(),
        };
        let (port, token) = bridge
            .mint_agent(7, "/w/app", Some(&task))
            .expect("port is set");
        assert_eq!(port, 4242);

        match bridge.identify(&token) {
            Some(Caller::Agent(a)) => {
                assert_eq!(a.pty_id, 7);
                assert_eq!(a.cwd, "/w/app");
                assert_eq!(a.run_id.as_deref(), Some("run_task"));
                assert_eq!(a.attempt_id.as_deref(), Some("attempt_task"));
            }
            other => panic!("the minted token must name its terminal, got {other:?}"),
        }
        // The process-wide token is trusted but nameless, so it can never act
        // as some particular agent.
        assert_eq!(bridge.identify(&bridge.token), Some(Caller::Root));
        assert_eq!(bridge.identify("not a token"), None);

        // Two terminals in one directory get two credentials and two
        // identities, which is the whole point.
        let (_, second) = bridge.mint_agent(8, "/w/app", None).unwrap();
        assert_ne!(token, second);
        let key_of = |t: &str| match bridge.identify(t) {
            Some(Caller::Agent(a)) => a.key(),
            _ => panic!("expected an agent"),
        };
        assert_ne!(key_of(&token), key_of(&second));

        // Retiring hands back the identity the sweep needs, and the credential
        // stops working immediately.
        let retired = bridge.retire_agent(7).expect("pty 7 was registered");
        assert_eq!(retired.pty_id, 7);
        assert_eq!(bridge.identify(&token), None);
        assert!(bridge.retire_agent(7).is_none());
        // The other terminal is untouched by its neighbour's exit.
        assert!(matches!(bridge.identify(&second), Some(Caller::Agent(_))));
    }

    /// An agent owns its own terminal and nobody else's. `close_session` was
    /// careful about this and `stop_server` was not, which made the
    /// restriction decorative.
    #[test]
    fn one_agent_cannot_stop_anothers_session() {
        let bridge = ContextBridge::default();
        let _ = bridge.port.set(1);
        let (_, mine) = bridge.mint_agent(1, "/w", None).unwrap();
        let me = bridge.identify(&mine).unwrap();
        use TerminalRole::{Agent, NotAgent};

        // Another agent's session: refused, with somewhere else to go.
        let err = may_act_on_terminal(&me, 2, Agent, "stop").unwrap_err();
        assert!(err.contains("canopy_message_agent"), "got: {err}");
        // My own: allowed.
        assert!(may_act_on_terminal(&me, 1, Agent, "stop").is_ok());
        // A dev server or a shell stays fair game — stopping one is the point
        // of the tool.
        assert!(may_act_on_terminal(&me, 99, NotAgent, "stop").is_ok());
        // The user's own control surface can stop a runaway agent; the rule is
        // about one agent reaching for another, not about Canopy itself.
        assert!(may_act_on_terminal(&Caller::Root, 2, Agent, "stop").is_ok());
    }

    /// A severed pair answers a send with the missing-terminal status — 404,
    /// one sentence — naming both ends and where to reconnect them, so the
    /// sender is told this route is gone rather than that its target crashed.
    #[test]
    fn a_severed_pair_reads_as_not_found_to_the_sender() {
        let (status, body) = severed_refusal(&crate::mesh::Severed {
            from_pty_id: 3,
            to_pty_id: 9,
        });
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(body.contains("terminal 9"), "got: {body}");
        assert!(body.contains("terminal 3"), "got: {body}");
        assert!(body.contains("disconnected"), "got: {body}");
    }

    #[test]
    fn a_companion_dispatch_tag_names_its_request_and_the_reply_tool() {
        let id = "cr_0123456789abcdef0123456789abcdef";
        let tag = companion_tag(Some(id));
        assert!(tag.starts_with("[canopy: message from the Canopy companion, request cr_0123"));
        assert!(tag.contains(&format!("requestId \"{id}\"")), "got: {tag}");
        assert!(tag.contains("canopy_companion_reply"), "got: {tag}");
        assert!(tag.contains("not canopy_message_agent"), "got: {tag}");
        assert!(tag.ends_with(']'));
        // No request: the old tag, unchanged.
        assert_eq!(
            companion_tag(None),
            "[canopy: message from the Canopy companion]"
        );
        // The note the companion gets back names the same id.
        assert!(companion_request_note(Some(id)).contains(id));
        assert!(companion_request_note(None).is_empty());
    }

    #[test]
    fn a_refused_companion_reply_says_why_and_what_to_do() {
        use crate::companion_requests::Refusal;
        let id = "cr_0123456789abcdef0123456789abcdef";
        let (status, body) = companion_reply_refusal(&Refusal::Unknown, id);
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(
            body.contains(id) && body.contains("No open companion request"),
            "got: {body}"
        );
        let (status, body) = companion_reply_refusal(&Refusal::WrongCaller { pty_id: 4 }, id);
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("not sent to your terminal 4"), "got: {body}");
        let (status, body) = companion_reply_refusal(&Refusal::Expired, id);
        assert_eq!(status, StatusCode::GONE);
        assert!(
            body.contains("expired") && body.contains("not delivered"),
            "got: {body}"
        );
        let (status, body) = companion_reply_refusal(&Refusal::Answered, id);
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body.contains("already answered"), "got: {body}");
    }

    #[test]
    fn a_companion_reply_keeps_its_lines_and_loses_control_bytes() {
        assert_eq!(
            sanitize_reply("  done\n\tall green\x1b[2J\x03 "),
            "done\n\tall green [2J"
        );
        let long = "é".repeat(MAX_COMPANION_REPLY);
        let cut = sanitize_reply(&long);
        assert!(cut.ends_with("[truncated]"));
        assert!(cut.len() <= MAX_COMPANION_REPLY + 20);
    }

    /// The bridge's own mint/answer path, end to end through the store it
    /// owns: the dispatched terminal is heard, any other is refused.
    #[test]
    fn only_the_dispatched_terminal_answers_through_the_bridge_store() {
        use crate::companion_requests::Refusal;
        let bridge = ContextBridge::default();
        bridge
            .companion_requests
            .set_origin(Some("slack:item-0001".into()))
            .unwrap();
        let (request, _) = bridge.companion_requests.mint(
            7,
            crate::pty::instance_token(),
            Some("Fern".into()),
            "/repo".into(),
            now_ms(),
        );
        assert!(companion_tag(Some(&request.id)).contains(&request.id));
        assert_eq!(
            bridge.companion_requests.answer(
                &request.id,
                8,
                crate::pty::instance_token(),
                now_ms()
            ),
            Err(Refusal::WrongCaller { pty_id: 8 })
        );
        let answered = bridge
            .companion_requests
            .answer(&request.id, 7, crate::pty::instance_token(), now_ms())
            .unwrap();
        assert_eq!(answered.origin.as_deref(), Some("slack:item-0001"));
        assert!(bridge
            .companion_requests
            .open_for("slack:item-0001", now_ms())
            .is_empty());
    }

    /// The half that is easy to get backwards. The monitor classifies on a
    /// tick, so a session that has only just started — and any CLI the monitor
    /// cannot name at all — is `Unknown`; reading that as "not an agent" would
    /// leave it killable by any other agent for as long as that lasts.
    #[test]
    fn an_unclassified_terminal_is_protected_but_not_messaged() {
        let bridge = ContextBridge::default();
        let _ = bridge.port.set(1);
        let (_, mine) = bridge.mint_agent(1, "/w", None).unwrap();
        let me = bridge.identify(&mine).unwrap();

        // Stopping: refused while we cannot tell, and the wording says why.
        let err = may_act_on_terminal(&me, 2, TerminalRole::Unknown, "stop").unwrap_err();
        assert!(err.contains("may be another agent's session"), "got: {err}");
        // Messaging: also refused, but for the opposite reason — typing into
        // something that might be a shell runs what you sent.
        let err = may_message_terminal(2, TerminalRole::Unknown).unwrap_err();
        assert!(err.contains("can't yet tell"), "got: {err}");
        // And a known agent is messageable, a known shell is not.
        assert!(may_message_terminal(2, TerminalRole::Agent).is_ok());
        assert!(may_message_terminal(2, TerminalRole::NotAgent).is_err());
    }

    /// `paths_overlap` is a prefix test, so a path that normalises to nothing
    /// is a prefix of every path there is: claiming one collided with every
    /// held claim in the app — reading back the first holder on the way — and
    /// on an empty store took a claim that refused everybody everywhere.
    #[test]
    fn a_claim_cannot_name_everything() {
        let (mut claims, greedy, honest) = (Vec::new(), named("greedy"), named("honest"));
        for wildcard in ["", "/", "   ", "src/relative.ts"] {
            match claim(&mut claims, &greedy, &[wildcard], 100, "c1") {
                ClaimReply::Bad(_) => {}
                other => panic!(
                    "{wildcard:?} must be refused as a claim, got {}",
                    match other {
                        ClaimReply::Ok(m) | ClaimReply::Conflict(m) | ClaimReply::Bad(m) => m,
                    }
                ),
            }
        }
        assert!(claims.is_empty(), "a refused claim must not be stored");
        // A real path still works, and still only collides with itself.
        ok(claim(&mut claims, &honest, &["/w/real.ts"], 100, "c1"));
        assert_eq!(held(&claims).len(), 1);
    }

    #[test]
    fn a_credential_comparison_does_not_leak_its_prefix() {
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc", "abc1"));
        assert!(constant_time_eq("", ""));
    }

    #[test]
    fn managed_attempt_credentials_carry_task_identity_without_a_pty() {
        let bridge = ContextBridge::default();
        bridge.port.set(4100).unwrap();
        let binding = crate::tasks::AttemptBinding {
            run_id: "run_1".into(),
            attempt_id: "attempt_1".into(),
        };
        let (_, token) = bridge.mint_attempt("/repo", &binding).unwrap();
        let caller = bridge.identify(&token).unwrap();
        let Caller::Attempt(attempt) = caller else {
            panic!("managed attempt credential resolved to the wrong caller kind");
        };
        assert_eq!(attempt.cwd, "/repo");
        assert_eq!(attempt.run_id, "run_1");
        assert_eq!(attempt.attempt_id, "attempt_1");
        assert!(bridge.retire_attempt("attempt_1").is_some());
        assert!(bridge.identify(&token).is_none());
    }

    #[test]
    fn one_mesh_switch_flips_every_cross_session_surface() {
        let bridge = ContextBridge::default();
        let scopes = |enabled| {
            serde_json::json!([{
                "name": "app",
                "roots": ["/w/app"],
                "enabled": enabled,
            }])
        };
        let surfaces = [
            MeshSurface::Roster,
            MeshSurface::Claims,
            MeshSurface::History,
            MeshSurface::Send,
        ];

        bridge.set_mesh_scopes(&scopes(false)).unwrap();
        for surface in surfaces {
            assert!(!mesh_surface_enabled(&bridge, "/w/app", surface));
        }
        bridge.set_mesh_scopes(&scopes(true)).unwrap();
        for surface in surfaces {
            assert!(mesh_surface_enabled(&bridge, "/w/app/src", surface));
        }
    }

    /// A worktree that has been removed must not read as "Shared context is
    /// off". The fold from worktree to checkout is a `git` call, so it used to
    /// be only as durable as the directory — and removing the worktree is
    /// routinely the last thing an isolated task does, sometimes the very
    /// instruction the message being refused was carrying.
    #[test]
    fn a_removed_worktree_keeps_the_project_it_folded_to() {
        let bridge = ContextBridge::default();
        bridge
            .set_mesh_scopes(&serde_json::json!([{
                "name": "app",
                "roots": ["/w/app"],
                "enabled": true,
            }]))
            .unwrap();
        // A worktree is a *sibling* of its checkout, so containment alone never
        // sees it — this is why the fold exists at all.
        assert!(!mesh_enabled_in(
            &bridge.mesh_scopes.lock().unwrap(),
            "/w/app-wt-pr-1"
        ));

        // Remembered while the directory was still there to answer.
        bridge
            .worktree_roots
            .lock()
            .unwrap()
            .insert("/w/app-wt-pr-1".into(), Some("/w/app".into()));

        // The directory is gone now; `main_worktree` would fail. The gate still
        // resolves, and still says enabled.
        assert!(bridge.mesh_enabled_path("/w/app-wt-pr-1"));
        assert!(bridge.mesh_path_resolves("/w/app-wt-pr-1"));
    }

    /// The two halves the single refusal string used to conflate.
    #[test]
    fn an_unresolvable_path_is_not_the_same_as_a_switch_that_is_off() {
        let bridge = ContextBridge::default();
        bridge
            .set_mesh_scopes(&serde_json::json!([{
                "name": "app",
                "roots": ["/w/app"],
                "enabled": false,
            }]))
            .unwrap();
        // Owned by a project, whose switch is off: the setting really is the
        // reason, and the original message was right about this case.
        assert!(bridge.mesh_path_resolves("/w/app/src"));
        assert!(!bridge.mesh_enabled_path("/w/app/src"));

        // Owned by nothing. Same `false` from the gate, entirely different
        // cause — and no setting the user can flip will change it.
        bridge
            .worktree_roots
            .lock()
            .unwrap()
            .insert("/elsewhere/gone".into(), None);
        assert!(!bridge.mesh_path_resolves("/elsewhere/gone"));
        assert!(!bridge.mesh_enabled_path("/elsewhere/gone"));
    }

    /// Republishing scopes is the one event that can change which project owns
    /// a directory, so it is the one event that may drop a remembered fold.
    #[test]
    fn republishing_scopes_forgets_the_remembered_folds() {
        let bridge = ContextBridge::default();
        bridge
            .worktree_roots
            .lock()
            .unwrap()
            .insert("/w/app-wt-pr-1".into(), Some("/w/app".into()));
        bridge
            .set_mesh_scopes(&serde_json::json!([{
                "name": "app",
                "roots": ["/w/app"],
                "enabled": true,
            }]))
            .unwrap();
        assert!(bridge.worktree_roots.lock().unwrap().is_empty());
    }

    /// Warming only ever adds. A second pass must not re-probe a path whose
    /// answer is already known — that re-probe is what put a `git` subprocess
    /// on the path of every mesh tool call.
    #[test]
    fn warming_does_not_disturb_what_is_already_known() {
        let bridge = ContextBridge::default();
        bridge
            .worktree_roots
            .lock()
            .unwrap()
            .insert("/w/app-wt-pr-1".into(), Some("/w/app".into()));
        bridge.warm_worktree_roots(vec!["/w/app-wt-pr-1".to_string(), String::new()]);
        let roots = bridge.worktree_roots.lock().unwrap();
        assert_eq!(roots.get("/w/app-wt-pr-1"), Some(&Some("/w/app".into())));
        assert!(!roots.contains_key(""));
    }

    /// Claims are the caller's business only when they could collide with it.
    /// Unscoped, an agent learned every open project's claimed paths — even
    /// with shared context switched off for its own.
    #[test]
    fn claims_are_scoped_to_the_callers_tree() {
        let mine = Claim {
            id: "c1".into(),
            paths: vec!["/w/app/src/a.ts".into()],
            owner: "app (/w/app)".into(),
            owner_key: "pty:test:1".into(),
            pty_id: Some(1),
            instance: Some("test".into()),
            process_id: Some(std::process::id()),
            process_started_at: crate::mesh::current_process_started_at(),
            run_id: None,
            attempt_id: None,
            note: None,
            at_ms: 0,
            released_at_ms: None,
            released_by: None,
            refusals: Vec::new(),
        };
        let theirs = Claim {
            paths: vec!["/w/other/src/b.ts".into()],
            owner: "other (/w/other)".into(),
            ..mine.clone()
        };
        let project = |path: &str| {
            ["/w/app", "/w/other"]
                .into_iter()
                .find(|root| path_is_within(path, root))
        };
        let same =
            |left: &str, right: &str| project(left) == project(right) && project(left).is_some();
        assert!(claim_concerns_by(&mine, "/w/app", same));
        assert!(!claim_concerns_by(&theirs, "/w/app", same));
        // A subdirectory of the claimed tree still concerns me.
        assert!(claim_concerns_by(&mine, "/w/app/src", same));
        // An ancestor cwd is not a wildcard for every project beneath it.
        assert!(!claim_concerns_by(&mine, "/w", same));
    }

    #[test]
    fn an_owner_display_string_yields_its_directory() {
        assert_eq!(
            claim_owner_cwd("canopy (/w/canopy)").as_deref(),
            Some("/w/canopy")
        );
        assert_eq!(claim_owner_cwd("no directory here"), None);
    }

    #[test]
    fn tail_lines_returns_the_end_and_survives_short_input() {
        let text = (1..=10)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(tail_lines(&text, 3), "8\n9\n10");
        assert_eq!(tail_lines("only", 5), "only");
        assert_eq!(tail_lines("", 5), "");
    }

    fn proj(id: &str, roots: &[&str]) -> (String, String, Vec<String>) {
        (
            id.into(),
            id.to_uppercase(),
            roots.iter().map(|r| r.to_string()).collect(),
        )
    }

    #[test]
    fn research_resolves_to_exactly_one_project() {
        let projects = vec![
            proj("app", &["/Users/dev/app"]),
            proj("other", &["/Users/dev/other"]),
            // A sub-package registered as a component in its own right.
            proj("pkg", &["/Users/dev/app/packages/ui"]),
        ];

        let id = |cwd: &str| pick_project(&projects, cwd).map(|(id, ..)| id);
        assert_eq!(id("/Users/dev/app"), Some("app".into()));
        assert_eq!(id("/Users/dev/app/src/components"), Some("app".into()));
        // The nearer component wins, so a nested package's research does not
        // land in its parent's list.
        assert_eq!(id("/Users/dev/app/packages/ui/src"), Some("pkg".into()));
        // A sibling sharing a textual prefix is a different project.
        assert_eq!(id("/Users/dev/app-old"), None);
        // Outside every project there is no answer — the handler turns this
        // into an error rather than a machine-wide list, which is the whole
        // scoping rule.
        assert_eq!(id("/tmp/somewhere"), None);
    }

    #[test]
    fn a_worktree_resolves_to_the_checkout_it_came_from() {
        // The bug this fixes: agents work in worktrees constantly — it is how
        // every isolated micro-task runs, including the one that implements
        // research — and `<repo>-wt-<branch>` is a *sibling* of the checkout,
        // so no component path contains it. Research refused exactly the
        // sessions most likely to produce any, and an agent with nowhere legal
        // to write hand-wrote the store instead.
        let projects = vec![proj("app", &["/Users/dev/app"])];
        let wt = "/Users/dev/app-wt-feat-x";
        // Unresolvable on its own — this is the refusal that was happening.
        assert!(pick_project(&projects, wt).is_none());
        // Resolved through git, it lands on the project that owns it.
        let id =
            resolve_project(&projects, wt, |_| Some("/Users/dev/app".into())).map(|(id, ..)| id);
        assert_eq!(id, Some("app".into()));
    }

    #[test]
    fn resolving_through_git_never_invents_a_project() {
        let projects = vec![proj("app", &["/Users/dev/app"])];
        // Not a repo at all: git answers nothing and so do we.
        assert!(resolve_project(&projects, "/tmp/elsewhere", |_| None).is_none());
        // A repo, but not one that is open here — the checkout it resolves to
        // still has to be a project, or this would attach research to whatever
        // happened to be first in the list.
        assert!(
            resolve_project(&projects, "/Users/dev/other-wt-x", |_| Some(
                "/Users/dev/other".into()
            ))
            .is_none()
        );
        // git pointing back at the same directory is not a second chance.
        assert!(resolve_project(&projects, "/tmp/elsewhere", |c| Some(c.to_string())).is_none());
    }

    #[test]
    fn a_direct_hit_never_pays_for_the_git_call() {
        // The fallback is a subprocess; it must not run when the cwd already
        // answers, which is the overwhelming majority of calls.
        let projects = vec![proj("app", &["/Users/dev/app"])];
        let id = resolve_project(&projects, "/Users/dev/app/src", |_| {
            panic!("git was consulted for a directory that already resolved")
        })
        .map(|(id, ..)| id);
        assert_eq!(id, Some("app".into()));
    }

    #[test]
    fn a_project_with_no_components_claims_nothing() {
        let projects = vec![proj("empty", &[]), proj("blank", &[""])];
        assert!(pick_project(&projects, "/Users/dev/app").is_none());
        // An empty root must not match every directory on the machine.
        assert!(pick_project(&projects, "/").is_none());
    }

    fn mesh_msg(
        from: Option<u32>,
        from_cwd: &str,
        to: u32,
        to_cwd: &str,
    ) -> crate::mesh::MeshMessage {
        crate::mesh::MeshMessage {
            id: "m1".into(),
            from_pty_id: from,
            from_cwd: (!from_cwd.is_empty()).then(|| from_cwd.to_string()),
            from_name: None,
            from_agent: None,
            from_task: None,
            to_pty_id: to,
            to_cwd: (!to_cwd.is_empty()).then(|| to_cwd.to_string()),
            to_name: None,
            to_agent: None,
            to_task: None,
            text: "x".into(),
            delivered: None,
            items: Vec::new(),
            reply_to: None,
            reference: None,
            instance: Some("run-1".into()),
            at_ms: 0,
            submitted: true,
        }
    }

    fn agent_caller(pty_id: u32, instance: &str, cwd: &str) -> Caller {
        Caller::Agent(AgentIdentity {
            pty_id,
            instance: instance.into(),
            cwd: cwd.into(),
            run_id: None,
            attempt_id: None,
            spawn_depth: 0,
            parent_pty_id: None,
        })
    }

    /// The mesh's read scoping: your own traffic, or traffic in your tree —
    /// and never another project's. Same posture as claims, and the tree arm
    /// is what keeps history readable after a restart hands out new pty ids.
    #[test]
    fn mesh_history_is_scoped_like_claims() {
        let msg = mesh_msg(Some(3), "/w/app", 7, "/w/app/.claude/worktrees/x");
        let project = |path: &str| {
            ["/w/app", "/w/other"]
                .into_iter()
                .find(|root| path_is_within(path, root))
        };
        let same =
            |left: &str, right: &str| project(left) == project(right) && project(left).is_some();
        // Sender and receiver both see it, by credential.
        assert!(mesh_concerns_by(
            &msg,
            &agent_caller(3, "run-1", "/elsewhere"),
            same
        ));
        assert!(mesh_concerns_by(
            &msg,
            &agent_caller(7, "run-1", "/elsewhere"),
            same
        ));
        // A pty id from another app run names a different terminal now.
        assert!(!mesh_concerns_by(
            &msg,
            &agent_caller(3, "run-2", "/elsewhere"),
            same,
        ));
        // But the tree still answers: a relaunched agent working where the old
        // one was reads the old one's traffic.
        assert!(mesh_concerns_by(
            &msg,
            &agent_caller(9, "run-2", "/w/app"),
            same
        ));
        assert!(mesh_concerns_by(
            &msg,
            &agent_caller(9, "run-2", "/w/app/src"),
            same
        ));
        // A different project sees nothing.
        assert!(!mesh_concerns_by(
            &msg,
            &agent_caller(9, "run-2", "/w/other"),
            same
        ));
        assert!(!mesh_concerns_by(
            &msg,
            &agent_caller(9, "run-2", "/w"),
            same
        ));
        // The companion asks for the user and sees everything.
        assert!(mesh_concerns_by(&msg, &Caller::Root, same));
    }

    #[test]
    fn a_mesh_notice_carries_the_id_and_points_at_the_store_when_clipped() {
        // Short, single line, no items: the notice IS the message.
        let n = mesh_notice("m7", None, "take src/auth.ts", 0);
        assert_eq!(n, "[mesh m7] take src/auth.ts");
        // A reply names its thread.
        let n = mesh_notice("m8", Some("m7"), "done", 0);
        assert!(n.starts_with("[mesh m8, replying to m7] done"), "got: {n}");
        // Multi-line: flattened preview plus the pointer, because the real
        // body is on the mesh, not in the keystrokes.
        let n = mesh_notice("m9", None, "line one\nline two", 0);
        assert!(n.contains("line one line two"), "got: {n}");
        assert!(n.contains("canopy_mesh get m9"), "got: {n}");
        // Long: clipped at the char budget, never mid-character.
        let long = "é".repeat(MESH_NOTICE_CHARS + 50);
        let n = mesh_notice("m10", None, &long, 0);
        assert!(n.contains("canopy_mesh get m10"), "got: {n}");
        // Items always earn the pointer, and are counted.
        let n = mesh_notice("m11", None, "see attached", 2);
        assert!(n.contains("(2 shared item(s))"), "got: {n}");
    }

    #[test]
    fn mcp_less_agents_receive_the_message_not_a_dead_store_pointer() {
        for agent in ["aider", "omp"] {
            let mut message = mesh_msg(Some(3), "/w/app", 7, "/w/app");
            message.id = "m12".into();
            message.to_agent = Some(agent.into());
            message.text = "first line\nsecond line".into();
            message.items = vec![crate::mesh::MeshItem {
                kind: "file".into(),
                path: "/w/app/build.log".into(),
                note: None,
            }];
            let notice = mesh_notice_for(&message);
            assert!(notice.contains("first line second line"), "{notice}");
            assert!(notice.contains("/w/app/build.log"), "{notice}");
            assert!(!notice.contains("canopy_mesh get"), "{notice}");

            message.text = "x".repeat(MESH_INLINE_CHARS + 20);
            let notice = mesh_notice_for(&message);
            assert!(notice.contains("[truncated]"), "{notice}");
            assert!(!notice.contains("canopy_mesh get"), "{notice}");
        }
    }

    #[test]
    fn mesh_ids_order_by_their_sequence() {
        assert!(mesh_seq("m10") > mesh_seq("m9"));
        assert_eq!(mesh_seq("not-an-id"), 0);
    }

    #[test]
    fn shared_items_are_typed_by_what_they_are() {
        assert_eq!(item_kind("/w/shot.PNG"), "image");
        assert_eq!(item_kind("/w/build.log"), "file");
        assert_eq!(item_kind("/w/noext"), "file");
    }

    #[test]
    fn resolve_terminal_name_matches_human_title_description_and_codename() {
        let candidates = vec![
            TerminalNameCandidate {
                id: 11,
                name: "Broomstick 11".into(),
                title: Some("Relay onboarding".into()),
                description: Some("Shortening the paywall screen on Android".into()),
                dir: Some("relay".into()),
            },
            TerminalNameCandidate {
                id: 14,
                name: "Drift 3".into(),
                title: Some("Billing API migration".into()),
                description: Some("Fixing invoice tax rounding".into()),
                dir: Some("billing".into()),
            },
        ];

        // Exact human title
        assert_eq!(
            resolve_terminal_name(&candidates, "Relay onboarding"),
            Ok(11)
        );
        // Partial title
        assert_eq!(resolve_terminal_name(&candidates, "onboarding"), Ok(11));
        // Descriptive keywords spanning title + description
        assert_eq!(
            resolve_terminal_name(&candidates, "android paywall"),
            Ok(11)
        );
        assert_eq!(
            resolve_terminal_name(&candidates, "invoice rounding"),
            Ok(14)
        );
        // Legacy codename still works
        assert_eq!(resolve_terminal_name(&candidates, "Broomstick 11"), Ok(11));

        // Ambiguous query lists human titles, not internal codenames
        let ambiguous = vec![
            TerminalNameCandidate {
                id: 11,
                name: "Broomstick 11".into(),
                title: Some("Relay onboarding".into()),
                description: None,
                dir: None,
            },
            TerminalNameCandidate {
                id: 12,
                name: "Lantern 4".into(),
                title: Some("Android onboarding".into()),
                description: None,
                dir: None,
            },
        ];
        let err = resolve_terminal_name(&ambiguous, "onboarding").unwrap_err();
        assert!(err.contains("Relay onboarding"), "got: {err}");
        assert!(err.contains("Android onboarding"), "got: {err}");
        assert!(!err.contains("Broomstick 11"), "got: {err}");

        // Unknown query also lists running agents by human title
        let missing = resolve_terminal_name(&candidates, "nonexistent").unwrap_err();
        assert!(missing.contains("Relay onboarding"), "got: {missing}");
        assert!(missing.contains("Billing API migration"), "got: {missing}");
        assert!(!missing.contains("Broomstick 11"), "got: {missing}");
    }
}
