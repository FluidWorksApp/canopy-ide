//! The preview browser: a real headless Chromium on this computer, owned by a
//! Node process (`packages/remote-host/preview-host.mjs`, T3 Code's server
//! browser on the pieces Canopy already ported), streamed into preview tabs.
//! Cookies are first-party and the profile persists, so logins hold.
//!
//! This module only starts and stops that process. It is started once, on the
//! first preview that asks, and lives until the app exits, because cookies
//! without an expiry die when Chromium exits. The process prints one JSON line,
//! `{port, token}` or `{code, error}`, listens on loopback only, and shuts
//! down when its stdin closes. The token reaches the webview through this
//! command and nowhere else: never argv, never a log.
use crate::winproc::NoConsoleWindow;
use serde::Serialize;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

/// The app's own origins, the only browser origins the host answers. A dev
/// build's page is Vite's.
const APP_ORIGINS: &str = if cfg!(debug_assertions) {
    "http://localhost:5173"
} else {
    "tauri://localhost,http://tauri.localhost,https://tauri.localhost"
};
const START_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Serialize)]
pub struct PreviewHostInfo {
    pub port: u16,
    pub token: String,
    /// The Chrome-family browser the host found.
    pub executable: String,
}

struct Running {
    child: Child,
    info: PreviewHostInfo,
}

#[derive(Default)]
pub struct PreviewHost(Mutex<Option<Running>>);

fn stop(mut child: Child) {
    // EOF lets the host close its pages (running beforeunload) and Chromium.
    drop(child.stdin.take());
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

impl PreviewHost {
    pub fn shutdown(&self) {
        if let Some(running) = self.0.lock().unwrap().take() {
            stop(running.child);
        }
    }
}

/// The host script and the picker it injects. A dev build runs them from the
/// repository; a bundle runs the copies `scripts/prepare-preview-host.mjs`
/// staged under `preview-host/`.
fn script_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    if cfg!(debug_assertions) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        return Ok((
            root.join("../packages/remote-host/preview-host.mjs"),
            root.join("src/preview_picker.js"),
        ));
    }
    let dir = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("preview-host");
    Ok((dir.join("preview-host.mjs"), dir.join("preview_picker.js")))
}

const MIN_NODE_MAJOR: u32 = 22;

/// What the host printed first: its address, or why it could not start.
#[derive(Debug, PartialEq)]
enum Started {
    Ready(PreviewHostInfo),
    /// The host itself printed a structured JSON error.
    Failed(String),
    /// Stdout closed or printed non-JSON output (e.g. a Node startup crash).
    UnexpectedOutput,
}

fn parse_first_line(line: &str) -> Started {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
        return Started::UnexpectedOutput;
    };
    if let (Some(port), Some(token)) = (value["port"].as_u64(), value["token"].as_str()) {
        if let Ok(port) = u16::try_from(port) {
            return Started::Ready(PreviewHostInfo {
                port,
                token: token.to_owned(),
                executable: value["executable"].as_str().unwrap_or_default().to_owned(),
            });
        }
    }
    Started::Failed(
        value["error"]
            .as_str()
            .unwrap_or("The preview browser did not start.")
            .chars()
            .take(500)
            .collect(),
    )
}

/// Extracts the most useful single error line from a failed `node` stderr log.
fn first_error_line(stderr: &str) -> Option<&str> {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    lines
        .iter()
        .copied()
        .find(|line| {
            line.starts_with("Error")
                || line.starts_with("SyntaxError")
                || line.starts_with("TypeError")
                || line.starts_with("ReferenceError")
                || line.starts_with("RangeError")
                || line.contains("Cannot find module")
        })
        .or_else(|| {
            lines
                .iter()
                .copied()
                .find(|line| line.contains("ERR_MODULE_NOT_FOUND"))
        })
        .or_else(|| lines.last().copied())
}

fn truncate_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        text.to_owned()
    } else {
        let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// Turns a non-JSON startup failure plus `host.log` stderr into a truthful
/// message instead of always blaming the Node.js installation.
fn diagnose_start_failure(stderr: &str) -> String {
    let Some(detail) = first_error_line(stderr) else {
        return "The preview browser did not start. Check that Node.js 22 or newer is installed."
            .into();
    };
    let concise = truncate_chars(detail, 260);
    if detail.contains("ERR_MODULE_NOT_FOUND") || detail.contains("Cannot find module") {
        return format!(
            "The preview browser failed to start because a bundled file is missing ({concise})."
        );
    }
    if detail.starts_with("SyntaxError") {
        return format!("The preview browser needs Node.js 22 or newer ({concise}).");
    }
    format!("The preview browser did not start: {concise}")
}

fn parse_node_version(raw: &str) -> Option<(u32, u32, u32)> {
    let trimmed = raw.trim().strip_prefix('v')?;
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.split('-').next())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

fn probe_node_version(binary: &str) -> Option<(u32, u32, u32)> {
    let mut command = Command::new(binary);
    command.arg("-v").no_console_window();
    if let Some(path) = crate::procenv::child_path() {
        command.env("PATH", path);
    }
    let out = crate::process_capture::output(&mut command, 1024).ok()?;
    if !out.status.success() {
        return None;
    }
    parse_node_version(&String::from_utf8_lossy(&out.stdout))
}

/// Common Node.js install locations that macOS/Linux GUI apps miss when version
/// managers (nvm, fnm, volta, mise, asdf) only configure interactive `~/.zshrc`.
#[cfg(unix)]
fn fallback_node_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for fixed in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        out.push(PathBuf::from(fixed));
    }
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return out;
    };
    for rel in [
        ".volta/bin/node",
        ".fnm/current/bin/node",
        ".local/share/mise/shims/node",
        ".asdf/shims/node",
    ] {
        out.push(home.join(rel));
    }
    // Versioned directories: sort newest semver first so Node 22+ wins over older versions.
    let versioned_roots: [(&str, &str); 3] = [
        (".nvm/versions/node", "bin/node"),
        (".fnm/node-versions", "installation/bin/node"),
        (".local/share/mise/installs/node", "bin/node"),
    ];
    for (root_rel, suffix) in versioned_roots {
        let dir = home.join(root_rel);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut versions: Vec<((u32, u32, u32), PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let ver = parse_node_version(&name)
                    .or_else(|| parse_node_version(&format!("v{name}")))?;
                let bin = entry.path().join(suffix);
                bin.is_file().then_some((ver, bin))
            })
            .collect();
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        out.extend(versions.into_iter().map(|(_, bin)| bin));
    }
    out
}

#[cfg(not(unix))]
fn fallback_node_candidates() -> Vec<PathBuf> {
    Vec::new()
}

/// Resolves a Node.js >= 22 binary, falling back across common version managers
/// if the GUI login shell missed Node or resolved an older one.
fn resolve_node_binary() -> Result<String, String> {
    let primary = crate::procenv::resolve_command("node");
    let mut oldest_found: Option<(String, (u32, u32, u32))> = None;
    if let Some(ver) = probe_node_version(&primary) {
        if ver.0 >= MIN_NODE_MAJOR {
            return Ok(primary);
        }
        oldest_found = Some((primary.clone(), ver));
    }
    for candidate in fallback_node_candidates() {
        if !candidate.is_file() {
            continue;
        }
        let path = candidate.to_string_lossy().into_owned();
        if path == primary {
            continue;
        }
        if let Some(ver) = probe_node_version(&path) {
            if ver.0 >= MIN_NODE_MAJOR {
                return Ok(path);
            }
            if oldest_found.is_none() {
                oldest_found = Some((path, ver));
            }
        }
    }
    if let Some((path, (major, minor, patch))) = oldest_found {
        return Err(format!(
            "The preview browser needs Node.js {MIN_NODE_MAJOR} or newer (found v{major}.{minor}.{patch} at {path})."
        ));
    }
    Ok(primary)
}

impl PartialEq for PreviewHostInfo {
    fn eq(&self, other: &Self) -> bool {
        self.port == other.port && self.token == other.token && self.executable == other.executable
    }
}
impl std::fmt::Debug for PreviewHostInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the token.
        f.debug_struct("PreviewHostInfo")
            .field("port", &self.port)
            .field("executable", &self.executable)
            .finish()
    }
}

/// Starts the preview browser host if it is not running, and returns how to
/// reach it. A failure (no Node, no Chrome) is an error the preview shows
/// while it falls back to the embedded proxy.
#[tauri::command]
pub async fn preview_host_start(app: tauri::AppHandle) -> Result<PreviewHostInfo, String> {
    {
        let state = app.state::<PreviewHost>();
        let mut guard = state.0.lock().unwrap();
        if let Some(running) = guard.as_mut() {
            if running.child.try_wait().ok().flatten().is_none() {
                return Ok(running.info.clone());
            }
            *guard = None;
        }
    }
    let (script, picker) = script_paths(&app)?;
    if !script.is_file() {
        return Err("The preview browser's files are missing from this build.".into());
    }
    // A dev build shares the release app's identifier, so it keeps its own
    // profiles: two apps on one profile would fight over Chromium's lock.
    let base =
        app.path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join(if cfg!(debug_assertions) {
                "preview-browser-dev"
            } else {
                "preview-browser"
            });
    let profiles = base.join("profiles");
    // The host's own warnings (a page that would not open, a crash), kept for diagnosis.
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let log_path = base.join("host.log");
    let log = std::fs::File::create(&log_path).map_err(|e| e.to_string())?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let node_bin = resolve_node_binary()?;
        let mut command = Command::new(&node_bin);
        command
            .arg(&script)
            .env("CANOPY_PREVIEW_PROFILES", &profiles)
            .env("CANOPY_PREVIEW_PICKER", &picker)
            .env("CANOPY_PREVIEW_ORIGINS", APP_ORIGINS)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log))
            .no_console_window();
        if let Some(path) = crate::procenv::child_path() {
            command.env("PATH", path);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("The preview browser needs Node.js 22 or newer: {e}"))?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let result = reader.read_line(&mut line).map(|_| line);
            let _ = tx.send(result);
            // Keep draining so a stray write can never fill the pipe and stall the host.
            let mut sink = [0u8; 4096];
            while matches!(reader.read(&mut sink), Ok(n) if n > 0) {}
        });
        let started = rx
            .recv_timeout(START_TIMEOUT)
            .map_err(|_| "The preview browser did not start within 20 seconds.".to_string())
            .and_then(|r| r.map_err(|e| e.to_string()))
            .map(|line| parse_first_line(&line));
        match started {
            Ok(Started::Ready(info)) => {
                let state = handle.state::<PreviewHost>();
                let mut guard = state.0.lock().unwrap();
                // Two previews asked at once: keep the first host, stop this one.
                if let Some(running) = guard.as_mut() {
                    if running.child.try_wait().ok().flatten().is_none() {
                        stop(child);
                        return Ok(running.info.clone());
                    }
                }
                *guard = Some(Running {
                    child,
                    info: info.clone(),
                });
                Ok(info)
            }
            Ok(Started::UnexpectedOutput) => {
                // Give a crashing child a brief moment to finish flushing stderr to host.log.
                let deadline = Instant::now() + Duration::from_millis(500);
                while child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(20));
                }
                let stderr = std::fs::read_to_string(&log_path).unwrap_or_default();
                stop(child);
                Err(diagnose_start_failure(&stderr))
            }
            Ok(Started::Failed(error)) | Err(error) => {
                stop(child);
                Err(error)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_address_line() {
        assert_eq!(
            parse_first_line("{\"port\":4312,\"token\":\"t\",\"executable\":\"/x/chrome\"}\n"),
            Started::Ready(PreviewHostInfo {
                port: 4312,
                token: "t".into(),
                executable: "/x/chrome".into()
            })
        );
    }

    #[test]
    fn reports_the_hosts_own_reason() {
        assert_eq!(
            parse_first_line("{\"code\":\"no-chrome\",\"error\":\"No Chrome was found.\"}"),
            Started::Failed("No Chrome was found.".into())
        );
    }

    #[test]
    fn garbage_is_a_start_failure() {
        assert_eq!(
            parse_first_line("Error: Cannot find module"),
            Started::UnexpectedOutput
        );
        assert_eq!(parse_first_line(""), Started::UnexpectedOutput);
        assert!(matches!(
            parse_first_line("{\"port\":99999,\"token\":\"t\"}"),
            Started::Failed(_)
        ));
    }

    #[test]
    fn diagnoses_missing_module_without_blaming_node() {
        let log = "node:internal/modules/esm/resolve:272\n    throw new ERR_MODULE_NOT_FOUND(\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/App/preview-host/paths.mjs' imported from /App/preview-host/agent-browser.mjs\n    at finalizeResolution\nNode.js v26.4.0\n";
        let message = diagnose_start_failure(log);
        assert!(message.contains("bundled file is missing"));
        assert!(message.contains("paths.mjs"));
        assert!(!message.contains("Check that Node.js 22"));
    }

    #[test]
    fn diagnoses_empty_stderr_as_node_check() {
        assert!(diagnose_start_failure("").contains("Node.js 22 or newer"));
    }

    #[test]
    fn parses_node_semver_strings() {
        assert_eq!(parse_node_version("v26.4.0\n"), Some((26, 4, 0)));
        assert_eq!(parse_node_version("v22.11.0-rc.1"), Some((22, 11, 0)));
        assert_eq!(parse_node_version("not-a-version"), None);
    }

    #[test]
    fn the_token_is_never_in_debug_output() {
        let info = PreviewHostInfo {
            port: 1,
            token: "secret-token".into(),
            executable: String::new(),
        };
        assert!(!format!("{info:?}").contains("secret-token"));
    }
}
