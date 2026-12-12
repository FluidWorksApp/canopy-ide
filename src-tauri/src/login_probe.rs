//! Whether a CLI is signed in under a profile, read from the store the CLI
//! itself reads.
use crate::profiles::valid_account_credentials;
use std::path::Path;
use std::sync::Mutex;

// Select only this profile's item. Never enumerate the user's Keychain or
// fall back to the default account when a named account has no credential.
fn credential_key(
    agent: &str,
    directory: &std::path::Path,
    custom: bool,
) -> (String, Option<String>) {
    use sha2::{Digest, Sha256};
    let directory = if agent == "codex" {
        std::fs::canonicalize(directory).unwrap_or_else(|_| directory.to_path_buf())
    } else {
        directory.to_path_buf()
    };
    let hash = format!(
        "{:x}",
        Sha256::digest(directory.to_string_lossy().as_bytes())
    );
    if agent == "codex" {
        ("Codex Auth".into(), Some(format!("cli|{}", &hash[..16])))
    } else {
        (
            if custom {
                format!("Claude Code-credentials-{}", &hash[..8])
            } else {
                "Claude Code-credentials".into()
            },
            None,
        )
    }
}
fn credential_json(file: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    let meta = match std::fs::symlink_metadata(file) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot read account credentials".into()),
    };
    if !meta.is_file() || meta.len() > 65536 {
        return Err("Invalid account credential file".into());
    }
    let bytes = std::fs::read(file).map_err(|_| "Cannot read account credentials")?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "Invalid account credential data".into())
}
fn keychain_login(
    service: &str,
    account: Option<&str>,
) -> Result<Option<serde_json::Value>, String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/security");
        command.args(["find-generic-password", "-s", service]);
        if let Some(account) = account {
            command.args(["-a", account]);
        }
        command.arg("-w");
        let output = crate::process_capture::output(&mut command, 1024 * 1024)
            .map_err(|_| "Cannot access account credential store")?;
        // errSecItemNotFound is -25300, returned by security as exit code 44.
        if output.status.code() == Some(44) {
            return Ok(None);
        }
        if !output.status.success() {
            return Err(
                "Account credential store is locked or access was denied. Unlock it and retry."
                    .into(),
            );
        }
        if output.stdout.len() > 65536 {
            return Err("Agent credentials too large".into());
        }
        return serde_json::from_slice(&output.stdout)
            .map(Some)
            .map_err(|_| "Invalid account credential data".into());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account);
        Err("Copying credentials from this operating system's credential store is not supported yet".into())
    }
}
fn codex_store(directory: &std::path::Path) -> Result<String, String> {
    let file = directory.join("config.toml");
    let raw = match std::fs::read_to_string(file) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok("file".into()),
        Err(_) => return Err("Cannot read Codex credential storage setting".into()),
    };
    let config: toml::Value =
        toml::from_str(&raw).map_err(|_| "Cannot parse Codex credential storage setting")?;
    if config
        .get("cli_auth_credentials_store")
        .is_some_and(|v| v.as_str().is_none())
    {
        return Err("Invalid Codex credential storage setting".into());
    }
    Ok(config
        .get("cli_auth_credentials_store")
        .and_then(|v| v.as_str())
        .unwrap_or("file")
        .to_string())
}
fn choose_login(
    agent: &str,
    mode: &str,
    file: Option<serde_json::Value>,
    keychain: Option<serde_json::Value>,
) -> Result<Option<serde_json::Value>, String> {
    let chosen = match mode {
        "file" => file,
        "keyring" => keychain,
        "auto" => keychain.or(file),
        "ephemeral" => None,
        _ => return Err("Unsupported credential storage setting".into()),
    };
    match chosen {
        Some(value) if valid_account_credentials(agent, &value) => Ok(Some(if agent == "claude" {
            serde_json::json!({"claudeAiOauth":value.get("claudeAiOauth")})
        } else {
            value
        })),
        Some(_) => Err("Account credentials are incomplete".into()),
        None => Ok(None),
    }
}
/// The account Claude records beside its login (`oauthAccount`). Identity
/// only; a bounded read of a regular file, never the credential itself.
fn export_profile_login(
    agent: &str,
    directory: &std::path::Path,
    custom: bool,
) -> Result<Option<serde_json::Value>, String> {
    let mode = if agent == "codex" {
        codex_store(directory)?
    } else if cfg!(target_os = "macos") {
        "auto".into()
    } else {
        "file".into()
    };
    if mode == "ephemeral" {
        return Ok(None);
    }
    let keychain = if mode == "auto" || mode == "keyring" {
        let (service, account) = credential_key(agent, directory, custom);
        keychain_login(&service, account.as_deref())?
    } else {
        None
    };
    let file = if mode == "file" || (mode == "auto" && keychain.is_none()) {
        credential_json(&directory.join(if agent == "claude" {
            ".credentials.json"
        } else {
            "auth.json"
        }))?
    } else {
        None
    };
    choose_login(agent, &mode, file, keychain)
}

const INCOMPLETE_LOGIN: &str = "Account credentials are incomplete";

/// What one CLI's login store holds for one profile, read from the store the
/// CLI itself reads (Keychain on macOS, the file elsewhere, Codex's configured
/// store). The single answer behind every "signed in?" in the app: the status
/// bar switcher, Settings → Accounts and the launcher banner all derive from this, never from `.claude.json`'s `oauthAccount`
/// record, which outlives a login.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoginProbe {
    /// A login the CLI can use and that is complete.
    Ready,
    /// The CLI cleared or never finished it (no access or refresh token).
    Incomplete,
    /// No login stored at all.
    Absent,
    /// The store could not be read (locked Keychain, denied access).
    Unreadable,
}
impl LoginProbe {
    fn of(result: &Result<Option<serde_json::Value>, String>) -> Self {
        match result {
            Ok(Some(_)) => Self::Ready,
            Ok(None) => Self::Absent,
            Err(error) if error == INCOMPLETE_LOGIN => Self::Incomplete,
            Err(_) => Self::Unreadable,
        }
    }
}

/// Where one CLI keeps its login for a profile root, and whether Claude's
/// Keychain item is the per-directory one.
pub(crate) fn login_dir(agent: &str, root: &Path, home: &str) -> (std::path::PathBuf, bool) {
    if root == Path::new(home) {
        let (claude, codex, custom) = default_agent_dirs(home);
        if agent == "claude" {
            (claude, custom)
        } else {
            (codex, true)
        }
    } else {
        (root.join(format!(".{agent}")), true)
    }
}

/// The login state of one CLI in one profile. Cached briefly: account status
/// is re-read on every window focus, from several panels at once.
pub(crate) fn profile_login(agent: &str, root: &Path, home: &str) -> LoginProbe {
    // Tests must never read the developer's real Keychain items.
    if cfg!(test) {
        let _ = (agent, root, home);
        return LoginProbe::Unreadable;
    }
    use std::collections::HashMap;
    use std::time::{Duration, Instant};
    type Cache = Mutex<HashMap<(String, std::path::PathBuf), (Instant, LoginProbe)>>;
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    let (directory, custom) = login_dir(agent, root, home);
    let key = (agent.to_string(), directory.clone());
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, value)) = cache.lock().ok().and_then(|c| c.get(&key).copied()) {
        if at.elapsed() < Duration::from_secs(30) {
            return value;
        }
    }
    let value = LoginProbe::of(&export_profile_login(agent, &directory, custom));
    if let Ok(mut c) = cache.lock() {
        c.insert(key, (Instant::now(), value));
    }
    value
}

/// A config-home override for the default account, unless it was inherited
/// from a named profile's terminal (see profiles::ACCOUNT_VARS): following it
/// would read, report and sync that profile's login as "Default".
fn default_override(home: &str, value: Option<String>) -> Option<std::path::PathBuf> {
    value
        .filter(|v| !v.is_empty() && !crate::profiles::inherited_profile_path(home, v))
        .map(std::path::PathBuf::from)
}
/// The default account's Claude and Codex directories, and whether Claude's is
/// a custom CLAUDE_CONFIG_DIR (which changes its Keychain item name).
fn default_agent_dirs(home: &str) -> (std::path::PathBuf, std::path::PathBuf, bool) {
    let claude = default_override(home, std::env::var("CLAUDE_CONFIG_DIR").ok());
    let codex = default_override(home, std::env::var("CODEX_HOME").ok())
        .unwrap_or_else(|| std::path::PathBuf::from(home).join(".codex"));
    let custom = claude.is_some();
    (
        claude.unwrap_or_else(|| std::path::PathBuf::from(home).join(".claude")),
        codex,
        custom,
    )
}
