//! Workspace registry + scoped filesystem access + file watching.
//!
//! Multi-project: any number of workspace roots can be registered in one window.
//! Every fs command validates its path against the registered roots (scoped
//! allowlist). Each root gets a notify watcher; external changes are emitted as
//! `fs:change` events which drive the tree refresh and the diff-first workflow.

use crate::winproc::NoConsoleWindow;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct WorkspaceManager {
    roots: Mutex<Vec<PathBuf>>,
    watchers: Mutex<HashMap<PathBuf, RecommendedWatcher>>,
    /// Single files outside every root that the user opened through the OS or
    /// the command line. Exact canonical paths, never their folders: opening
    /// ~/notes.txt must not make the rest of ~ readable. Only native code adds
    /// to this (cli.rs), because the renderer is not a trust boundary. It lasts
    /// for this app run.
    files: Mutex<Vec<PathBuf>>,
    /// Files granted by clicking a terminal link (Settings → Privacy). Kept apart
    /// from `files` so turning the setting off can take exactly these back.
    link_files: Mutex<Vec<PathBuf>>,
    /// Whether a terminal link may grant a file outside every root
    /// (Settings → Privacy, off by default). Held here, not only in the
    /// renderer, so `fs_grant_link_file` checks it itself.
    link_grants: std::sync::atomic::AtomicBool,
}

/// More than anyone opens loose in one run; the oldest grant goes first.
const MAX_GRANTED_FILES: usize = 512;

impl WorkspaceManager {
    /// Let the editor read and write this one file. Called only for a file the
    /// user named to the OS or a terminal.
    pub fn grant_file(&self, path: &Path) {
        let Ok(canonical) = path.canonicalize() else {
            return;
        };
        if !canonical.is_file() {
            return;
        }
        let mut files = self.files.lock().unwrap();
        files.retain(|p| p != &canonical);
        if files.len() >= MAX_GRANTED_FILES {
            files.remove(0);
        }
        files.push(canonical);
    }

    fn allows(&self, canonical: &Path) -> bool {
        self.roots
            .lock()
            .unwrap()
            .iter()
            .any(|root| canonical.starts_with(root))
            || self.files.lock().unwrap().iter().any(|f| f == canonical)
            || self
                .link_files
                .lock()
                .unwrap()
                .iter()
                .any(|f| f == canonical)
    }

    /// Like `grant_file`, for a file named by a terminal link click.
    fn grant_link_file(&self, canonical: PathBuf) {
        let mut files = self.link_files.lock().unwrap();
        files.retain(|p| p != &canonical);
        if files.len() >= MAX_GRANTED_FILES {
            files.remove(0);
        }
        files.push(canonical);
    }
}

/// Settings → Privacy → "Open files outside the project from terminal links".
/// The renderer mirrors the setting here; the grant command checks it.
#[tauri::command]
pub fn fs_set_link_grants(state: State<'_, WorkspaceManager>, enabled: bool) {
    state
        .link_grants
        .store(enabled, std::sync::atomic::Ordering::SeqCst);
    // Turning it off takes back what it allowed, not only the ability to ask.
    if !enabled {
        state.link_files.lock().unwrap().clear();
    }
}

/// Folders under the home directory that hold credentials, browser profiles and
/// shell history. A terminal link is never allowed to open anything in them.
const SENSITIVE_HOME_DIRS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".config",
    ".password-store",
    ".local/share/keyrings",
    ".claude",
    ".codex",
    ".gemini",
    ".cursor",
    "Library/Keychains",
    "Library/Application Support",
    "Library/Cookies",
    "Library/Mail",
    "Library/Messages",
    "Library/Safari",
    "AppData",
];

/// Files that hold credentials wherever they live.
fn credential_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".netrc"
            | ".npmrc"
            | ".pypirc"
            | ".pgpass"
            | ".git-credentials"
            | ".bash_history"
            | ".zsh_history"
            | ".zshrc"
            | ".bashrc"
            | ".profile"
            | ".zprofile"
            | "credentials"
            | "credentials.json"
            | "auth.json"
            | "secrets.json"
    ) || lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.starts_with("id_ecdsa")
        || lower.starts_with("id_dsa")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".kdbx")
}

/// Why a path may not be granted from a terminal link, even with the setting on.
/// `home` is the canonical home directory. Pure so it can be tested. Matching is
/// case-insensitive: a macOS or Windows volume can be, and being wrong the
/// permissive way here is the failure that matters.
fn link_grant_refusal(canonical: &Path, home: Option<&Path>) -> Option<&'static str> {
    let lower = |p: &Path| p.to_string_lossy().to_ascii_lowercase();
    if let Some(home) = home {
        let path = lower(canonical);
        let base = lower(home);
        if let Some(rest) = path.strip_prefix(&base) {
            let rest = rest.trim_start_matches(['/', '\\']);
            for sensitive in SENSITIVE_HOME_DIRS {
                let dir = sensitive.to_ascii_lowercase();
                if rest == dir
                    || rest.starts_with(&format!("{dir}/"))
                    || rest.starts_with(&format!("{dir}\\"))
                {
                    return Some("That location holds credentials or private data and is never opened from a link.");
                }
            }
        }
    }
    let name = canonical.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if credential_file_name(name) {
        return Some("That file holds credentials and is never opened from a link.");
    }
    None
}

/// Cap on a hover preview read.
const PREVIEW_MAX_BYTES: u64 = 256 * 1024;

/// Roots a preview may read: agent scratch (`~/.canopy/sessions`, `~/.canopy/spot`) and temp dirs.
/// Kept narrow because the read needs no click and any webview content can request it.
fn preview_allowed_roots(home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = home {
        roots.push(home.join(".canopy").join("sessions"));
        roots.push(home.join(".canopy").join("spot"));
    }
    roots.push(std::env::temp_dir());
    roots.push(PathBuf::from("/tmp"));
    roots.push(PathBuf::from("/private/tmp"));
    roots.push(PathBuf::from("/var/tmp"));
    // Canonicalized, so a symlinked temp dir matches resolved file paths.
    roots
        .into_iter()
        .filter_map(|r| r.canonicalize().ok())
        .collect()
}

/// Bounded read of a file under the preview roots; credentials refused. The path is re-checked
/// after opening to catch a symlink swap. `home` must be canonical.
fn read_preview_file(
    path: &str,
    home: Option<&Path>,
    max_bytes: Option<u64>,
) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let requested = Path::new(path);
    if !requested.is_absolute() {
        return Err("Only an absolute path can be previewed.".into());
    }
    let roots = preview_allowed_roots(home);
    let authorize = || -> Result<PathBuf, String> {
        let canonical = requested.canonicalize().map_err(|e| e.to_string())?;
        if !canonical.is_file() {
            return Err("That is not a file.".into());
        }
        if !roots.iter().any(|root| canonical.starts_with(root)) {
            return Err("That file is outside the folders previews are read from.".into());
        }
        if let Some(reason) = link_grant_refusal(&canonical, home) {
            return Err(reason.into());
        }
        Ok(canonical)
    };
    let canonical = authorize()?;
    let limit = max_bytes
        .unwrap_or(PREVIEW_MAX_BYTES)
        .min(PREVIEW_MAX_BYTES);
    let mut file = std::fs::File::open(&canonical).map_err(|e| e.to_string())?;
    let opened = same_file::Handle::from_file(file.try_clone().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let current = authorize()?;
    let now = same_file::Handle::from_path(&current).map_err(|e| e.to_string())?;
    if opened != now {
        return Err("file changed while opening; retry the read".into());
    }
    let mut bytes = Vec::new();
    file.by_ref()
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    Ok(bytes)
}

/// Hover preview of an agent scratch file. Desktop only: deliberately not in `remote::GRANTS`.
#[tauri::command]
pub async fn fs_read_preview(
    path: String,
    max_bytes: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|h| h.is_absolute())
        .and_then(|h| h.canonicalize().ok());
    tauri::async_runtime::spawn_blocking(move || {
        read_preview_file(&path, home.as_deref(), max_bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map(tauri::ipc::Response::new)
}

/// Let the editor open this one file, named by a click on a terminal link.
/// Refused unless the Privacy setting is on; the grant is that exact file for
/// this app run, never its folder (see `grant_file`).
#[tauri::command]
pub fn fs_grant_link_file(state: State<'_, WorkspaceManager>, path: String) -> Result<(), String> {
    grant_outside_file(&state, &path)
}

/// The grant behind a terminal link, also used when an agent asks the editor
/// to open a file outside every project: same setting, same credential guard.
pub(crate) fn grant_outside_file(state: &WorkspaceManager, path: &str) -> Result<(), String> {
    if !state.link_grants.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("Opening files outside the project is off in Settings → Privacy.".into());
    }
    let requested = Path::new(path);
    if !requested.is_absolute() {
        return Err("Only an absolute path can be opened from a link.".into());
    }
    let canonical = requested.canonicalize().map_err(|e| e.to_string())?;
    if !canonical.is_file() {
        return Err("That is not a file.".into());
    }
    // The canonical home, so a symlinked home (`/home` -> `/data/home`) still
    // matches the canonical path it is compared with. Windows has USERPROFILE.
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|h| h.is_absolute())
        .and_then(|h| h.canonicalize().ok());
    if let Some(reason) = link_grant_refusal(&canonical, home.as_deref()) {
        return Err(reason.into());
    }
    state.grant_link_file(canonical);
    Ok(())
}

// Shared by every renderer window. A renderer disappearing cannot let another
// window repeat an operation whose CLI may still be executing.
static BUILD_OPERATIONS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

#[tauri::command]
pub fn build_operation_acquire(key: String) -> Result<String, String> {
    if key.is_empty()
        || key.len() > 512
        || !key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ":-_.".contains(c))
    {
        return Err("Invalid build operation identity".into());
    }
    let mut held = BUILD_OPERATIONS
        .get_or_init(Default::default)
        .lock()
        .map_err(|e| e.to_string())?;
    if held.contains_key(&key) {
        return Err("An operation is already running for this resource".into());
    }
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|e| e.to_string())?;
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    held.insert(key, token.clone());
    Ok(token)
}

#[tauri::command]
pub fn build_operation_release(key: String, token: String) -> Result<(), String> {
    let mut held = BUILD_OPERATIONS
        .get_or_init(Default::default)
        .lock()
        .map_err(|e| e.to_string())?;
    if held.get(&key) != Some(&token) {
        return Err("Build operation ownership changed".into());
    }
    held.remove(&key);
    Ok(())
}

#[derive(Serialize, Clone)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Serialize, Clone)]
pub struct FsStatEntry {
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
}

#[derive(Serialize, Clone)]
pub struct FsChange {
    pub root: String,
    pub paths: Vec<String>,
    pub kind: String,
    pub overflow: bool,
}

/// "Whatever git would say about this root just changed." One event, one
/// debounce, one place — rather than a `setInterval` per panel.
#[derive(Serialize, Clone)]
pub struct GitChange {
    pub root: String,
}

// ---------- git state: watched, not polled ----------

/// One quiet-period timer serves both filesystem and git state. A package
/// install can produce tens of thousands of notify callbacks; retaining one
/// task and one bounded, deduplicated path set per root keeps that burst from
/// becoming renderer IPC and timer pressure.
const WATCH_SETTLE_MS: u64 = 150;
const MAX_PENDING_WATCH_PATHS: usize = 2_048;
const MAX_PENDING_WATCH_BYTES: usize = 512 * 1024;

struct PendingWatch {
    paths: HashSet<String>,
    path_bytes: usize,
    kind: Option<String>,
    overflow: bool,
    git_dirty: bool,
    last_change: Instant,
}

impl PendingWatch {
    fn new() -> Self {
        Self {
            paths: HashSet::new(),
            path_bytes: 0,
            kind: None,
            overflow: false,
            git_dirty: false,
            last_change: Instant::now(),
        }
    }

    fn push(&mut self, path: String, kind: &str) {
        self.kind = Some(match self.kind.take() {
            None => kind.to_string(),
            Some(current) if current == kind => current,
            Some(_) => "other".to_string(),
        });
        if self.paths.contains(&path) || self.overflow {
            return;
        }
        if self.paths.len() >= MAX_PENDING_WATCH_PATHS
            || self.path_bytes.saturating_add(path.len()) > MAX_PENDING_WATCH_BYTES
        {
            self.overflow = true;
            return;
        }
        self.path_bytes += path.len();
        self.paths.insert(path);
    }
}

fn watch_pending() -> &'static Mutex<HashMap<String, PendingWatch>> {
    static PENDING: OnceLock<Mutex<HashMap<String, PendingWatch>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Does this path mean git's own state moved?
///
/// A commit, a stage, a branch switch or a fetch lands as writes inside `.git`
/// — which is exactly what the file-change feed filters out, so this is the
/// only place they can be noticed. Three kinds of churn are skipped: object
/// writes (an agent's blob is not a state change any panel can see), reflogs
/// (they follow the ref that already fired), and `.lock` files — git writes
/// `index.lock` before `index`, and reacting to the lock means asking a repo
/// that is mid-write, and racing the very write we are watching.
pub(crate) fn touches_git_state(path: &str) -> bool {
    // notify yields native separators. Normalize only for matching so Windows
    // `.git` and `node_modules` churn gets the same filtering as Unix.
    let normalized = path.replace('\\', "/");
    let Some((_, rest)) = normalized.rsplit_once("/.git/") else {
        return false;
    };
    // A linked worktree's HEAD and index live at
    // `<main>/.git/worktrees/<name>/HEAD`; strip that middle so the same match
    // covers worktrees, which is most of Canopy's usage.
    let rest = rest
        .strip_prefix("worktrees/")
        .and_then(|r| r.split_once('/'))
        .map(|(_, r)| r)
        .unwrap_or(rest);
    if rest.ends_with(".lock") || rest.starts_with("objects/") || rest.starts_with("logs/") {
        return false;
    }
    rest.starts_with("refs/")
        || rest.starts_with("rebase-merge/")
        || rest.starts_with("rebase-apply/")
        || matches!(
            rest,
            "HEAD"
                | "index"
                | "packed-refs"
                | "FETCH_HEAD"
                | "ORIG_HEAD"
                | "MERGE_HEAD"
                | "REBASE_HEAD"
                | "CHERRY_PICK_HEAD"
                | "REVERT_HEAD"
                | "BISECT_LOG"
        )
}

fn ignored_watch_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    normalized.split('/').any(|component| {
        matches!(
            component,
            "node_modules" | ".git" | "target" | ".next" | "dist" | "build" | ".venv"
        )
    })
}

/// Merge a native callback into the root's single bounded pending batch. Only
/// the caller that creates the entry creates a timer; later callbacks merely
/// move its quiet-period boundary and add deduplicated paths.
fn queue_watch_event<R: tauri::Runtime>(
    app: &AppHandle<R>,
    root: &str,
    paths: Vec<String>,
    kind: &str,
    git_dirty: bool,
) {
    let start_timer = {
        let mut pending = watch_pending().lock().unwrap();
        let start = !pending.contains_key(root);
        let batch = pending
            .entry(root.to_string())
            .or_insert_with(PendingWatch::new);
        batch.last_change = Instant::now();
        batch.git_dirty |= git_dirty;
        for path in paths {
            batch.push(path, kind);
        }
        start
    };
    if !start_timer {
        return;
    }

    let app = app.clone();
    let root = root.to_string();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(WATCH_SETTLE_MS)).await;
            let batch = {
                let mut pending = watch_pending().lock().unwrap();
                let Some(batch) = pending.get(&root) else {
                    return;
                };
                if batch.last_change.elapsed() < Duration::from_millis(WATCH_SETTLE_MS) {
                    None
                } else {
                    pending.remove(&root)
                }
            };
            let Some(batch) = batch else {
                continue;
            };

            if batch.git_dirty {
                let _ = app.emit("git:change", GitChange { root: root.clone() });
            }
            if !batch.paths.is_empty() || batch.overflow {
                let mut paths: Vec<String> = batch.paths.into_iter().collect();
                paths.sort_unstable();
                let _ = app.emit(
                    "fs:change",
                    FsChange {
                        root: root.clone(),
                        paths,
                        kind: batch.kind.unwrap_or_else(|| "other".into()),
                        overflow: batch.overflow,
                    },
                );
            }
            return;
        }
    });
}

/// Test and call-site shorthand for git-only changes.
fn pulse_git<R: tauri::Runtime>(app: &AppHandle<R>, root: &str) {
    queue_watch_event(app, root, Vec::new(), "other", true);
}

pub(crate) fn check_scope(
    state: &State<'_, WorkspaceManager>,
    path: &Path,
) -> Result<PathBuf, String> {
    let canonical = canonicalize_lenient(path)?;
    if state.allows(&canonical) {
        Ok(canonical)
    } else {
        Err(format!(
            "path outside workspace scope: {}",
            canonical.display()
        ))
    }
}

/// Resolve symlinks in the deepest existing ancestor of `path` and re-attach
/// the not-yet-existing tail, so a file that does not exist yet still resolves.
fn canonicalize_lenient(path: &Path) -> Result<PathBuf, String> {
    // Canonicalize the deepest existing ancestor so new files still validate.
    let mut existing = path.to_path_buf();
    let mut suffix = PathBuf::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|n| n.to_owned()) else {
            return Err("invalid path".into());
        };
        // Prepend the component WITHOUT join("") on the first pass: joining an
        // empty PathBuf appends a trailing separator, so a single new file came
        // out as "name/" and every create/rename wrote to a directory path,
        // failing with ENOENT. Build the suffix slash-free instead.
        suffix = if suffix.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            Path::new(&name).join(&suffix)
        };
        existing = existing
            .parent()
            .ok_or_else(|| "invalid path".to_string())?
            .to_path_buf();
    }
    let mut canonical = existing.canonicalize().map_err(|e| e.to_string())?;
    // join("") would append a trailing slash and break file reads with ENOTDIR
    if !suffix.as_os_str().is_empty() {
        canonical = canonical.join(suffix);
    }
    Ok(canonical)
}

// ---------- repo-scoped containment ----------
//
// `check_scope` canonicalizes the deepest *existing* ancestor and appends the
// rest, which is right for a file about to be created and wrong for a file a
// teammate named: a symlink inside the repo (`docs -> /home/me`) canonicalizes
// to somewhere else entirely, and the workspace roots may well include that
// place too. A path that arrived in a share card or a blob link is therefore
// held to the repo it names, after every symlink on the way is resolved.

/// A repo-relative path as a teammate may name one: plain `/`-separated
/// segments, nothing absolute, no `.`/`..`, no backslash or drive letter, no
/// percent-encoded dot/slash/backslash, nothing inside `.git`, and no control
/// or bidi characters. The same rules as `safeRepoPath`/`validCardPath` in the
/// frontend, checked again here because the frontend is not a trust boundary.
pub(crate) fn valid_repo_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.len() > 1024 || rel.starts_with('/') {
        return false;
    }
    if rel.chars().any(|c| {
        c.is_control()
            || c == '\\'
            || ('\u{202a}'..='\u{202e}').contains(&c)
            || ('\u{2066}'..='\u{2069}').contains(&c)
    }) {
        return false;
    }
    let lower = rel.to_ascii_lowercase();
    if ["%2e", "%2f", "%5c", "%00"]
        .iter()
        .any(|p| lower.contains(p))
    {
        return false;
    }
    let segments: Vec<&str> = rel.split('/').collect();
    let first = segments[0].as_bytes();
    if first.len() >= 2 && first[0].is_ascii_alphabetic() && first[1] == b':' {
        return false;
    }
    segments
        .iter()
        .all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.eq_ignore_ascii_case(".git"))
}

/// `repo/rel`, canonical, only when it exists and — every symlink resolved —
/// is still inside the canonical `repo`. No ancestor fallback: a path that does
/// not exist is refused, so nothing about it can be resolved later elsewhere.
pub(crate) fn contained_in_repo(repo: &Path, rel: &str) -> Result<PathBuf, String> {
    if !valid_repo_rel(rel) {
        return Err("invalid repo path".into());
    }
    let root = repo
        .canonicalize()
        .map_err(|e| format!("repo not found: {e}"))?;
    let full = root
        .join(rel)
        .canonicalize()
        .map_err(|_| "file not found in this checkout".to_string())?;
    if full.starts_with(&root) && full != root {
        Ok(full)
    } else {
        Err("path leaves the repository".into())
    }
}

/// The real location of a repo-relative file, for opening a shared or linked
/// file: workspace-scoped like every fs command, then held to `repo` itself.
#[tauri::command]
pub fn fs_repo_path(
    state: State<'_, WorkspaceManager>,
    repo: String,
    path: String,
) -> Result<String, String> {
    let root = check_scope(&state, Path::new(&repo))?;
    let full = contained_in_repo(&root, &path)?;
    // Re-scoped after resolution, so the answer is a path the workspace allows.
    check_scope(&state, &full)?;
    Ok(full.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn workspace_add(
    app: AppHandle,
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<String, String> {
    let canonical = PathBuf::from(&path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !canonical.is_dir() {
        return Err("not a directory".into());
    }
    {
        let mut roots = state.roots.lock().unwrap();
        if !roots.contains(&canonical) {
            roots.push(canonical.clone());
        }
    }
    // Watch the root; emit fs:change for external edits (diff-first workflow).
    let root_str = canonical.to_string_lossy().to_string();
    let emit_root = root_str.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            let kind = match event.kind {
                notify::EventKind::Create(_) => "create",
                notify::EventKind::Modify(_) => "modify",
                notify::EventKind::Remove(_) => "remove",
                _ => "other",
            };
            let touched: Vec<String> = event
                .paths
                .iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            let paths: Vec<String> = touched
                .iter()
                // node_modules / .git churn would flood the UI
                .filter(|p| !ignored_watch_path(p))
                .cloned()
                .collect();
            // The panels that used to poll git want both halves: a write to a
            // tracked file changes what `status` says, and a write inside .git
            // is a commit, a stage or a branch switch. Both now share one
            // bounded per-root coalescer and one quiet-period task.
            let git_dirty = !paths.is_empty() || touched.iter().any(|p| touches_git_state(p));
            if !paths.is_empty() || git_dirty {
                queue_watch_event(&app, &emit_root, paths, kind, git_dirty);
            }
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&canonical, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    // A linked worktree keeps no state of its own: its `.git` is a file, and
    // HEAD, the index and every ref live in the main checkout's `.git`, outside
    // this root. Without a second watch there, a branch switch or a commit made
    // in a worktree — which is how Canopy is normally used — would be invisible
    // to the watcher, and the panels would be back to polling for it.
    if let Some(git_dir) = crate::git::common_dir(&canonical) {
        if !git_dir.starts_with(&canonical) {
            // Best-effort: a repo we can't watch just means git state settles a
            // beat later, when a worktree file next changes.
            let _ = watcher.watch(&git_dir, RecursiveMode::Recursive);
        }
    }
    state.watchers.lock().unwrap().insert(canonical, watcher);
    Ok(root_str)
}

#[tauri::command]
pub async fn workspace_remove(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<(), String> {
    let canonical = PathBuf::from(&path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    state.roots.lock().unwrap().retain(|r| r != &canonical);
    // Dropping the watcher stops it.
    state.watchers.lock().unwrap().remove(&canonical);
    watch_pending()
        .lock()
        .unwrap()
        .remove(&canonical.to_string_lossy().to_string());
    Ok(())
}

// Stays sync: an in-memory Vec read with no IO, so it never blocks. (Async
// commands that borrow State must return a Result; this returns a bare Vec, and
// there is no reason to wrap it just to move a lock-and-clone off the main thread.)
#[tauri::command]
pub fn workspace_list(state: State<'_, WorkspaceManager>) -> Vec<String> {
    state
        .roots
        .lock()
        .unwrap()
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

/// The registered roots as paths, for the callers that need to re-check a path
/// against them away from `State` (cleanup.rs validates on a worker thread).
pub(crate) fn roots_of(state: &State<'_, WorkspaceManager>) -> Vec<PathBuf> {
    state.roots.lock().unwrap().clone()
}

const READ_DIR_MAX_ENTRIES: usize = 4096;
const READ_DIR_MAX_BYTES: usize = 2 * 1024 * 1024;

fn read_dir_bounded(
    dir: &Path,
    max_entries: usize,
    max_bytes: usize,
) -> Result<Vec<DirEntry>, String> {
    let mut entries = Vec::new();
    let mut retained = 0usize;
    for result in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let Ok(entry) = result else { continue };
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path().to_string_lossy().to_string();
        let charge = name.len().saturating_add(path.len()).saturating_add(32);
        if entries.len() >= max_entries || retained.saturating_add(charge) > max_bytes {
            return Err(format!(
                "directory listing exceeds its {max_entries}-entry/{max_bytes}-byte limit"
            ));
        }
        retained += charge;
        entries.push(DirEntry { name, path, is_dir });
    }
    Ok(entries)
}

#[tauri::command]
pub async fn fs_read_dir(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<Vec<DirEntry>, String> {
    let dir = check_scope(&state, Path::new(&path))?;
    let mut entries =
        crate::blocking::io(|| read_dir_bounded(&dir, READ_DIR_MAX_ENTRIES, READ_DIR_MAX_BYTES))?;
    entries.sort_by(|a, b| {
        (b.is_dir, a.name.to_lowercase())
            .partial_cmp(&(a.is_dir, b.name.to_lowercase()))
            .unwrap()
            .then(std::cmp::Ordering::Equal)
    });
    Ok(entries)
}

/// Nothing the WebView can do with a file this size is worth the copy: the
/// bytes are serialized across IPC and then held in the renderer's heap. The
/// frontend applies far tighter, per-viewer limits before it ever asks (see
/// fileOpen.ts); this is the backstop that keeps *any* caller — the LSP file
/// provider, an agent tool — from moving a DVD image into the WebView.
const MAX_READ_BYTES: u64 = 512 * 1024 * 1024;

fn read_file_capped(source: std::fs::File, requested_max: Option<u64>) -> Result<Vec<u8>, String> {
    let max = requested_max.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES);
    let initial_len = source.metadata().map_err(|e| e.to_string())?.len();
    if initial_len > max {
        return Err(format!(
            "file is too large to load ({initial_len} bytes; limit {max})"
        ));
    }

    // Read through the already-open handle and stop after max+1 bytes. A path
    // replacement cannot switch this handle underneath us, and concurrent file
    // growth can allocate at most one byte past the caller's limit before it is
    // rejected. This closes the old metadata(path) -> read(path) race that could
    // allocate the generic 512 MiB backstop for an 8 MiB frontend request.
    let mut bytes = Vec::new();
    source
        .take(max.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > max {
        return Err(format!(
            "file grew past the read limit ({} bytes; limit {max})",
            bytes.len()
        ));
    }
    Ok(bytes)
}

/// Returns raw file bytes (no base64) via tauri::ipc::Response.
#[tauri::command]
pub async fn fs_read_file(
    state: State<'_, WorkspaceManager>,
    path: String,
    max_bytes: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    read_file_bytes(state, path, max_bytes)
        .await
        .map(tauri::ipc::Response::new)
}

/// Shared bounded file reader for native IPC and the remote host adapter.
/// Transport encoding belongs to the caller; authorization and stable-handle
/// checks must be identical for both paths.
pub async fn read_file_bytes(
    state: State<'_, WorkspaceManager>,
    path: String,
    max_bytes: Option<u64>,
) -> Result<Vec<u8>, String> {
    let file = check_scope(&state, Path::new(&path))?;
    let source = std::fs::File::open(&file).map_err(|e| e.to_string())?;
    let opened_identity =
        same_file::Handle::from_file(source.try_clone().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    // Re-authorize after open and compare the live path with the stable handle.
    // If an agent replaces a scoped path with a symlink (or swaps it back) in
    // the check-to-open window, either scope validation or identity comparison
    // fails. The bytes always come from the already-validated handle.
    let current = check_scope(&state, Path::new(&path))?;
    let current_identity = same_file::Handle::from_path(&current).map_err(|e| e.to_string())?;
    if opened_identity != current_identity {
        return Err("file changed while opening; retry the read".into());
    }
    let bytes = read_file_capped(source, max_bytes)?;
    Ok(bytes)
}

#[tauri::command]
pub async fn fs_write_file(
    state: State<'_, WorkspaceManager>,
    path: String,
    content: String,
) -> Result<(), String> {
    let file = check_scope(&state, Path::new(&path))?;
    std::fs::write(&file, content).map_err(|e| e.to_string())
}

/// Files that change what an agent, git or an editor task runner executes
/// next. An ACP agent may not write these through `fs/write_text_file`; the
/// check runs on the symlink-resolved path, so a link into one does not help.
/// Mirrors `isProtected` in `src/acp/fsGuard.ts`. Names compare
/// case-insensitively because macOS and Windows volumes usually are.
fn is_agent_protected(path: &Path) -> bool {
    let segs: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => Some(s.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect();
    let Some(name) = segs.last().map(String::as_str) else {
        return false;
    };
    if matches!(
        name,
        ".mcp.json" | ".gitmodules" | "opencode.json" | "opencode.jsonc" | ".git"
    ) {
        return true;
    }
    if segs.len() >= 2 && segs[segs.len() - 2] == ".vscode" && name == "tasks.json" {
        return true;
    }
    if let Some(git) = segs.iter().position(|s| s == ".git") {
        let rest = &segs[git + 1..];
        if rest.first().map(String::as_str) == Some("hooks") && rest.len() > 1 {
            return true;
        }
        if rest.len() == 1 && matches!(rest[0].as_str(), "config" | "hooks") {
            return true;
        }
    }
    let last = segs.len() - 1;
    if segs[..last]
        .iter()
        .any(|s| s == ".husky" || s == ".opencode")
    {
        return true;
    }
    if let Some(dir) = segs[..last]
        .iter()
        .position(|s| matches!(s.as_str(), ".claude" | ".codex" | ".kiro" | ".cursor"))
    {
        if matches!(
            name,
            "settings.json"
                | "settings.local.json"
                | "config.toml"
                | "config.json"
                | "mcp.json"
                | "hooks.json"
        ) {
            return true;
        }
        if segs[dir] == ".kiro" && segs.get(dir + 1).map(String::as_str) == Some("settings") {
            return true;
        }
    }
    false
}

/// Write for an ACP agent. `requested` is what the agent named; it is resolved
/// here (symlinks followed), must land inside one of `roots`, and must not be a
/// protected file. The file is opened without following a leaf symlink, then
/// the path is resolved again and compared with the open handle, so a swap in
/// the check-to-open window fails instead of writing elsewhere.
fn write_confined(requested: &Path, roots: &[PathBuf], content: &str) -> Result<(), String> {
    use std::io::Write;
    let canonical = canonicalize_lenient(requested)?;
    let roots: Vec<PathBuf> = roots.iter().filter_map(|r| r.canonicalize().ok()).collect();
    if !roots.iter().any(|r| canonical.starts_with(r)) {
        return Err(format!(
            "path resolves outside the session's working directories: {}",
            canonical.display()
        ));
    }
    if is_agent_protected(&canonical) {
        return Err("that file configures hooks, settings or MCP servers and cannot be written without permission".into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&canonical).map_err(|e| e.to_string())?;
    let opened = same_file::Handle::from_file(file.try_clone().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let again = canonicalize_lenient(requested)?;
    let live = same_file::Handle::from_path(&again).map_err(|e| e.to_string())?;
    if again != canonical || opened != live {
        return Err("file changed while opening; retry the write".into());
    }
    file.set_len(0).map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fs_write_file_confined(
    state: State<'_, WorkspaceManager>,
    path: String,
    content: String,
    roots: Vec<String>,
) -> Result<(), String> {
    check_scope(&state, Path::new(&path))?;
    let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    write_confined(Path::new(&path), &roots, &content)
}

#[derive(Serialize, Clone)]
pub struct GitEntry {
    pub status: String,
    pub path: String,
}

#[derive(Serialize, Clone, Default)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub entries: Vec<GitEntry>,
}

/// Git status for a workspace root (ignored + untracked + modified), absolute
/// paths. Uses the git CLI — no libgit2 dependency, works with any git setup.
/// A `git` invocation that never takes optional locks.
///
/// `git status` refreshes the index as a side effect, which takes index.lock.
/// This is polled per repo every few seconds, so without this it intermittently
/// breaks any *other* git write happening at that moment — the user's own
/// commit in a terminal, or an agent's — with "Unable to create index.lock".
/// Read-only callers have no business taking that lock.
fn git_ro(dir: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.arg("-C").arg(dir);
    cmd.no_console_window();
    cmd
}

#[tauri::command]
pub async fn git_status(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<GitStatus, String> {
    let dir = check_scope(&state, Path::new(&path))?;
    // Three subprocesses. Without this they park a tokio worker each for the
    // whole life of the child -- ahead of PTY writes and MCP stdio pumps -- and
    // this is the most-called git path in the app: FileTree and StatusBar both
    // run it on every `git:change`. `blocking::io` is what git.rs already uses
    // ~15 times for exactly this; fsx.rs had none.
    crate::blocking::io(move || {
        let top = match crate::process_capture::output(
            git_ro(&dir).args(["rev-parse", "--show-toplevel"]),
            crate::process_capture::DEFAULT_STREAM_MAX,
        ) {
            Ok(out) if out.status.success() => {
                PathBuf::from(String::from_utf8_lossy(&out.stdout).trim().to_string())
            }
            _ => return Ok(GitStatus::default()),
        };
        let mut branch_command = git_ro(&dir);
        branch_command.args(["rev-parse", "--abbrev-ref", "HEAD"]);
        let branch = crate::process_capture::output(
            &mut branch_command,
            crate::process_capture::DEFAULT_STREAM_MAX,
        )
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let out = crate::process_capture::output(
            git_ro(&dir).args(["status", "--porcelain", "-z", "--ignored"]),
            crate::process_capture::DEFAULT_STREAM_MAX,
        )?;
        crate::process_capture::reject_truncated(&out, "workspace git status")?;
        let raw = String::from_utf8_lossy(&out.stdout);
        let mut entries = Vec::new();
        let mut parts = raw.split('\0').peekable();
        while let Some(part) = parts.next() {
            if part.len() < 4 {
                continue;
            }
            let status = part[..2].to_string();
            let rel = &part[3..];
            // rename/copy entries carry a second NUL-separated origin path
            if status.starts_with('R') || status.starts_with('C') {
                parts.next();
            }
            entries.push(GitEntry {
                status,
                path: top.join(rel).to_string_lossy().to_string(),
            });
        }
        Ok(GitStatus {
            is_repo: true,
            branch,
            entries,
        })
    })
}

/// Content of a file at git HEAD — the baseline for proper diffs of modified
/// files. None when the file is untracked or the dir isn't a repo.
#[tauri::command]
pub async fn git_head_content(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<Option<String>, String> {
    let file = check_scope(&state, Path::new(&path))?;
    let parent = file.parent().ok_or("no parent dir")?;
    let top = match crate::process_capture::output(
        git_ro(parent).args(["rev-parse", "--show-toplevel"]),
        crate::process_capture::DEFAULT_STREAM_MAX,
    ) {
        Ok(out) if out.status.success() => {
            PathBuf::from(String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        _ => return Ok(None),
    };
    let rel = match file.strip_prefix(&top) {
        Ok(r) => r.to_string_lossy().to_string(),
        Err(_) => return Ok(None),
    };
    let out = crate::process_capture::output(
        git_ro(&top).arg("show").arg(format!("HEAD:{rel}")),
        crate::process_capture::DEFAULT_STREAM_MAX,
    )?;
    crate::process_capture::reject_truncated(&out, "git HEAD content")?;
    if out.status.success() {
        Ok(Some(String::from_utf8_lossy(&out.stdout).to_string()))
    } else {
        Ok(None) // untracked / new file
    }
}

fn store_path() -> Result<std::path::PathBuf, String> {
    // A selftest run gets a disposable workspace: it must not open the user's
    // projects to test itself, nor leave its scratch one behind. See selftest.rs.
    if let Some(dir) = crate::selftest::store_dir() {
        return Ok(dir.join("projects.json"));
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "no home dir".to_string())?;
    let dir = std::path::PathBuf::from(home).join(".canopy");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("projects.json"))
}

/// Persisted workspace state: projects, their labeled component dirs, and
/// which projects are open. Schema is owned by the frontend.
#[tauri::command]
pub async fn store_load() -> Result<String, String> {
    let path = store_path()?;
    store_load_from(&path)
}

#[tauri::command]
pub async fn store_save(data: String) -> Result<(), String> {
    let path = store_path()?;
    store_save_to(&path, &data)
}

fn workspace_body_valid(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| value.get("projects")?.as_array().cloned())
        .is_some()
}

fn store_backup_path(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

/// A missing primary with a valid backup is the expected crash window between
/// atomic renames. A corrupt primary also falls back without telling the
/// renderer it has a genuinely empty workspace.
fn store_load_from(path: &Path) -> Result<String, String> {
    let backup = store_backup_path(path);
    let read_valid = |candidate: &Path| -> Result<Option<String>, String> {
        match std::fs::read_to_string(candidate) {
            Ok(body) if workspace_body_valid(&body) => Ok(Some(body)),
            Ok(_) => Err(format!(
                "{} is not a valid Canopy workspace",
                candidate.display()
            )),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("read {}: {error}", candidate.display())),
        }
    };

    match read_valid(path) {
        Ok(Some(body)) => Ok(body),
        Ok(None) if !backup.exists() => Ok("null".into()),
        primary => match read_valid(&backup) {
            Ok(Some(body)) => {
                log::error!(
                    "workspace store recovered from {} after primary failure: {:?}",
                    backup.display(),
                    primary
                );
                Ok(body)
            }
            backup_error => Err(format!(
                "workspace primary unavailable ({primary:?}); backup unavailable ({backup_error:?})"
            )),
        },
    }
}

/// Write and sync beside the target, retain the previous valid generation as a
/// backup, then publish by rename. A corrupt old primary is quarantined instead
/// of replacing the last-known-good backup.
fn store_save_to(path: &Path, data: &str) -> Result<(), String> {
    use std::io::Write;

    if !workspace_body_valid(data) {
        return Err("refusing to persist an invalid Canopy workspace".into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("projects.json");
    let tmp = parent.join(format!(".{name}.tmp-{}-{stamp}", std::process::id()));
    let write_result = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|error| error.to_string())?;
        file.write_all(data.as_bytes())
            .map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }

    let backup = store_backup_path(path);
    let mut rotated_valid_primary = false;
    if path.exists() {
        let current_valid = std::fs::read_to_string(path)
            .map(|body| workspace_body_valid(&body))
            .unwrap_or(false);
        if current_valid {
            // Safe to remove the prior backup: the primary remains valid until
            // the following rename succeeds.
            let _ = std::fs::remove_file(&backup);
            std::fs::rename(path, &backup)
                .map_err(|error| format!("back up workspace: {error}"))?;
            rotated_valid_primary = true;
        } else {
            let corrupt = parent.join(format!("{name}.corrupt-{}-{stamp}", std::process::id()));
            std::fs::rename(path, &corrupt)
                .map_err(|error| format!("quarantine corrupt workspace: {error}"))?;
        }
    }

    if let Err(error) = std::fs::rename(&tmp, path) {
        if rotated_valid_primary && !path.exists() {
            let _ = std::fs::rename(&backup, path);
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("publish workspace: {error}"));
    }
    #[cfg(unix)]
    if let Ok(directory) = std::fs::File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

// Workspace/project export + import. These deliberately sit outside the
// workspace scope check: the path comes from a native save/open dialog the user
// just drove, which is the consent. They're kept narrow (JSON text only, no
// directory traversal helpers) rather than exposing general unscoped file IO.

#[tauri::command]
pub async fn workspace_export(path: String, data: String) -> Result<(), String> {
    let path = PathBuf::from(&path);
    if path.extension().and_then(|e| e.to_str()) != Some("json") {
        return Err("workspace files must be .json".into());
    }
    std::fs::write(&path, data).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workspace_import(path: String) -> Result<String, String> {
    let path = PathBuf::from(&path);
    if path.extension().and_then(|e| e.to_str()) != Some("json") {
        return Err("workspace files must be .json".into());
    }
    // Bounded: a workspace file is a small config, not a payload.
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 4_000_000 {
        return Err("not a workspace file (too large)".into());
    }
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

// ---------- search (quick open + find in files) ----------

/// Directories never worth walking. Keeping this in Rust means the walk stops
/// at the boundary instead of the frontend filtering a huge result set.
const SKIP_DIRS: &[&str] = &[
    ".git",
    // Dot-directories that are caches or vendored trees. Named explicitly
    // rather than caught by a leading-dot rule, which also swallowed .github,
    // .vscode and every agent config directory.
    ".svn",
    ".hg",
    ".direnv",
    ".gradle",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".terraform",
    ".yarn",
    ".pnpm-store",
    ".parcel-cache",
    ".sass-cache",
    ".nuxt",
    ".output",
    ".svelte-kit",
    ".astro",
    ".vercel",
    ".serverless",
    ".tox",
    // More generated trees that the old blanket dot-skip excluded for free.
    ".dart_tool",
    ".gradle-cache",
    ".stack-work",
    ".history",
    ".rustup",
    ".nx",
    ".angular",
    ".docusaurus",
    ".expo",
    ".metro",
    ".dvc",
    ".ipynb_checkpoints",
    ".ccls-cache",
    ".clangd",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    ".turbo",
    ".cache",
    "vendor",
    "Pods",
    ".idea",
];

/// Canopy's own directory inside a project — screenshots a micro-task was
/// briefed with, the briefs themselves. Projects gitignore it, and they are
/// right to: it is generated. But it is generated *by the user's own actions in
/// this app*, so it is the one ignored tree that has to stay findable, and it
/// is walked separately below for exactly that reason.
const CANOPY_DIR: &str = ".canopy";

/// Deepest directory worth descending into. Not a correctness bound — the
/// ignore rules do that work — but a floor under pathological trees.
const MAX_DEPTH: usize = 12;

/// Files under `dir`, honouring .gitignore.
///
/// Ignored means ignored: a build output, a vendored dependency, a downloaded
/// model, another checkout parked under .claude/worktrees. Quick-open and
/// find-in-files used to walk all of it, filtered only by a hardcoded list of
/// directory names, which caught node_modules and target and nothing a project
/// ignored for its own reasons. The list stays as the fallback for a tree with
/// no ignore file at all.
///
/// The cost, stated plainly: a gitignored file is now unfindable here even when
/// it is the one you want — `.env` being the case that comes up. That is the
/// same trade every editor's quick-open makes, and the escape hatch is the same
/// one: open it by path.
fn walk(dir: &Path, out: &mut Vec<PathBuf>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let mut builder = ignore::WalkBuilder::new(dir);
    builder
        // Dotfiles are files. Skipping every name starting with '.' meant
        // .env, .gitignore, .prettierrc and every CI config were invisible to
        // quick-open AND to find-in-files — searchable content the editor
        // could open perfectly well once you got to it another way.
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        // A component can be a subdirectory of the repo that ignores it, so the
        // ignore files above the walk root count too.
        .parents(true)
        // ...and a directory with a .gitignore but no .git yet — a fresh
        // project, a template — means it just as much as a repo does.
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(MAX_DEPTH))
        .filter_entry(|e| {
            if !e.file_type().is_some_and(|t| t.is_dir()) {
                return true;
            }
            let name = e.file_name().to_string_lossy().to_string();
            // .canopy is dropped here and walked whole afterwards, so that it
            // arrives exactly once whether or not the project ignores it.
            name != CANOPY_DIR && !SKIP_DIRS.contains(&name.as_str())
        });
    for entry in builder.build().flatten() {
        if out.len() >= limit {
            return;
        }
        if entry.file_type().is_some_and(|t| t.is_file()) {
            out.push(entry.into_path());
        }
    }
    walk_plain(&dir.join(CANOPY_DIR), out, limit, 0);
}

/// Everything under `dir`, ignore files disregarded. Only Canopy's own
/// directory is walked this way.
fn walk_plain(dir: &Path, out: &mut Vec<PathBuf>, limit: usize, depth: usize) {
    if out.len() >= limit || depth > MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= limit {
            return;
        }
        let path = entry.path();
        if path.is_dir() {
            walk_plain(&path, out, limit, depth + 1);
        } else {
            out.push(path);
        }
    }
}

/// Walk several roots for quick-open and find-in-files. Each root has its own
/// `limit`, so one huge component cannot use the whole budget and leave the rest
/// unlisted, and a root that is outside the workspace scope or cannot be read is
/// skipped rather than failing the others. If every root fails, the first
/// error is returned so a single bad root still reports why.
fn walk_roots(
    state: &State<'_, WorkspaceManager>,
    roots: Vec<String>,
    limit: usize,
) -> Result<Vec<PathBuf>, String> {
    merge_roots(roots, limit, |root| {
        check_scope(state, Path::new(root)).map(|dir| {
            let mut part: Vec<PathBuf> = Vec::new();
            walk(&dir, &mut part, limit);
            part
        })
    })
}

/// The merging rule behind `walk_roots`, with the per-root work injected so it
/// can be tested without a workspace: each root contributes up to `limit`, a
/// root that fails is skipped, the same file reached through a parent and a
/// child component is listed once, and the whole answer is capped at twice the
/// per-root limit so many components cannot multiply the payload. If every root
/// fails the first error is returned.
fn merge_roots<F>(roots: Vec<String>, limit: usize, mut list: F) -> Result<Vec<PathBuf>, String>
where
    F: FnMut(&str) -> Result<Vec<PathBuf>, String>,
{
    let cap = limit.saturating_mul(2);
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<PathBuf> = Vec::new();
    let mut first_error: Option<String> = None;
    let mut any_ok = roots.is_empty();
    for root in roots {
        match list(&root) {
            Ok(part) => {
                any_ok = true;
                for path in part {
                    if out.len() >= cap {
                        break;
                    }
                    if seen.insert(path.clone()) {
                        out.push(path);
                    }
                }
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    match (any_ok, first_error) {
        (false, Some(error)) => Err(error),
        _ => Ok(out),
    }
}

/// Flat file list under the given roots — the corpus for quick-open (Cmd+P).
/// Bounded so a huge tree can't balloon the heap or the IPC payload.
#[tauri::command]
pub async fn fs_list_files(
    state: State<'_, WorkspaceManager>,
    roots: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let limit = limit.unwrap_or(20_000);
    let out = walk_roots(&state, roots, limit)?;
    Ok(out
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct FileSnapshot {
    pub path: String,
    pub size: u64,
    pub modified_ms: Option<u64>,
}

fn snapshot_files(paths: Vec<PathBuf>) -> Vec<FileSnapshot> {
    paths
        .into_iter()
        .filter_map(|path| {
            let meta = std::fs::metadata(&path).ok()?;
            Some(FileSnapshot {
                path: path.to_string_lossy().to_string(),
                size: meta.len(),
                modified_ms: meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_millis() as u64),
            })
        })
        .collect()
}

/// One bounded native walk with the metadata needed for a repository
/// fingerprint. Project setup used to issue one renderer -> Rust round trip
/// per directory and then another per file; a normal multi-repository project
/// could still be in that preflight when the webview watchdog reloaded it.
#[tauri::command]
pub async fn fs_snapshot_files(
    state: State<'_, WorkspaceManager>,
    roots: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<FileSnapshot>, String> {
    let limit = limit.unwrap_or(20_000).min(20_000);
    let mut paths = Vec::new();
    for root in roots {
        let dir = check_scope(&state, Path::new(&root))?;
        walk(&dir, &mut paths, limit);
        if paths.len() >= limit {
            break;
        }
    }
    Ok(snapshot_files(paths))
}

#[derive(Serialize, Clone)]
pub struct SearchHit {
    pub path: String,
    pub line: u32,
    pub text: String,
}

/// Literal, case-insensitive content search across the roots (Cmd+Shift+F).
/// Binary files are skipped; results are capped.
#[tauri::command]
pub async fn fs_search(
    state: State<'_, WorkspaceManager>,
    roots: Vec<String>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    if query.trim().is_empty() {
        return Ok(vec![]);
    }
    let limit = limit.unwrap_or(300);
    let needle = query.to_lowercase();
    let files = walk_roots(&state, roots, 20_000)?;

    let mut hits = Vec::new();
    for file in files {
        if hits.len() >= limit {
            break;
        }
        // Skip anything too big to be worth scanning inline.
        if std::fs::metadata(&file)
            .map(|m| m.len() > 2_000_000)
            .unwrap_or(true)
        {
            continue;
        }
        let Ok(content) = std::fs::read(&file) else {
            continue;
        };
        if content.contains(&0) {
            continue; // binary
        }
        let Ok(text) = String::from_utf8(content) else {
            continue;
        };
        for (i, line) in text.lines().enumerate() {
            if hits.len() >= limit {
                break;
            }
            if line.to_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    path: file.to_string_lossy().to_string(),
                    line: i as u32 + 1,
                    text: line.chars().take(200).collect(),
                });
            }
        }
    }
    Ok(hits)
}

#[tauri::command]
pub async fn fs_stat(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<serde_json::Value, String> {
    let file = check_scope(&state, Path::new(&path))?;
    let meta = std::fs::metadata(&file).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "is_dir": meta.is_dir(),
        "size": meta.len(),
        "modified_ms": meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64),
    }))
}

const STAT_BATCH_MAX_PATHS: usize = 256;
const STAT_BATCH_MAX_PATH_BYTES: usize = 256 * 1024;

/// Resolve and stat a set of journal/diff paths in one IPC operation. Scope is
/// checked for every input before any metadata is returned; files that vanish
/// between scope resolution and metadata lookup are omitted so one editor
/// save cannot invalidate the rest of the batch.
#[tauri::command]
pub async fn fs_stat_many(
    state: State<'_, WorkspaceManager>,
    paths: Vec<String>,
) -> Result<Vec<FsStatEntry>, String> {
    if paths.len() > STAT_BATCH_MAX_PATHS {
        return Err(format!(
            "metadata batch exceeds its {STAT_BATCH_MAX_PATHS}-path limit"
        ));
    }
    let path_bytes = paths
        .iter()
        .try_fold(0usize, |total, path| total.checked_add(path.len()))
        .ok_or_else(|| "metadata batch path bytes overflowed".to_string())?;
    if path_bytes > STAT_BATCH_MAX_PATH_BYTES {
        return Err(format!(
            "metadata batch exceeds its {STAT_BATCH_MAX_PATH_BYTES}-byte path limit"
        ));
    }

    let mut seen = HashSet::new();
    let mut scoped = Vec::with_capacity(paths.len());
    for path in paths {
        if !seen.insert(path.clone()) {
            continue;
        }
        let file = check_scope(&state, Path::new(&path))?;
        scoped.push((path, file));
    }

    Ok(crate::blocking::io(move || {
        scoped
            .into_iter()
            .filter_map(|(path, file)| {
                let meta = std::fs::metadata(file).ok()?;
                Some(FsStatEntry {
                    path,
                    is_dir: meta.is_dir(),
                    size: meta.len(),
                    modified_ms: meta
                        .modified()
                        .ok()
                        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|duration| duration.as_millis() as u64),
                })
            })
            .collect()
    }))
}

// ---------- file management (context menu) ----------

/// Create an empty file. Fails if it already exists rather than truncating —
/// "New File" must never silently destroy an existing one.
#[tauri::command]
pub async fn fs_create_file(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<String, String> {
    let target = check_scope(&state, Path::new(&path))?;
    if target.exists() {
        return Err(format!("{} already exists", target.display()));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&target, "").map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn fs_create_dir(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<String, String> {
    let target = check_scope(&state, Path::new(&path))?;
    if target.exists() {
        return Err(format!("{} already exists", target.display()));
    }
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

/// Rename/move within the workspace. Both ends are scope-checked, so a rename
/// can't be used to write outside the opened project.
#[tauri::command]
pub async fn fs_rename(
    state: State<'_, WorkspaceManager>,
    from: String,
    to: String,
) -> Result<String, String> {
    let src = check_scope(&state, Path::new(&from))?;
    let dst = check_scope(&state, Path::new(&to))?;
    if dst.exists() {
        return Err(format!("{} already exists", dst.display()));
    }
    std::fs::rename(&src, &dst).map_err(|e| e.to_string())?;
    Ok(dst.to_string_lossy().to_string())
}

/// Move to the OS trash rather than unlinking. A file tree delete button is one
/// misclick away from losing work that may not be committed; the trash makes it
/// recoverable, which `std::fs::remove_*` never is.
#[tauri::command]
pub async fn fs_trash(state: State<'_, WorkspaceManager>, path: String) -> Result<(), String> {
    let target = check_scope(&state, Path::new(&path))?;
    trash::delete(&target).map_err(|e| e.to_string())
}

/// Show the file in the OS file manager.
#[tauri::command]
pub async fn fs_reveal(state: State<'_, WorkspaceManager>, path: String) -> Result<(), String> {
    let target = check_scope(&state, Path::new(&path))?;
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg("-R").arg(&target);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("explorer");
        c.arg(format!("/select,{}", target.display()));
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(target.parent().unwrap_or(&target));
        c
    };
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Paths a terminal link may stand for, checked in one round trip. A path
/// printed in a terminal can contain spaces, or run onto the next row, so the
/// link finder tries several readings and the file system decides which one
/// is real. Only existence and kind come back (nothing is read), for absolute
/// paths anywhere: the files are named by the program in the terminal, and
/// opening one still goes through the project scope or the link grant.
const LINK_PROBE_MAX_PATHS: usize = 256;
const LINK_PROBE_MAX_PATH_BYTES: usize = 4096;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct LinkProbe {
    pub path: String,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
}

fn resolve_probe_path(path: &str, home: Option<&Path>) -> Option<(PathBuf, Option<String>)> {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        let home = home?;
        let expanded = home.join(rest);
        if !expanded.is_absolute() {
            return None;
        }
        let resolved = expanded.to_string_lossy().to_string();
        return Some((expanded, Some(resolved)));
    }
    let candidate = Path::new(path);
    if !candidate.is_absolute() {
        return None;
    }
    Some((candidate.to_path_buf(), None))
}

pub(crate) fn probe_link_paths(paths: Vec<String>) -> Vec<LinkProbe> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|h| h.is_absolute());
    let mut seen = HashSet::new();
    paths
        .into_iter()
        .take(LINK_PROBE_MAX_PATHS)
        .filter(|path| path.len() <= LINK_PROBE_MAX_PATH_BYTES)
        .filter(|path| seen.insert(path.clone()))
        .filter_map(|path| {
            let (target, resolved) = resolve_probe_path(&path, home.as_deref())?;
            let meta = std::fs::metadata(&target).ok()?;
            Some(LinkProbe {
                is_dir: meta.is_dir(),
                path,
                resolved,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn fs_link_probe(paths: Vec<String>) -> Result<Vec<LinkProbe>, String> {
    if paths.len() > LINK_PROBE_MAX_PATHS {
        return Err(format!(
            "link probe exceeds its {LINK_PROBE_MAX_PATHS}-path limit"
        ));
    }
    Ok(crate::blocking::io(move || probe_link_paths(paths)))
}

/// Open a folder named by a terminal link in Finder (Explorer, the file
/// manager). Only an existing folder, by absolute path: a file goes to the
/// editor instead.
#[tauri::command]
pub async fn fs_open_link_folder(path: String) -> Result<(), String> {
    let requested = Path::new(&path);
    if !requested.is_absolute() {
        return Err("Only an absolute path can be opened from a link.".into());
    }
    let folder = requested.canonicalize().map_err(|e| e.to_string())?;
    if !folder.is_dir() {
        return Err("That is not a folder.".into());
    }
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        // A folder with an extension may be a bundle (`Canopy.app`), which
        // `open` would launch: show it in its folder instead.
        if folder.extension().is_some() {
            c.arg("-R");
        }
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&folder);
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Duplicate a file or directory next to itself.
#[tauri::command]
pub async fn fs_duplicate(
    state: State<'_, WorkspaceManager>,
    path: String,
) -> Result<String, String> {
    let src = check_scope(&state, Path::new(&path))?;
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let ext = src
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let parent = src.parent().ok_or("no parent dir")?;
    // copy, copy 2, copy 3 … so repeated duplication doesn't collide
    let mut candidate = parent.join(format!("{stem} copy{ext}"));
    let mut n = 2;
    while candidate.exists() {
        candidate = parent.join(format!("{stem} copy {n}{ext}"));
        n += 1;
    }
    if src.is_dir() {
        copy_dir(&src, &candidate)?;
    } else {
        std::fs::copy(&src, &candidate).map_err(|e| e.to_string())?;
    }
    Ok(candidate.to_string_lossy().to_string())
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let to = dst.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_link_probe_names_files_and_folders_that_exist_and_nothing_else() {
        let base = std::env::temp_dir().join(format!("canopy-link-probe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let folder = base.join("Store 2026-12");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("notes (v2).md"), "").unwrap();
        let dir = folder.to_string_lossy().to_string();
        let file = folder.join("notes (v2).md").to_string_lossy().to_string();
        let found = super::probe_link_paths(vec![
            format!("{dir}/missing.md"),
            file.clone(),
            dir.clone(),
            "relative/path".into(),
            file.clone(),
        ]);
        assert_eq!(
            found,
            vec![
                super::LinkProbe {
                    path: file,
                    is_dir: false,
                    resolved: None,
                },
                super::LinkProbe {
                    path: dir,
                    is_dir: true,
                    resolved: None,
                },
            ]
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_probe_path_expands_tilde_paths_against_home() {
        let home = std::env::temp_dir().join("canopy-tilde-home");
        let (target, resolved) =
            super::resolve_probe_path("~/.gemini/antigravity-cli/brain/a.md", Some(&home))
                .expect("tilde path should resolve");
        let expected = home.join(".gemini/antigravity-cli/brain/a.md");
        assert_eq!(target, expected);
        assert_eq!(resolved, Some(expected.to_string_lossy().to_string()));
        assert_eq!(
            super::resolve_probe_path("~/.gemini/a.md", None),
            None,
            "tilde path without home should not resolve"
        );
        assert_eq!(
            super::resolve_probe_path("relative/path.md", Some(&home)),
            None
        );
    }

    /// Fake home containing `.canopy/sessions`.
    fn preview_home(tag: &str) -> std::path::PathBuf {
        let base =
            std::env::temp_dir().join(format!("canopy-preview-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join(".canopy/sessions/abc/scratchpad")).unwrap();
        base.canonicalize().unwrap()
    }

    #[test]
    fn a_preview_reads_agent_scratch_files_and_stops_at_the_limit() {
        let home = preview_home("read");
        let file = home.join(".canopy/sessions/abc/scratchpad/shot.png");
        std::fs::write(&file, vec![7u8; 1000]).unwrap();
        let path = file.to_string_lossy().to_string();
        assert_eq!(
            super::read_preview_file(&path, Some(&home), None)
                .unwrap()
                .len(),
            1000
        );
        assert_eq!(
            super::read_preview_file(&path, Some(&home), Some(10))
                .unwrap()
                .len(),
            10
        );
        // A caller cannot ask for more than the cap.
        let big = home.join(".canopy/sessions/abc/scratchpad/big.bin");
        std::fs::write(&big, vec![1u8; super::PREVIEW_MAX_BYTES as usize + 5000]).unwrap();
        let got =
            super::read_preview_file(&big.to_string_lossy(), Some(&home), Some(u64::MAX)).unwrap();
        assert_eq!(got.len() as u64, super::PREVIEW_MAX_BYTES);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// An ordinary file outside the scratch roots (this crate's manifest) is refused.
    #[test]
    fn a_preview_does_not_read_files_outside_the_scratch_folders() {
        let home = preview_home("outside");
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        assert!(std::path::Path::new(manifest).is_file());
        let err = super::read_preview_file(manifest, Some(&home), None).unwrap_err();
        assert!(err.contains("outside the folders"), "{err}");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_preview_never_reads_credentials_even_in_the_scratch_folders() {
        let home = preview_home("creds");
        let dir = home.join(".canopy/sessions/abc/scratchpad");
        std::fs::write(dir.join("id_rsa"), "key").unwrap();
        std::fs::write(dir.join("server.pem"), "pem").unwrap();
        std::fs::write(dir.join("notes.txt"), "fine").unwrap();
        let refused = |p: &std::path::Path| {
            super::read_preview_file(&p.to_string_lossy(), Some(&home), None).is_err()
        };
        assert!(refused(&dir.join("id_rsa")));
        assert!(refused(&dir.join("server.pem")));
        assert!(!refused(&dir.join("notes.txt")));
        // A symlink is judged by its target.
        #[cfg(unix)]
        {
            std::fs::create_dir_all(home.join(".ssh")).unwrap();
            std::fs::write(home.join(".ssh/config"), "secret").unwrap();
            std::os::unix::fs::symlink(home.join(".ssh/config"), dir.join("innocent.txt")).unwrap();
            assert!(refused(&dir.join("innocent.txt")));
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_preview_wants_an_absolute_path_to_a_real_file() {
        let home = preview_home("shape");
        let dir = home.join(".canopy/sessions/abc/scratchpad");
        assert!(super::read_preview_file("relative/shot.png", Some(&home), None).is_err());
        assert!(super::read_preview_file(&dir.to_string_lossy(), Some(&home), None).is_err());
        assert!(super::read_preview_file(
            &dir.join("missing.png").to_string_lossy(),
            Some(&home),
            None
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn credential_locations_are_never_granted_from_a_link() {
        let home = std::path::Path::new("/Users/me");
        for p in [
            "/Users/me/.ssh/config",
            "/Users/me/.SSH/config",
            "/Users/me/.aws/credentials",
            "/Users/me/Library/Keychains/login.keychain-db",
            "/Users/me/LIBRARY/Application Support/Google/Chrome/Default/Login Data",
            "/Users/me/.config/gcloud/x",
            "/Users/me/.config/other/x.toml",
            "/Users/me/.claude/projects/x.jsonl",
            "/Users/me/.zsh_history",
            "/tmp/id_rsa",
            "/tmp/id_ecdsa.pub",
            "/tmp/.netrc",
            "/tmp/server.pem",
            "/tmp/secrets.json",
        ] {
            assert!(
                super::link_grant_refusal(std::path::Path::new(p), Some(home)).is_some(),
                "{p}"
            );
        }
        for p in [
            "/Users/me/Documents/notes.md",
            "/Users/me/Downloads/report.pdf",
            "/Users/me/.canopy/sessions/a.json",
            "/Users/me/.sshfoo/readme.md",
            "/private/tmp/claude/tasks/a.output",
        ] {
            assert!(
                super::link_grant_refusal(std::path::Path::new(p), Some(home)).is_none(),
                "{p}"
            );
        }
    }

    #[test]
    fn a_link_grant_can_be_taken_back_without_touching_cli_grants() {
        let manager = super::WorkspaceManager::default();
        let a = std::path::PathBuf::from("/tmp/a.txt");
        let b = std::path::PathBuf::from("/tmp/b.txt");
        manager.files.lock().unwrap().push(a.clone());
        manager.grant_link_file(b.clone());
        assert!(manager.allows(&a) && manager.allows(&b));
        manager.link_files.lock().unwrap().clear();
        assert!(manager.allows(&a), "a file named to the OS stays granted");
        assert!(!manager.allows(&b));
    }

    fn p(s: &str) -> std::path::PathBuf {
        std::path::PathBuf::from(s)
    }

    #[test]
    fn a_failing_root_is_skipped_but_every_failing_root_is_an_error() {
        let got = super::merge_roots(vec!["/a".into(), "/bad".into(), "/b".into()], 10, |r| {
            if r == "/bad" {
                Err("outside scope".into())
            } else {
                Ok(vec![p(&format!("{r}/f"))])
            }
        });
        assert_eq!(got.unwrap(), vec![p("/a/f"), p("/b/f")]);
        let none = super::merge_roots(vec!["/x".into(), "/y".into()], 10, |_| Err("nope".into()));
        assert_eq!(none.unwrap_err(), "nope");
        assert!(super::merge_roots(vec![], 10, |_| Err("unused".into()))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn overlapping_roots_list_a_file_once_and_the_total_is_capped() {
        let got = super::merge_roots(vec!["/p".into(), "/p/c".into()], 10, |_| {
            Ok(vec![p("/p/c/same")])
        });
        assert_eq!(got.unwrap(), vec![p("/p/c/same")]);
        let many = super::merge_roots(vec!["/a".into(), "/b".into(), "/c".into()], 2, |r| {
            Ok((0..5).map(|i| p(&format!("{r}/{i}"))).collect())
        });
        assert_eq!(many.unwrap().len(), 4, "capped at twice the per-root limit");
    }

    use super::*;

    #[test]
    fn protected_paths_cover_agent_hook_and_task_files() {
        for p in [
            "/w/.git/hooks/pre-commit",
            "/w/.git/config",
            "/w/.git",
            "/w/.Claude/Settings.json",
            "/w/.codex/config.toml",
            "/w/.kiro/settings/mcp.json",
            "/w/.opencode/plugin/x.js",
            "/w/opencode.json",
            "/w/sub/OpenCode.jsonc",
            "/w/.gitmodules",
            "/w/.husky/pre-commit",
            "/w/.vscode/tasks.json",
            "/w/.mcp.json",
        ] {
            assert!(is_agent_protected(Path::new(p)), "{p}");
        }
        for p in [
            "/w/src/a.ts",
            "/w/.vscode/launch.json",
            "/w/notes/settings.json",
        ] {
            assert!(!is_agent_protected(Path::new(p)), "{p}");
        }
    }

    /// The same table `src/acp/fsGuard.test.ts` asserts against `isProtected`,
    /// so the Rust and TypeScript copies of the list cannot drift.
    #[test]
    fn protected_paths_match_the_shared_table() {
        let table: serde_json::Value =
            serde_json::from_str(include_str!("../../src/acp/protectedPaths.json")).unwrap();
        for p in table["protected"].as_array().unwrap() {
            let p = p.as_str().unwrap();
            assert!(is_agent_protected(Path::new(p)), "{p}");
        }
        for p in table["allowed"].as_array().unwrap() {
            let p = p.as_str().unwrap();
            assert!(!is_agent_protected(Path::new(p)), "{p}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn confined_write_refuses_symlinks_into_protected_files_and_outside_roots() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join("canopy-confined-write-test");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        let outside = root.parent().unwrap().join("canopy-confined-outside.txt");
        std::fs::write(&outside, "keep").unwrap();
        std::os::unix::fs::symlink(root.join(".git/hooks"), root.join("notes")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("src/out")).unwrap();
        let roots = vec![root.clone()];

        let err = write_confined(&root.join("notes/pre-commit"), &roots, "x").unwrap_err();
        assert!(err.contains("cannot be written"), "{err}");
        assert!(!root.join(".git/hooks/pre-commit").exists());

        let err = write_confined(&root.join("src/out"), &roots, "x").unwrap_err();
        assert!(err.contains("outside"), "{err}");
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep");

        write_confined(&root.join("src/new.txt"), &roots, "hello").unwrap();
        write_confined(&root.join("src/new.txt"), &roots, "hi").unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("src/new.txt")).unwrap(),
            "hi"
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn a_granted_file_is_reachable_but_its_neighbours_are_not() {
        let dir = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join("canopy-fsx-grant-test");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("loose.txt");
        let neighbour = dir.join("secret.txt");
        std::fs::write(&file, "a").unwrap();
        std::fs::write(&neighbour, "b").unwrap();
        let manager = WorkspaceManager::default();
        assert!(!manager.allows(&file));
        manager.grant_file(&file);
        assert!(manager.allows(&file));
        assert!(!manager.allows(&neighbour));
        assert!(!manager.allows(&dir));
        assert!(!manager.allows(&dir.join("loose.txt").join("child")));
        // A folder is never granted this way: that is what workspace_add is for.
        manager.grant_file(&dir);
        assert!(!manager.allows(&neighbour));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn repo_rel_paths_refuse_traversal_and_disguises() {
        for ok in [
            "a",
            "src/a.ts",
            ".github/ci.yml",
            "dir with space/x",
            "ünï/文件.md",
        ] {
            assert!(valid_repo_rel(ok), "{ok}");
        }
        for bad in [
            "",
            "../a",
            "a/../b",
            "a\\b",
            "/abs",
            "C:/x",
            "c:x",
            "%2e%2e/a",
            "a%2Fb",
            "a%5cb",
            ".git/config",
            "a/.GIT/HEAD",
            "a\u{0}b",
            "a\u{202e}b",
            "a\u{1b}[31m",
            "a\u{85}b",
            "./a",
            "a//b",
            "a/",
        ] {
            assert!(!valid_repo_rel(bad), "{bad:?}");
        }
    }

    #[test]
    fn repo_containment_follows_symlinks_and_refuses_escapes() {
        let base = std::env::temp_dir().join(format!(
            "canopy-contain-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::remove_dir_all(&base).ok();
        let repo = base.join("repo");
        let outside = base.join("outside");
        write(&repo.join("src/a.ts"), "a");
        write(&outside.join("secret.txt"), "s");
        assert!(contained_in_repo(&repo, "src/a.ts").is_ok());
        // Missing files are refused outright rather than half-resolved.
        assert!(contained_in_repo(&repo, "src/missing.ts").is_err());
        assert!(contained_in_repo(&repo, "../outside/secret.txt").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, repo.join("docs")).unwrap();
            std::os::unix::fs::symlink(outside.join("secret.txt"), repo.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(repo.join("src/a.ts"), repo.join("inner.ts")).unwrap();
            let err = contained_in_repo(&repo, "docs/secret.txt").unwrap_err();
            assert!(err.contains("leaves"), "{err}");
            assert!(contained_in_repo(&repo, "link.txt").is_err());
            // A symlink that stays inside the repo is fine.
            assert!(contained_in_repo(&repo, "inner.ts").is_ok());
        }
        std::fs::remove_dir_all(&base).ok();
    }

    fn workspace(label: &str) -> String {
        format!(r#"{{"projects":[{{"id":"{label}"}}],"openIds":[],"activeId":null}}"#)
    }

    fn workspace_test_path(label: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!(
                "canopy-workspace-{label}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ))
            .join("projects.json")
    }

    #[test]
    fn workspace_store_keeps_a_last_known_good_generation() {
        let path = workspace_test_path("backup");
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
        store_save_to(&path, &workspace("one")).unwrap();
        store_save_to(&path, &workspace("two")).unwrap();
        assert!(store_load_from(&path).unwrap().contains("two"));
        assert!(std::fs::read_to_string(store_backup_path(&path))
            .unwrap()
            .contains("one"));
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn workspace_store_recovers_backup_instead_of_returning_empty() {
        let path = workspace_test_path("recover");
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
        store_save_to(&path, &workspace("one")).unwrap();
        store_save_to(&path, &workspace("two")).unwrap();
        std::fs::write(&path, "{truncated").unwrap();
        let recovered = store_load_from(&path).unwrap();
        assert!(recovered.contains("one"));
        assert!(!recovered.contains("two"));
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn workspace_store_rejects_invalid_new_state_without_touching_disk() {
        let path = workspace_test_path("refuse");
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
        store_save_to(&path, &workspace("safe")).unwrap();
        assert!(store_save_to(&path, "{}").is_err());
        assert!(store_load_from(&path).unwrap().contains("safe"));
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    /// The other half of replacing the polls: a burst has to arrive as one
    /// event. A commit writes five files inside `.git` in a few milliseconds,
    /// and one refresh per write would be worse than the 5s poll it replaced —
    /// several `git status` runs against a repo that is still mid-commit.
    #[test]
    fn a_burst_of_writes_is_one_event_once_it_settles() {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        let seen = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = seen.clone();
        app.handle().listen("git:change", move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });

        let root = "/w/repo";
        for _ in 0..5 {
            pulse_git(app.handle(), root);
        }
        // Long enough for every one of the five to have fired had they not
        // superseded each other.
        std::thread::sleep(std::time::Duration::from_millis(WATCH_SETTLE_MS * 5));
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 1);

        // And the next burst is still heard: the generation supersedes, it
        // doesn't latch.
        pulse_git(app.handle(), root);
        std::thread::sleep(std::time::Duration::from_millis(WATCH_SETTLE_MS * 5));
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn watcher_batch_deduplicates_and_has_item_and_byte_backstops() {
        let mut batch = PendingWatch::new();
        batch.push("/w/repo/src/main.rs".into(), "modify");
        batch.push("/w/repo/src/main.rs".into(), "modify");
        assert_eq!(batch.paths.len(), 1);
        assert_eq!(batch.kind.as_deref(), Some("modify"));

        batch.push("/w/repo/src/new.rs".into(), "create");
        assert_eq!(batch.kind.as_deref(), Some("other"));
        for i in 0..=MAX_PENDING_WATCH_PATHS {
            batch.push(format!("/w/repo/generated/{i}.js"), "modify");
        }
        assert!(batch.overflow);
        assert!(batch.paths.len() <= MAX_PENDING_WATCH_PATHS);
        assert!(batch.path_bytes <= MAX_PENDING_WATCH_BYTES);
    }

    /// What the panels stopped polling for. Everything a commit, a stage, a
    /// switch or a fetch writes has to be in the first list, or the git panel
    /// goes stale until someone touches a file; everything git writes *in
    /// passing* has to be in the second, or a single `git gc` re-runs status a
    /// thousand times.
    #[test]
    fn git_state_is_noticed_and_gits_own_churn_is_not() {
        for p in [
            "/w/repo/.git/HEAD",
            "/w/repo/.git/index",
            "/w/repo/.git/refs/heads/main",
            "/w/repo/.git/packed-refs",
            "/w/repo/.git/MERGE_HEAD",
            "/w/repo/.git/FETCH_HEAD",
            "/w/repo/.git/rebase-merge/done",
            // A linked worktree's own HEAD, in the main checkout's .git.
            "/w/repo/.git/worktrees/feature/HEAD",
            "/w/repo/.git/worktrees/feature/index",
            r"C:\w\repo\.git\HEAD",
            r"C:\w\repo\.git\worktrees\feature\index",
        ] {
            assert!(touches_git_state(p), "should have noticed {p}");
        }
        assert!(ignored_watch_path(r"C:\w\repo\node_modules\pkg\index.js"));
        assert!(ignored_watch_path(r"C:\w\repo\node_modules"));
        assert!(ignored_watch_path(r"C:\w\repo\.git\objects\ab\cd"));
        assert!(ignored_watch_path(r"C:\w\repo\.git"));
        assert!(ignored_watch_path("/w/repo/target/debug/deps/app.d"));
        assert!(ignored_watch_path("/w/repo/.next/cache/webpack/a"));
        assert!(ignored_watch_path("/w/repo/dist/index.js"));
        assert!(ignored_watch_path("/w/repo/.venv/lib/python3.12"));
        assert!(!ignored_watch_path(r"C:\w\repo\src\main.rs"));

        for p in [
            // The lock is written *before* the file it guards: reacting to it
            // means asking a repo that is still mid-write.
            "/w/repo/.git/index.lock",
            "/w/repo/.git/refs/heads/main.lock",
            "/w/repo/.git/objects/ab/cdef0123",
            "/w/repo/.git/objects/pack/pack-1.idx",
            "/w/repo/.git/logs/HEAD",
            "/w/repo/.git/worktrees/feature/index.lock",
            // Ordinary files are the *other* signal (fs:change), not this one.
            "/w/repo/src/main.rs",
            "/w/repo/.gitignore",
        ] {
            assert!(!touches_git_state(p), "should have ignored {p}");
        }
    }

    /// The corpus behind quick-open, find-in-files and SpotSearch's file and
    /// content sources. What it holds is what those three can find.
    #[test]
    fn the_corpus_is_what_git_tracks_plus_canopys_own_directory() {
        let root = std::env::temp_dir().join(format!("canopy-walk-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        write(
            &root.join(".gitignore"),
            "dist/\nsecret.txt\n.canopy/\nnode_modules/\n",
        );
        write(&root.join("src/main.rs"), "fn main() {}");
        write(&root.join(".env"), "KEY=1");
        write(&root.join("dist/app.js"), "built");
        write(&root.join("secret.txt"), "shhh");
        write(&root.join("node_modules/pkg/index.js"), "dep");
        write(&root.join(".git/config"), "[core]");
        // Canopy's own: a screenshot a micro-task was briefed with. Ignored by
        // the project, and findable anyway — the user made it from in here.
        write(&root.join(".canopy/spot/brief-1700.md"), "the brief");

        let mut out = Vec::new();
        walk(&root, &mut out, 1000);
        let names: Vec<String> = out
            .iter()
            .map(|p| {
                p.strip_prefix(&root)
                    .unwrap_or(p)
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        let has = |s: &str| names.iter().any(|n| n == s);

        assert!(has("src/main.rs"));
        // Dotfiles are files: a tracked .env, .gitignore, CI config stay
        // findable. Only *ignored* content goes.
        assert!(has(".env"));
        assert!(has(".gitignore"));
        assert!(has(".canopy/spot/brief-1700.md"));

        assert!(!has("dist/app.js"), "gitignored build output");
        assert!(!has("secret.txt"), "gitignored file");
        assert!(!has("node_modules/pkg/index.js"), "gitignored dependency");
        assert!(!has(".git/config"), "git's own directory");
        // And exactly once, whether or not .canopy is ignored.
        assert_eq!(
            names.iter().filter(|n| n.starts_with(".canopy/")).count(),
            1
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_tree_with_no_ignore_file_still_stops_at_the_generated_directories() {
        let root = std::env::temp_dir().join(format!("canopy-walk-plain-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        write(&root.join("index.js"), "app");
        write(&root.join("node_modules/pkg/index.js"), "dep");
        write(&root.join("target/debug/thing"), "built");

        let mut out = Vec::new();
        walk(&root, &mut out, 1000);
        let names: Vec<String> = out
            .iter()
            .map(|p| p.strip_prefix(&root).unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["index.js".to_string()]);

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn file_snapshots_carry_fingerprint_metadata_without_reading_contents() {
        let root = std::env::temp_dir().join(format!("canopy-snapshot-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let file = root.join("src/main.ts");
        write(&file, "export {};");

        let snapshots = snapshot_files(vec![file.clone(), root.join("missing")]);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].path, file.to_string_lossy());
        assert_eq!(snapshots[0].size, 10);
        assert!(snapshots[0].modified_ms.is_some());

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn directory_enumeration_refuses_to_retain_past_its_item_budget() {
        let root = std::env::temp_dir().join(format!("canopy-capped-dir-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        for name in ["a", "b", "c"] {
            write(&root.join(name), name);
        }
        let error = match read_dir_bounded(&root, 2, usize::MAX) {
            Ok(_) => panic!("directory enumeration should have exceeded the entry limit"),
            Err(error) => error,
        };
        assert!(error.contains("2-entry"));
        assert_eq!(read_dir_bounded(&root, 3, usize::MAX).unwrap().len(), 3);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn native_file_reader_obeys_the_caller_limit_before_full_allocation() {
        let root = std::env::temp_dir().join(format!("canopy-capped-read-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let file = root.join("payload.bin");
        write(&file, "0123456789");

        let open = || std::fs::File::open(&file).unwrap();
        assert_eq!(read_file_capped(open(), Some(10)).unwrap(), b"0123456789");
        let error = read_file_capped(open(), Some(8)).unwrap_err();
        assert!(error.contains("limit 8"));
        assert_eq!(read_file_capped(open(), Some(u64::MAX)).unwrap().len(), 10);

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn open_file_identity_detects_path_replacement() {
        let root =
            std::env::temp_dir().join(format!("canopy-file-identity-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let path = root.join("payload.bin");
        let old = root.join("opened.bin");
        write(&path, "authorized");
        let opened = std::fs::File::open(&path).unwrap();
        std::fs::rename(&path, &old).unwrap();
        write(&path, "replacement");

        let opened = same_file::Handle::from_file(opened).unwrap();
        let current = same_file::Handle::from_path(&path).unwrap();
        assert_ne!(opened, current);

        std::fs::remove_dir_all(&root).ok();
    }
}

#[cfg(test)]
mod build_operation_tests {
    use super::*;
    #[test]
    fn resource_operation_requires_exclusive_ownership() {
        let key = "test:database:local".to_string();
        let token = build_operation_acquire(key.clone()).unwrap();
        assert!(build_operation_acquire(key.clone()).is_err());
        assert!(build_operation_release(key.clone(), "wrong".into()).is_err());
        assert!(build_operation_acquire(key.clone()).is_err());
        build_operation_release(key.clone(), token).unwrap();
        let next = build_operation_acquire(key.clone()).unwrap();
        build_operation_release(key, next).unwrap();
    }
}
