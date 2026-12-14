//! Per-CLI account profiles: two Claude logins, two Codex logins, side by side.
//!
//! A profile is a directory plus the env that points a CLI at it. Canopy never
//! reads or transports a token — the user logs in inside the profile's own
//! terminal and the CLI owns the result.
//!
//!   ~/.canopy/profiles/<id>/.claude          <- CLAUDE_CONFIG_DIR
//!   ~/.canopy/profiles/<id>/.codex           <- CODEX_HOME
//!   ~/.canopy/profiles/<id>/.config          <- XDG_CONFIG_HOME
//!   ~/.canopy/profiles/<id>/.local/share     <- XDG_DATA_HOME
//!
//! The layout mirrors a home directory so a profile root is substitutable for
//! `$HOME` in every `setup_*` in agents.rs. `~/.canopy` itself is not: the
//! event bus, digests and helper binary stay in the real home, which is why
//! those functions take the config root and the helper home separately.
//!
//! The default profile is `$HOME` and exports no environment at all — it is
//! modelled as the absence of a profile, not as profile number one.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::agent_cli::{self, AccountProbe, ProfileIsolation};

/// The implicit profile: plain `$HOME`, no env, what every session used before
/// this module existed. Reserved — a created profile can never claim this id.
pub const DEFAULT_ID: &str = "default";

/// CLIs whose credentials we can actually put in a box are declared by the
/// native CLI manifest. Everything else is listed by the UI as single-account
/// rather than silently given a profile that isolates nothing:
///   - agy (Antigravity): OS keyring, no documented config-home variable
///   - omp: no documented config-home variable
///   - aider: no login at all — its key is an API key in the environment
pub fn supports_profiles(agent: &str) -> bool {
    agent_cli::resolve(agent).is_some_and(|cli| cli.profile_isolation.is_some())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Profile {
    pub id: String,
    pub label: String,
    /// Absolute config root. `$HOME` for the default profile.
    pub root: String,
    /// False for the default profile, which cannot be renamed or removed.
    pub removable: bool,
}

fn registry_path(home: &str) -> PathBuf {
    PathBuf::from(home).join(".canopy").join("profiles.json")
}

/// Where a profile's CLI configuration lives. The default profile is `$HOME`
/// itself — never a copy of it, never a symlink farm.
pub fn root_for(home: &str, id: &str) -> PathBuf {
    if id == DEFAULT_ID {
        PathBuf::from(home)
    } else {
        PathBuf::from(home)
            .join(".canopy")
            .join("profiles")
            .join(id)
    }
}

/// Where Claude Code keeps `.claude.json` inside a given config root.
///
/// The one path that does not follow the home-mirror layout: verified against
/// the CLI, `CLAUDE_CONFIG_DIR` makes it a child of the config dir rather than
/// a sibling. Every reader and writer of that file goes through here.
pub fn claude_state_file(home: &str, root: &Path) -> PathBuf {
    if root == Path::new(home) {
        root.join(".claude.json")
    } else {
        root.join(".claude").join(".claude.json")
    }
}

/// Slug for a user-typed label. Lowercase, dashed, trimmed to something that is
/// safe as a single path segment — ids become directory names, so anything that
/// could traverse (`/`, `..`) has to be impossible by construction rather than
/// rejected later.
pub fn slugify(label: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true; // leading dashes are dropped
    for ch in label.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 32 {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn read_registry(home: &str) -> Vec<(String, String)> {
    let Ok(raw) = std::fs::read_to_string(registry_path(home)) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    v["profiles"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let id = p["id"].as_str()?.to_string();
                    // A registry entry whose id would escape its directory is
                    // dropped, not sanitised: silently rewriting it would point
                    // the CLI at a different account than the one named.
                    if id.is_empty() || id == DEFAULT_ID || slugify(&id) != id {
                        return None;
                    }
                    let label = p["label"].as_str().unwrap_or(&id).to_string();
                    Some((id, label))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The account new agents launch under. Stored rather than held in the
/// frontend alone because Rust launches agents too — the remote portal has no
/// webview to ask.
pub fn active(home: &str) -> String {
    std::fs::read_to_string(registry_path(home))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v["active"].as_str().map(|s| s.to_string()))
        .filter(|id| id == DEFAULT_ID || read_registry(home).iter().any(|(x, _)| x == id))
        .unwrap_or_else(|| DEFAULT_ID.to_string())
}

pub fn set_active(home: &str, id: &str) -> Result<(), String> {
    if id != DEFAULT_ID && !read_registry(home).iter().any(|(x, _)| x == id) {
        return Err(format!("no profile named '{id}'"));
    }
    let entries = read_registry(home);
    write_registry_with(home, &entries, id)
}

fn write_registry(home: &str, entries: &[(String, String)]) -> Result<(), String> {
    let active = active(home);
    write_registry_with(home, entries, &active)
}

fn write_registry_with(
    home: &str,
    entries: &[(String, String)],
    active: &str,
) -> Result<(), String> {
    let path = registry_path(home);
    std::fs::create_dir_all(path.parent().ok_or("no .canopy dir")?).map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "active": active,
        "profiles": entries
            .iter()
            .map(|(id, label)| serde_json::json!({ "id": id, "label": label }))
            .collect::<Vec<_>>(),
    });
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

/// Every profile, default first. The default entry is synthesized rather than
/// stored so a hand-edited or missing registry can never leave the user with no
/// way to launch an agent.
pub fn list(home: &str) -> Vec<Profile> {
    let mut out = vec![Profile {
        id: DEFAULT_ID.into(),
        label: "Default".into(),
        root: home.to_string(),
        removable: false,
    }];
    for (id, label) in read_registry(home) {
        let root = root_for(home, &id).to_string_lossy().to_string();
        out.push(Profile {
            id,
            label,
            root,
            removable: true,
        });
    }
    out
}

/// Config roots to scan when answering "what sessions exist?" — the default
/// home plus every profile. Readers that used to take `$HOME` take this instead,
/// or a profile's agents become invisible in the panels the moment they run.
pub fn roots(home: &str) -> Vec<(String, PathBuf)> {
    list(home)
        .into_iter()
        .map(|p| (p.id, PathBuf::from(p.root)))
        .collect()
}

/// Create a profile and lay out its directories. It does not log anyone in —
/// that is the user's browser flow, in a terminal we open afterwards.
pub fn create(home: &str, label: &str) -> Result<Profile, String> {
    let slug = slugify(label);
    if slug.is_empty() {
        return Err("give the profile a name with at least one letter or digit".into());
    }
    if slug == DEFAULT_ID {
        return Err("'default' is the name of your existing login — pick another".into());
    }
    let mut entries = read_registry(home);
    if entries.iter().any(|(id, _)| id == &slug) {
        return Err(format!("a profile named '{slug}' already exists"));
    }
    let root = root_for(home, &slug);
    // A CLI that finds its config dir missing runs a first-run wizard; one
    // that finds it empty prompts to log in, which is where we want them.
    for sub in [".claude", ".codex", ".config", ".local/share"] {
        std::fs::create_dir_all(root.join(sub)).map_err(|e| e.to_string())?;
    }
    entries.push((slug.clone(), label.trim().to_string()));
    write_registry(home, &entries)?;
    Ok(Profile {
        id: slug,
        label: label.trim().to_string(),
        root: root.to_string_lossy().to_string(),
        removable: true,
    })
}

/// Forget a profile. The directory stays on disk — it holds a live credential,
/// and no confirmation copy makes deleting a login on a misclick acceptable.
/// The caller is told where it stayed.
pub fn delete(home: &str, id: &str) -> Result<String, String> {
    if id == DEFAULT_ID {
        return Err("the default profile is your main login and can't be removed".into());
    }
    let mut entries = read_registry(home);
    let before = entries.len();
    entries.retain(|(existing, _)| existing != id);
    if entries.len() == before {
        return Err(format!("no profile named '{id}'"));
    }
    write_registry(home, &entries)?;
    Ok(root_for(home, id).to_string_lossy().to_string())
}

/// The environment that points one CLI at one profile.
///
/// Empty for the default profile rather than the same variables aimed at
/// `$HOME`: that would change which code path the CLI takes. Also empty for a
/// CLI we cannot isolate, so nothing implies an isolation that isn't happening.
pub fn env_for(home: &str, agent: &str, id: &str) -> Vec<(String, String)> {
    if id == DEFAULT_ID {
        return Vec::new();
    }
    let Some(isolation) = agent_cli::resolve(agent).and_then(|cli| cli.profile_isolation) else {
        return Vec::new();
    };
    let root = root_for(home, id);
    let at = |sub: &str| root.join(sub).to_string_lossy().to_string();
    // canopy-hook files digests under this.
    let mut env = vec![("CANOPY_PROFILE".to_string(), id.to_string())];
    match isolation {
        ProfileIsolation::ClaudeConfigDir => env.push(("CLAUDE_CONFIG_DIR".into(), at(".claude"))),
        ProfileIsolation::CodexHome => env.push(("CODEX_HOME".into(), at(".codex"))),
        // opencode splits config from credentials across the XDG pair.
        ProfileIsolation::XdgConfigAndData => {
            env.push(("XDG_CONFIG_HOME".into(), at(".config")));
            env.push(("XDG_DATA_HOME".into(), at(".local/share")));
        }
        ProfileIsolation::AmpSettingsFile => {
            env.push(("AMP_SETTINGS_FILE".into(), at(".config/amp/settings.json")))
        }
    }
    env
}

/// The account env for whatever CLI a command line starts. First token only,
/// by basename, so `/opt/homebrew/bin/claude --resume x` resolves and a prompt
/// that merely mentions a CLI does not.
pub fn env_for_command(home: &str, command: &str) -> Vec<(String, String)> {
    let Some(first) = command.split_whitespace().next() else {
        return Vec::new();
    };
    let bin = first.rsplit('/').next().unwrap_or(first);
    if !supports_profiles(bin) {
        return Vec::new();
    }
    env_for(home, bin, &active(home))
}

/// Variables that pick a CLI's account. Canopy is often started from a
/// terminal that already runs under a named profile (a dev build launched by
/// an agent, `open` from a profile shell), and the app inherits that
/// terminal's account. A "Default" launch or probe that inherits them really
/// runs as the named profile: two places then use one login, and the second
/// refresh-token rotation signs one of them out.
pub const ACCOUNT_VARS: [&str; 4] = [
    "CANOPY_PROFILE",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "AMP_SETTINGS_FILE",
];

/// Whether an inherited account variable points into a named profile root.
/// Only those are dropped: a user who deliberately exports CLAUDE_CONFIG_DIR
/// for their default login keeps it.
pub fn inherited_profile_path(home: &str, value: &str) -> bool {
    let profiles = PathBuf::from(home).join(".canopy").join("profiles");
    Path::new(value).starts_with(&profiles)
}

/// The inherited account variables a PTY must not pass on: `CANOPY_PROFILE`
/// always (only an explicit launch names the account), the config-home
/// variables when they point into a named profile. A variable the caller sets
/// explicitly is the launch's own and is never cleared.
pub fn inherited_account_vars_to_clear(
    home: &str,
    inherited: impl Fn(&str) -> Option<String>,
    explicit: &[(String, String)],
) -> Vec<&'static str> {
    ACCOUNT_VARS
        .into_iter()
        .filter(|key| !explicit.iter().any(|(k, _)| k == key))
        .filter(|key| {
            inherited(key).is_some_and(|value| {
                *key == "CANOPY_PROFILE" || inherited_profile_path(home, &value)
            })
        })
        .collect()
}

/// Which profile a path belongs to. Longest root wins — profile roots live
/// inside `$HOME`, so a plain prefix test would match everything.
pub fn profile_of_path(home: &str, path: &Path) -> String {
    let mut best = (0usize, DEFAULT_ID.to_string());
    for (id, root) in roots(home) {
        let len = root.as_os_str().len();
        if path.starts_with(&root) && len > best.0 {
            best = (len, id);
        }
    }
    best.1
}

// ---------- who is signed in ----------
//
// Read from what the CLI records *about* the account, never from the
// credential. Where we have no verified way to tell, the answer is `unknown`
// rather than a guess: a row claiming to be signed in when it isn't sends the
// user to debug the wrong thing.

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AccountStatus {
    pub agent: String,
    /// "in" (an account is recorded), "out" (nothing is), or "unknown" (this
    /// CLI gives us no signal we have verified).
    pub state: &'static str,
    /// The account, as the CLI itself recorded it — an email, usually. None
    /// when signed in through something that carries no identity (an API key).
    /// On a signed-out row, the account that was signed in before.
    pub account: Option<String>,
    /// Why a row reads the way it does, when the state alone would mislead:
    /// "signed-out" — the CLI cleared a login it once held (a failed token
    /// renewal); "unverified" — the login store could not be read, so the
    /// state is the CLI's last record rather than a checked answer.
    pub reason: Option<&'static str>,
}

/// The email in a JWT's claims. Read as a label off a local file the CLI wrote,
/// never trusted to authorize anything.
fn jwt_email(token: &str) -> Option<String> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    claims["email"].as_str().map(|s| s.to_string())
}

/// Claude records the signed-in account in `.claude.json` under `oauthAccount`,
/// beside the credential rather than inside it — the one signal that reads the
/// same on macOS (Keychain) and elsewhere (`.credentials.json`).
fn claude_account(cfg: &Path, home: &str) -> AccountStatus {
    let account = std::fs::read_to_string(claude_state_file(home, cfg))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| {
            let acct = &v["oauthAccount"];
            acct["emailAddress"]
                .as_str()
                .or_else(|| acct["displayName"].as_str())
                .map(|s| s.to_string())
        });
    // The recorded account outlives its login: a failed token renewal leaves
    // `oauthAccount` in place. The credential store decides.
    let probe = crate::client_mode::profile_login("claude", cfg, home);
    verified("claude", probe, account.is_some(), account)
}

/// One row from the store's answer. The CLI's own record (`recorded`) is used
/// only when the store cannot be read, and the row says so.
fn verified(
    agent: &str,
    probe: crate::client_mode::LoginProbe,
    recorded: bool,
    account: Option<String>,
) -> AccountStatus {
    use crate::client_mode::LoginProbe;
    let (state, reason) = match probe {
        LoginProbe::Ready => ("in", None),
        LoginProbe::Incomplete => ("out", Some("signed-out")),
        LoginProbe::Absent if recorded => ("out", Some("signed-out")),
        LoginProbe::Absent => ("out", None),
        LoginProbe::Unreadable => (if recorded { "in" } else { "out" }, Some("unverified")),
    };
    AccountStatus {
        agent: agent.into(),
        state,
        account,
        reason,
    }
}

/// Codex keeps `auth.json` under CODEX_HOME (or the OS keyring, per its
/// `cli_auth_credentials_store`) with either an API key or an OAuth bundle
/// whose id_token carries the account's email. The email is read from the
/// file as a label; whether the login is usable comes from the store.
fn codex_account(cfg: &Path, home: &str) -> AccountStatus {
    let parsed = std::fs::read_to_string(cfg.join(".codex").join("auth.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let (recorded, account) = match &parsed {
        None => (false, None),
        // An API key names no person. Saying so is better than showing a
        // blank where every other row shows an email.
        Some(v) if v["OPENAI_API_KEY"].as_str().is_some_and(|k| !k.is_empty()) => {
            (true, Some("API key".to_string()))
        }
        Some(v) => (
            v["tokens"]["access_token"].is_string(),
            v["tokens"]["id_token"].as_str().and_then(jwt_email),
        ),
    };
    let probe = crate::client_mode::profile_login("codex", cfg, home);
    verified("codex", probe, recorded, account)
}

/// What each CLI's account looks like inside one profile.
pub fn account_status(home: &str, id: &str) -> Vec<AccountStatus> {
    let root = root_for(home, id);
    agent_cli::profile_clis()
        .map(|cli| match cli.account_probe {
            AccountProbe::ClaudeState => claude_account(&root, home),
            AccountProbe::CodexAuth => codex_account(&root, home),
            // opencode (opencode.db) and amp keep credentials somewhere this
            // has not been verified against the real CLIs.
            AccountProbe::Unknown => AccountStatus {
                agent: cli.id.into(),
                state: "unknown",
                account: None,
                reason: None,
            },
        })
        .collect()
}

// ---------- commands ----------

fn home() -> Result<String, String> {
    std::env::var("HOME").map_err(|_| "no home dir".to_string())
}

#[tauri::command]
pub async fn profiles_list() -> Result<Vec<Profile>, String> {
    Ok(list(&home()?))
}

/// Create the profile and install hooks + MCP into it. Folded into creation
/// because a profile without hooks launches agents that look like plain shells,
/// and "run setup for your new profile" is the step a user skips.
#[tauri::command]
pub async fn profile_create(label: String) -> Result<Profile, String> {
    let home = home()?;
    let profile = create(&home, &label)?;
    for cli in agent_cli::profile_clis() {
        // Best effort: a machine without codex still gets a working claude
        // profile. profile_setup is the retry.
        let _ = crate::agents::setup_agent_in(cli.id, &profile.root, &home);
    }
    Ok(profile)
}

/// Bring every account up to the hooks this build expects. Setup merges, so
/// running it on an account that is already current changes nothing.
#[tauri::command]
pub async fn profiles_ensure_integration() -> Result<(), String> {
    let home = home()?;
    tauri::async_runtime::spawn_blocking(move || {
        for profile in list(&home) {
            for cli in agent_cli::profile_clis() {
                let _ = crate::agents::setup_agent_in(cli.id, &profile.root, &home);
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Which account each CLI holds inside one profile.
/// Runs on the blocking pool: `account_status` probes macOS Keychain via
/// `/usr/bin/security`, which must never pin Tokio async workers.
#[tauri::command]
pub async fn profile_accounts(id: String) -> Result<Vec<AccountStatus>, String> {
    let home_dir = home()?;
    tauri::async_runtime::spawn_blocking(move || account_status(&home_dir, &id))
        .await
        .map_err(|_| "Account status check failed".to_string())
}

/// Record the choice for the parts of the app with no webview (the portal).
#[tauri::command]
pub async fn profile_activate(id: String) -> Result<(), String> {
    set_active(&home()?, &id)
}

#[tauri::command]
pub async fn profile_delete(id: String) -> Result<String, String> {
    delete(&home()?, &id)
}

/// Resolved in Rust so exactly one place knows which variable isolates which
/// CLI.
#[tauri::command]
pub async fn profile_env(agent: String, id: String) -> Result<Vec<(String, String)>, String> {
    Ok(env_for(&home()?, &agent, &id))
}

/// Re-run hook + MCP setup for one CLI inside one profile — the retry path when
/// the CLI was installed after the profile was made.
#[tauri::command]
pub async fn profile_setup(
    agent: String,
    id: String,
) -> Result<crate::agents::SetupReport, String> {
    let home = home()?;
    let root = root_for(&home, &id).to_string_lossy().to_string();
    crate::agents::setup_agent_in(&agent, &root, &home)
}

pub(crate) fn valid_account_credentials(agent: &str, value: &serde_json::Value) -> bool {
    let nonempty = |value: Option<&serde_json::Value>| {
        value
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty())
    };
    match agent {
        "claude" => {
            nonempty(value.pointer("/claudeAiOauth/accessToken"))
                && nonempty(value.pointer("/claudeAiOauth/refreshToken"))
        }
        "codex" => {
            nonempty(value.pointer("/tokens/access_token")) || nonempty(value.get("OPENAI_API_KEY"))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The launch sweep touches real account settings, so this is the promise it
    // depends on: an account gains what is missing and keeps what is the user's.
    #[test]
    fn the_integration_sweep_adds_the_limit_hook_and_keeps_the_users_own() {
        let base =
            std::env::temp_dir().join(format!("canopy-profile-sweep-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let base = std::fs::canonicalize(base).unwrap();
        let home = base.to_str().unwrap();
        let work = create(home, "Sweep").unwrap();
        // The app installs the helper at startup, before any sweep can run.
        std::fs::create_dir_all(base.join(".canopy/bin")).unwrap();
        std::fs::write(base.join(".canopy/bin/canopy-hook"), "").unwrap();
        let settings = PathBuf::from(&work.root).join(".claude/settings.json");
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        std::fs::write(
            &settings,
            r#"{"model":"mine","hooks":{"Stop":[{"hooks":[{"type":"command","command":"my-own-hook"}]}]}}"#,
        )
        .unwrap();
        let read = || -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap()
        };
        crate::agents::setup_agent_in("claude", &work.root, home).unwrap();
        let once = read();
        assert!(
            once["hooks"]["StopFailure"].is_array(),
            "the limit hook was not installed"
        );
        assert_eq!(once["model"], "mine");
        assert!(once["hooks"]["Stop"].to_string().contains("my-own-hook"));
        crate::agents::setup_agent_in("claude", &work.root, home).unwrap();
        assert_eq!(read(), once, "a second sweep changed the account");
        let _ = std::fs::remove_dir_all(base);
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("canopy-profiles-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_default_profile_is_home_itself_and_always_exists() {
        let home = scratch("default");
        let h = home.to_string_lossy().to_string();
        let all = list(&h);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, DEFAULT_ID);
        assert_eq!(all[0].root, h);
        assert!(!all[0].removable);
        assert_eq!(root_for(&h, DEFAULT_ID), PathBuf::from(&h));
    }

    /// Turning this on changes nothing about how other sessions launch.
    #[test]
    fn the_default_profile_exports_no_environment() {
        let home = scratch("default-env");
        let h = home.to_string_lossy().to_string();
        for cli in agent_cli::profile_clis() {
            assert!(env_for(&h, cli.id, DEFAULT_ID).is_empty());
        }
    }

    #[test]
    fn creating_a_profile_lays_out_a_home_shaped_root() {
        let home = scratch("create");
        let h = home.to_string_lossy().to_string();
        let p = create(&h, "Work Account").unwrap();
        assert_eq!(p.id, "work-account");
        let root = root_for(&h, "work-account");
        for sub in [".claude", ".codex", ".config", ".local/share"] {
            assert!(root.join(sub).is_dir(), "{sub} not created");
        }
        // Survives a reload: the registry is the source of truth, not memory.
        let all = list(&h);
        assert_eq!(all.len(), 2);
        assert_eq!(all[1].label, "Work Account");
        assert_eq!(all[1].root, root.to_string_lossy());
    }

    #[test]
    fn each_cli_gets_the_variable_that_actually_moves_its_credentials() {
        let home = scratch("env");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        let root = root_for(&h, "work");
        let vars = |agent: &str| -> std::collections::HashMap<String, String> {
            env_for(&h, agent, "work").into_iter().collect()
        };

        let claude = vars("claude");
        assert_eq!(
            claude.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(root.join(".claude").to_string_lossy().as_ref())
        );
        assert_eq!(
            claude.get("CANOPY_PROFILE").map(String::as_str),
            Some("work")
        );

        assert_eq!(
            vars("codex").get("CODEX_HOME").map(String::as_str),
            Some(root.join(".codex").to_string_lossy().as_ref())
        );
        // opencode keeps auth under XDG_DATA_HOME and config under
        // XDG_CONFIG_HOME — moving only one shares the login with the default.
        let oc = vars("opencode");
        assert!(oc.contains_key("XDG_DATA_HOME") && oc.contains_key("XDG_CONFIG_HOME"));
        assert!(vars("amp").contains_key("AMP_SETTINGS_FILE"));
    }

    /// Better no picker than two entries sharing one account.
    #[test]
    fn clis_without_a_config_home_variable_get_no_environment() {
        let home = scratch("unsupported");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        for agent in ["agy", "omp", "aider", "gemini"] {
            assert!(
                env_for(&h, agent, "work").is_empty(),
                "{agent} was given profile env it cannot honour"
            );
            assert!(!supports_profiles(agent));
        }
    }

    #[test]
    fn ids_cannot_escape_the_profiles_directory() {
        let home = scratch("escape");
        let h = home.to_string_lossy().to_string();
        assert_eq!(slugify("../../etc"), "etc");
        assert_eq!(slugify("a/b"), "a-b");
        assert!(create(&h, "///").is_err());
        assert!(create(&h, "default").is_err());
        let p = create(&h, "../../etc").unwrap();
        assert!(root_for(&h, &p.id).starts_with(home.join(".canopy/profiles")));
    }

    #[test]
    fn duplicate_labels_are_refused_rather_than_merged() {
        let home = scratch("dupe");
        let h = home.to_string_lossy().to_string();
        create(&h, "Work").unwrap();
        assert!(create(&h, "work").is_err());
    }

    /// Deleting forgets the profile; it never deletes the login inside it.
    #[test]
    fn deleting_keeps_the_credentials_on_disk() {
        let home = scratch("delete");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        let marker = root_for(&h, "work").join(".claude/.credentials.json");
        std::fs::write(&marker, "{}").unwrap();
        let where_it_stayed = delete(&h, "work").unwrap();
        assert_eq!(list(&h).len(), 1);
        assert!(marker.exists(), "deleting a profile destroyed a credential");
        assert!(where_it_stayed.contains("work"));
        assert!(delete(&h, DEFAULT_ID).is_err());
    }

    /// Longest-match: profile roots live inside $HOME.
    #[test]
    fn a_path_is_attributed_to_the_deepest_root_that_holds_it() {
        let home = scratch("attribute");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        let root = root_for(&h, "work");
        assert_eq!(
            profile_of_path(&h, &root.join(".claude/projects/x/a.jsonl")),
            "work"
        );
        assert_eq!(
            profile_of_path(&h, &home.join(".claude/projects/x/a.jsonl")),
            DEFAULT_ID
        );
    }

    /// An expired login keeps its recorded account; the store decides, and a
    /// row says when it could not ask the store.
    #[test]
    fn a_recorded_account_without_a_usable_login_is_signed_out() {
        use crate::client_mode::LoginProbe;
        let row = |p, recorded| {
            let s = verified("claude", p, recorded, Some("me@example.com".into()));
            (s.state, s.reason)
        };
        // The Default incident: a recorded email over a cleared Keychain item.
        assert_eq!(
            row(LoginProbe::Incomplete, true),
            ("out", Some("signed-out"))
        );
        assert_eq!(row(LoginProbe::Absent, true), ("out", Some("signed-out")));
        assert_eq!(row(LoginProbe::Ready, false), ("in", None));
        assert_eq!(
            row(LoginProbe::Unreadable, true),
            ("in", Some("unverified"))
        );
        assert_eq!(
            row(LoginProbe::Unreadable, false),
            ("out", Some("unverified"))
        );
        assert_eq!(row(LoginProbe::Absent, false), ("out", None));
    }

    /// Canopy started from a profile's terminal must not hand that profile's
    /// account to a Default tab, nor report it as Default's.
    #[test]
    fn an_inherited_profile_account_is_not_passed_to_default_launches() {
        let h = "/Users/dev";
        let vj = "/Users/dev/.canopy/profiles/vj/.claude".to_string();
        let inherited = |key: &str| match key {
            "CANOPY_PROFILE" => Some("vj".to_string()),
            "CLAUDE_CONFIG_DIR" => Some(vj.clone()),
            "CODEX_HOME" => Some("/Users/dev/custom-codex".to_string()),
            _ => None,
        };
        let cleared = inherited_account_vars_to_clear(h, inherited, &[]);
        assert_eq!(cleared, vec!["CANOPY_PROFILE", "CLAUDE_CONFIG_DIR"]);
        // A user's own override for the default login is kept.
        assert!(!cleared.contains(&"CODEX_HOME"));
        // An explicit launch env is the launch's own and is never cleared.
        let explicit = vec![
            ("CANOPY_PROFILE".to_string(), "vj".to_string()),
            ("CLAUDE_CONFIG_DIR".to_string(), vj.clone()),
        ];
        assert!(inherited_account_vars_to_clear(h, inherited, &explicit).is_empty());
    }

    /// A signed-in profile must report the account it holds.
    #[test]
    fn a_signed_in_profile_reports_the_account_it_holds() {
        let home = scratch("account-claude");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        let root = root_for(&h, "work");
        // Verified layout: with CLAUDE_CONFIG_DIR set, `.claude.json` lands
        // *inside* the config dir.
        std::fs::write(
            root.join(".claude/.claude.json"),
            r#"{"oauthAccount":{"emailAddress":"vj@example.com"}}"#,
        )
        .unwrap();

        let by_agent = |all: Vec<AccountStatus>, agent: &str| {
            all.into_iter().find(|a| a.agent == agent).unwrap()
        };
        let claude = by_agent(account_status(&h, "work"), "claude");
        assert_eq!(claude.state, "in");
        assert_eq!(claude.account.as_deref(), Some("vj@example.com"));

        // Signed out, not unknown: we know where it would have been.
        let codex = by_agent(account_status(&h, "work"), "codex");
        assert_eq!(codex.state, "out");

        // And the default profile reads its own file, one level up.
        std::fs::write(
            home.join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"me@example.com"}}"#,
        )
        .unwrap();
        let default = by_agent(account_status(&h, DEFAULT_ID), "claude");
        assert_eq!(default.account.as_deref(), Some("me@example.com"));
    }

    #[test]
    fn codex_reports_the_email_in_its_token_and_names_an_api_key_as_one() {
        let home = scratch("account-codex");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        let root = root_for(&h, "work");
        let auth = root.join(".codex/auth.json");

        // Only the payload is read, as a label.
        use base64::Engine;
        let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"email":"vj@example.com"}"#);
        std::fs::write(
            &auth,
            format!(
                r#"{{"OPENAI_API_KEY":null,"tokens":{{"id_token":"h.{claims}.s","access_token":"a"}}}}"#
            ),
        )
        .unwrap();
        let codex = account_status(&h, "work")
            .into_iter()
            .find(|a| a.agent == "codex")
            .unwrap();
        assert_eq!(codex.state, "in");
        assert_eq!(codex.account.as_deref(), Some("vj@example.com"));

        // An API key names no person; a blank would read as a bug.
        std::fs::write(&auth, r#"{"OPENAI_API_KEY":"sk-test"}"#).unwrap();
        let keyed = account_status(&h, "work")
            .into_iter()
            .find(|a| a.agent == "codex")
            .unwrap();
        assert_eq!(keyed.state, "in");
        assert_eq!(keyed.account.as_deref(), Some("API key"));
    }

    /// An unverified credential store must say so rather than guess.
    #[test]
    fn unverified_clis_report_unknown_rather_than_guessing() {
        let home = scratch("account-unknown");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        for agent in ["opencode", "amp"] {
            let s = account_status(&h, "work")
                .into_iter()
                .find(|a| a.agent == agent)
                .unwrap();
            assert_eq!(s.state, "unknown", "{agent} claimed a state it can't read");
        }
    }

    /// Written where both halves can read it: Rust launches agents too.
    #[test]
    fn the_active_account_survives_a_restart_and_a_deleted_profile() {
        let home = scratch("active");
        let h = home.to_string_lossy().to_string();
        assert_eq!(active(&h), DEFAULT_ID);

        create(&h, "work").unwrap();
        set_active(&h, "work").unwrap();
        assert_eq!(active(&h), "work");

        // Creating another profile must not disturb the choice.
        create(&h, "personal").unwrap();
        assert_eq!(active(&h), "work");

        // A removed account is not a launch target.
        delete(&h, "work").unwrap();
        assert_eq!(active(&h), DEFAULT_ID);
        assert!(set_active(&h, "nope").is_err());
    }

    /// The portal is handed a command line, not a registry id.
    #[test]
    fn a_command_line_resolves_to_its_clis_account() {
        let home = scratch("by-command");
        let h = home.to_string_lossy().to_string();
        create(&h, "work").unwrap();
        set_active(&h, "work").unwrap();

        let has_cfg = |cmd: &str| {
            env_for_command(&h, cmd)
                .iter()
                .any(|(k, _)| k == "CLAUDE_CONFIG_DIR")
        };
        assert!(has_cfg("claude"));
        assert!(has_cfg("claude --resume abc"));
        // An absolute path is the same CLI.
        assert!(has_cfg("/opt/homebrew/bin/claude"));
        // Only the first token counts: a prompt that merely mentions a CLI is
        // not a launch of it.
        assert!(!has_cfg("echo claude"));
        // And a CLI that cannot hold a second login gets nothing.
        assert!(env_for_command(&h, "agy").is_empty());
        assert!(env_for_command(&h, "").is_empty());
    }

    #[test]
    fn a_corrupt_registry_still_leaves_a_usable_default() {
        let home = scratch("corrupt");
        let h = home.to_string_lossy().to_string();
        std::fs::create_dir_all(home.join(".canopy")).unwrap();
        std::fs::write(registry_path(&h), "{ not json").unwrap();
        assert_eq!(list(&h).len(), 1);
        // And an entry whose id would traverse is dropped, not repaired.
        std::fs::write(
            registry_path(&h),
            r#"{"profiles":[{"id":"../evil","label":"x"},{"id":"ok","label":"Ok"}]}"#,
        )
        .unwrap();
        let ids: Vec<String> = list(&h).into_iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![DEFAULT_ID.to_string(), "ok".to_string()]);
    }
}

/// Transcript layout is owned by the profile adapter.
pub(crate) fn conversation_store(agent: &str) -> Option<&'static str> {
    match agent {
        "claude" => Some(".claude/projects"),
        "codex" => Some(".codex/sessions"),
        _ => None,
    }
}
/// How a CLI records that its user trusted a folder.
pub(crate) enum TrustStore {
    ClaudeState,
    CodexConfig,
}

pub(crate) fn trust_store(agent: &str) -> Option<TrustStore> {
    match agent {
        "claude" => Some(TrustStore::ClaudeState),
        "codex" => Some(TrustStore::CodexConfig),
        _ => None,
    }
}

pub(crate) fn conversation_file_matches(agent: &str, name: &str, id: &str) -> bool {
    match agent {
        "claude" => name == format!("{id}.jsonl"),
        // Codex compresses rollouts it has finished writing.
        "codex" => {
            name.starts_with("rollout-")
                && (name.ends_with(&format!("-{id}.jsonl"))
                    || name.ends_with(&format!("-{id}.jsonl.zst")))
        }
        _ => false,
    }
}
