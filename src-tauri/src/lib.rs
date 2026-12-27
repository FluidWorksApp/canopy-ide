mod adoption_seal;
mod agent_cli;
mod agent_instructions;
mod agent_life;
mod agentid;
mod agents;
mod android;
mod app_footprint;
mod awareness;
mod blocking;
mod bounded_file;
mod brain;
mod browser;
mod change;
mod claude_ide;
mod cleanup;
mod cli;
mod cli_update;
mod client_mode;
mod clipboard;
mod companion;
mod companion_requests;
mod containment;
mod context;
mod crash;
#[cfg(unix)]
mod ctx_socket;
mod desk;
mod devicehub;
mod devicehub_mjpeg;
mod devicehub_proxy;
#[cfg(feature = "dictation")]
mod dictation;
mod execution;
mod machine_channel;
mod mirror;
mod privacy;
mod remote_download;
mod remote_upload;
mod teleport;
// Intel macOS builds compile dictation out (no compatible ONNX Runtime); a stub
// keeps the command surface identical so the rest of this file is unchanged.
mod canopy_host_package;
mod canopy_link;
mod command_runner;
#[cfg(not(feature = "dictation"))]
#[path = "dictation_stub.rs"]
mod dictation;
mod freeze_sample;
mod fsx;
mod gates;
mod gates_commands;
mod git;
mod governor;
mod instructions;
mod ledger;
mod lsp;
mod maintenance;
mod mcp;
mod mcp_client;
mod mesh;
mod native_term;
mod notes;
mod notify;
mod portal;
mod preview;
mod preview_host;
mod procenv;
mod process_capture;
mod profiles;
mod provenance;
mod prwatch;
mod pty;
mod pty_hosted;
mod punch;
mod relay;
mod remind;
mod remote;
mod research;
mod secure_store;
mod selftest;
mod session_activity;
mod session_doc;
mod session_transfer;
mod shortcuts;
mod snapshot;
mod spot;
mod stores;
mod structured_runner;
mod sync;
mod sysaudio;
mod system_one;
mod tailnet;
mod tailnet_client;
mod tailnet_serve;
mod tasks;
mod tunnel;
mod turn_rollback;
mod vault;
mod vault_kdbx;
mod watchdog;
mod webview_keys;
mod winproc;
mod workflow;
mod workspace_forward;
mod wsbridge;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager};

/// Every shortcut id this menu binds. The list is what the parity test walks —
/// it is how a chord added to a menu row here is proven to resolve on Windows
/// and Linux too, not just on the Mac it was written on.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const MENU_SHORTCUT_IDS: &[&str] = &[
    "select-all",
    "settings",
    "new-launcher",
    "new-agent-workspace",
    "new-terminal",
    "close-tab",
    "next-tab",
    "prev-tab",
    "close-project",
    "next-project",
    "prev-project",
    "toggle-sidebar",
    "toggle-zen",
    "new-project",
    "open-project",
    "manage-projects",
    "open-workspace",
    "save-workspace",
    "quick-open",
    "find-in-files",
    "spot-search",
    "help",
    "quit-stop-all",
];

/// Custom menu: keeps Edit (clipboard in WKWebView needs it) but replaces the
/// default Cmd+W "Close Window" with tab-scoped shortcuts the frontend handles.
fn build_menu(app: &tauri::AppHandle, profile: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let accel = |id: &str| shortcuts::accel(id, profile);
    let app_menu = Submenu::with_items(
        app,
        "Canopy",
        true,
        &[
            // Custom About (not PredefinedMenuItem::about): the native panel
            // can't carry the Terms/Privacy/Support links we show, so this
            // emits a "menu" event the frontend answers with its own dialog.
            &MenuItem::with_id(app, "about", "About Canopy", true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "check-updates",
                "Check for Updates…",
                true,
                None::<&str>,
            )?,
            &MenuItem::with_id(
                app,
                "install-cli",
                "Install 'canopy' Command…",
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "settings",
                "Settings…",
                true,
                accel("settings").as_deref(),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
            // With the terminal host on, Quit leaves terminals running for the
            // next launch to adopt; this is the quit that stops them. It asks
            // first whenever agents are running (the frontend's dialog), host
            // on or off.
            &MenuItem::with_id(
                app,
                "quit-stop-all",
                "Quit and Stop All…",
                true,
                accel("quit-stop-all").as_deref(),
            )?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &MenuItem::with_id(
                app,
                "select-all",
                "Select All",
                true,
                accel("select-all").as_deref(),
            )?,
        ],
    )?;
    let tabs = Submenu::with_items(
        app,
        "Tabs",
        true,
        &[
            // The launcher (shell, preview, every agent CLI) as a typed list —
            // the ＋ menu's keyboard twin. Cmd/Ctrl+T stays the straight-to-a-
            // shell shortcut for when you already know what you want.
            &MenuItem::with_id(
                app,
                "new-launcher",
                "New…",
                true,
                accel("new-launcher").as_deref(),
            )?,
            // The same launcher, but a new agent lands in a worktree of its
            // own. Not the default: making one costs seconds, opening here
            // costs nothing, so the slower one takes the Shift.
            &MenuItem::with_id(
                app,
                "new-agent-workspace",
                "New Agent in Workspace…",
                true,
                accel("new-agent-workspace").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "new-terminal",
                "New Terminal",
                true,
                accel("new-terminal").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "close-tab",
                "Close Tab",
                true,
                accel("close-tab").as_deref(),
            )?,
            &PredefinedMenuItem::separator(app)?,
            // Tabs and projects share one mental model: Ctrl+Cmd moves between
            // tabs, Cmd+Alt between projects. Cmd+1..9 used to jump to a tab by
            // position — nine menu rows for something nobody counts to.
            &MenuItem::with_id(
                app,
                "next-tab",
                "Next Tab",
                true,
                accel("next-tab").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "prev-tab",
                "Previous Tab",
                true,
                accel("prev-tab").as_deref(),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "close-project",
                "Close Project",
                true,
                accel("close-project").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "next-project",
                "Next Project",
                true,
                accel("next-project").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "prev-project",
                "Previous Project",
                true,
                accel("prev-project").as_deref(),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "toggle-sidebar",
                "Toggle Sidebar",
                true,
                accel("toggle-sidebar").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "toggle-zen",
                "Focus Mode",
                true,
                accel("toggle-zen").as_deref(),
            )?,
        ],
    )?;
    // Projects and the workspace auto-persist to ~/.canopy/projects.json;
    // these items are explicit open/export on top of that, not the only way
    // state survives.
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(
                app,
                "new-project",
                "New Project…",
                true,
                // Cmd/Ctrl+N is the new-tab launcher and Cmd/Ctrl+Shift+N the
                // same in a new workspace (Tabs menu); a whole new project is
                // the rarer, bigger thing, so it takes the extra modifier.
                accel("new-project").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "open-project",
                "Open Project…",
                true,
                accel("open-project").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "manage-projects",
                "Manage Projects…",
                true,
                accel("manage-projects").as_deref(),
            )?,
            &MenuItem::with_id(app, "save-project", "Save Project As…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "open-workspace",
                "Open Workspace…",
                true,
                accel("open-workspace").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "save-workspace",
                "Save Workspace As…",
                true,
                accel("save-workspace").as_deref(),
            )?,
        ],
    )?;
    // VS Code-standard navigation accelerators. Tauri has no chord support, so
    // Zen's Cmd+K Z isn't reproducible — Focus Mode lives on Cmd+Shift+Enter.
    let go = Submenu::with_items(
        app,
        "Go",
        true,
        &[
            &MenuItem::with_id(
                app,
                "quick-open",
                "Quick Open File…",
                true,
                accel("quick-open").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "find-in-files",
                "Find in Files…",
                true,
                accel("find-in-files").as_deref(),
            )?,
            &MenuItem::with_id(
                app,
                "spot-search",
                "SpotSearch Everything…",
                true,
                accel("spot-search").as_deref(),
            )?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "help", "Canopy Help", true, accel("help").as_deref())?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "support", "Support Us", true, None::<&str>)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &go, &tabs, &window, &help])
}

#[tauri::command]
fn set_shortcut_profile(app: tauri::AppHandle, profile: String) -> Result<(), String> {
    if !shortcuts::has_profile(&profile) {
        return Err(format!("unknown shortcut profile: {profile}"));
    }
    let menu = build_menu(&app, &profile).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

/// Codes for where requestTasks.ts dropped a prompt or reply. Codes only, never content.
const REQUEST_STAGES: &[&str] = &[
    "requests-stage:prompt-notification-skipped",
    "requests-stage:reply-no-open",
    "requests-stage:reply-s1-unavailable",
    "requests-stage:reply-s1-timeout",
    "requests-stage:reply-s1-http",
    "requests-stage:reply-s1-invalid",
    "requests-stage:reply-s1-none",
    "requests-stage:reply-s2-failed",
    "requests-stage:reply-s2-none",
    "requests-stage:reply-s2-unmatched",
    "requests-stage:reply-marked",
];

/// Frontend error bridge: WebView console/errors surface in the dev terminal.
#[tauri::command]
fn js_log(level: String, message: String) {
    // Release diagnostics accept stage codes only: no paths, URLs, tokens or
    // application error contents are retained in the resilience log.
    if level == "boot" {
        if matches!(
            message.as_str(),
            "startup-stage:begin"
                | "startup-stage:unavailable"
                | "startup-stage:selector-error"
                | "startup-stage:local-choice"
                | "startup-stage:connected"
        ) {
            log::info!(target: "canopy::watchdog::startup", "{message}");
        } else if matches!(
            message.as_str(),
            "remote-stage:terminal-attach-failed"
                | "remote-stage:terminal-stream-retry"
                | "remote-stage:terminal-stream-live"
                | "remote-stage:desktop-connected"
                | "remote-stage:desktop-disconnected"
                | "remote-stage:desktop-failed"
        ) {
            log::info!(target: "canopy::watchdog::remote", "{message}");
        } else if matches!(
            message.as_str(),
            "reconnect-stage:routing-ready"
                | "reconnect-stage:routed"
                | "reconnect-stage:outside-project"
                | "reconnect-stage:tab-attached"
        ) {
            log::info!(target: "canopy::watchdog::reconnect", "{message}");
        } else if REQUEST_STAGES.contains(&message.as_str()) {
            log::info!(target: "canopy::watchdog::requests", "{message}");
        }
        return;
    }
    match level.as_str() {
        "error" => log::error!(target: "webview", "{}", error_line(&message)),
        "warn" => log::warn!(target: "webview", "{}", error_line(&message)),
        _ => log::info!(target: "webview", "{message}"),
    }
}

/// Longest line the error log keeps from the webview.
const ERROR_LINE_MAX: usize = 600;

/// A webview warning or error as the error log keeps it: one line, cut short,
/// the home folder written as `~` and URL query strings (where tokens travel)
/// dropped. The log stays on this machine; this keeps it readable and keeps
/// secrets out of it when someone attaches it to a report.
fn error_line(message: &str) -> String {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default();
    error_line_with_home(message, &home)
}

fn error_line_with_home(message: &str, home: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for word in message.split_whitespace() {
        let mut word = word.to_string();
        if word.contains("://") {
            if let Some(at) = word.find(|c| c == '?' || c == '#') {
                word.truncate(at);
                word.push_str("?…");
            }
        }
        if home.len() > 1 {
            word = word.replace(home, "~");
        }
        words.push(word);
    }
    let line = words.join(" ");
    if line.chars().count() <= ERROR_LINE_MAX {
        return line;
    }
    let mut cut: String = line.chars().take(ERROR_LINE_MAX).collect();
    cut.push('…');
    cut
}

/// Which log lines go in the release error log: warnings and errors from the
/// webview only. Those pass through `error_line` first; native `log::warn!`
/// lines are written as they are, so they stay out.
fn error_log_keeps(metadata: &log::Metadata) -> bool {
    metadata.level() <= log::Level::Warn && metadata.target() == "webview"
}

/// Apps started by launchd inherit macOS's 256-descriptor soft limit. Canopy
/// owns several descriptors per terminal in addition to WebKit, SQLite, file
/// watchers, and short-lived command pipes, so a busy workspace can otherwise
/// fail to open a PTY with EMFILE even though the system hard limit is higher.
#[cfg(target_os = "macos")]
fn raise_file_descriptor_limit() {
    const TARGET: libc::rlim_t = 4096;

    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 && limit.rlim_cur < TARGET {
            limit.rlim_cur = TARGET.min(limit.rlim_max);
            let _ = libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

static LOCAL_SERVICES_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) fn start_local_services(app: &tauri::AppHandle) {
    if LOCAL_SERVICES_STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    // Refresh the capability-neutral context used by CLIs without MCP.
    // It lives in Canopy's own state, never in the repository, so a CLI
    // opened outside this IDE does not inherit IDE-specific rules.
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        if let Err(e) = agent_instructions::install_context(&home) {
            log::warn!("agent context not installed: {e}");
        }
        if let Err(e) = agent_instructions::install_omp_task_overlay(&home) {
            log::warn!("omp task overlay not installed: {e}");
        }
    }
    // Install the hook helper before hooks are (re)written, so the
    // path they point at exists.
    if let Err(e) = agents::install_hook_helper() {
        log::warn!("hook helper not installed: {e}");
    }
    // Then re-apply the integrations this machine already opted into.
    // Every launch is also every update, which is when a generated hook
    // file goes stale or a newly shipped step (the MCP registration was
    // one) is missing from a config set up by an older version. Off the
    // main thread: it shells out to find the CLIs.
    agents::heal_integrations(app.clone());
    // The login PATH every shell-less spawn needs, resolved before the
    // first one asks for it.
    procenv::warm();
    agents::start_monitor(app.clone());
    agents::start_hook_bridge(app.clone());
    maintenance::start(app.clone());
    context::start(app.clone());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Must precede every startup writer. In particular, hook installation and
    // integration healing write into CLI-owned config files.
    selftest::prepare().expect("selftest home isolation failed");

    #[cfg(target_os = "macos")]
    raise_file_descriptor_limit();

    // Start reading the adoption sealing key now, off this thread, so the launch
    // path finds it loaded (or keeps going without it) instead of waiting.
    #[cfg(unix)]
    if pty_hosted::enabled() {
        adoption_seal::prefetch();
    }

    // Install the ring crypto provider process-wide so rustls has a default —
    // the team relay's internet path dials wss:// through a tunnel via
    // tokio-tungstenite, whose rustls connector builds its config from the
    // process-default provider and would otherwise panic on first connect.
    // Idempotent: an Err just means it was already set.
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Park a native panic on disk (opt-in reporting flushes it next launch),
    // keeping the default hook's stderr/log behaviour. Installed before any
    // Tauri machinery so a panic during setup is captured too.
    crash::install_panic_hook();

    let builder = tauri::Builder::default();
    // Apple exposes an explicit renderer-termination notification. Use it for
    // every WebKit view so an OS memory kill becomes an immediate refresh;
    // the main-view heartbeat remains the cross-platform backstop for hangs
    // and for terminations that do not produce this callback.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(|webview| {
        watchdog::web_content_terminated(webview);
    });
    // Must be first: a second `canopy <dir>` invocation forwards its argv
    // here and exits, instead of starting an app that would fight this one
    // over the hook bridge and PTY ownership.
    //
    // Release builds only. Dev and release share the app identifier, so with
    // the guard active a `tauri dev` run hands its argv to the *installed*
    // Canopy.app and silently exits — you cannot develop while the app you
    // ship is running. In dev the instances coexist: they share
    // ~/.canopy (bridge, digests, projects.json) read-mostly, and the worst
    // real overlap — pty ids restarting from 1 in each instance — only
    // fuzzes per-tab event attribution, which cwd matching then covers.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        cli::open_forwarded(app, argv, cwd);
    }));
    builder
        // The selftest's renderer replacement needs to know whether a reload
        // actually started before it decides to issue another one.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" {
                selftest::main_page_load(payload.event());
                // A reloaded window has dropped the machine ops it was carrying
                // out: their agents hear so now rather than at their deadline.
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                    context::main_page_started(webview.app_handle());
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        // canopy:// registered with the OS (tauri.conf.json plugins.deep-link);
        // cli::install_deep_links routes what it delivers.
        .plugin(tauri_plugin_deep_link::init())
        // Self-update (see plugins.updater in tauri.conf.json) and the restart
        // that has to follow an install.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Opens https links in the system browser — the update toast's
        // "Open downloads page" for installs that can't self-update.
        .plugin(tauri_plugin_opener::init())
        // Native (macOS/…) notifications for team-relay activity landing
        // while Canopy isn't the focused app.
        .plugin(tauri_plugin_notification::init())
        .manage(pty::PtyManager::default())
        .manage(execution::ExecutionRegistry::default())
        .manage(fsx::WorkspaceManager::default())
        .manage(lsp::LspManager::default())
        .manage(relay::RelayManager::default())
        .manage(desk::DeskManager::default())
        .manage(portal::RemoteManager::default())
        .manage(preview::PreviewManager::default())
        .manage(preview_host::PreviewHost::default())
        .manage(browser::BrowserManager::default())
        .manage(workspace_forward::WorkspaceForwards::default())
        .manage(context::ContextBridge::default())
        .manage(agents::StatsCache::default())
        .manage(agents::AppStatsCache::default())
        .manage(governor::TerminalGovernor::default())
        .manage(containment::ContainmentManager::default())
        .manage(tunnel::TunnelManager::default())
        .manage(devicehub::DeviceHubManager::default())
        .manage(prwatch::PrWatcher::default())
        .manage(dictation::DictationManager::default())
        .manage(system_one::SystemOne::default())
        .manage(selftest::SelftestState::default())
        .manage(client_mode::RemoteConnectionState::default())
        .manage(spot::SpotIndex::default())
        .manage(research::load())
        .manage(notes::load())
        .manage(provenance::ProvenanceStore::default())
        // Shared with the watchdog loop; see the comment on WatchdogState.
        .manage(std::sync::Arc::new(watchdog::WatchdogState::default()))
        .manage(vault::Vault::default())
        .manage(clipboard::Clipboard::default())
        .manage(companion::CompanionManager::default())
        .manage(structured_runner::StructuredRunnerManager::default())
        .manage(brain::BrainCalls::default())
        .manage(tasks::TaskStore::default())
        .manage(workflow::WorkflowStore::default())
        .manage(cli::pending_from_env())
        .manage(cli::pending_link_from_env())
        .setup(|app| {
            // Before anything writes a store: the change channel needs a handle
            // to speak on, and a write that happens first would be silent.
            change::install(app.handle().clone());
            cli::install_deep_links(app);
            // Terminals a previous launch left in the PTY host (when terminals are hosted)
            // come back before the first renderer registers.
            let adopted = app
                .state::<pty::PtyManager>()
                .adopt_hosted(app.handle().clone());
            if adopted > 0 {
                eprintln!("canopy: adopted {adopted} hosted terminal(s)");
            }
            // The tailnet listener: off until a machine is allowed, so this
            // reads no Tailscale state at startup when none is. It needs the
            // PtyManager, which is already managed.
            {
                let serve = tailnet_serve::TailnetServe::production(
                    app.handle().clone(),
                    tailnet::allow_path().unwrap_or_default(),
                );
                app.manage(serve.clone());
                serve.start();
            }
            // Claude Code's IDE servers emit to the window, so the hub needs a
            // handle before the first agent PTY asks for one.
            app.manage(claude_ide::ClaudeIde::new(std::sync::Arc::new(
                claude_ide::TauriUi(app.handle().clone()),
            )));

            // ONNX Runtime is loaded dynamically on every platform (Cargo.toml
            // builds ort with `load-dynamic`). Point ort at the libonnxruntime
            // bundled as an app resource before any dictation touches it. If it
            // isn't there (a dev build without the bundled lib), leave the var
            // unset — ort then falls back to a system search.
            #[cfg(feature = "dictation")]
            if std::env::var_os("ORT_DYLIB_PATH").is_none() {
                let lib = if cfg!(target_os = "windows") {
                    "onnxruntime/onnxruntime.dll"
                } else if cfg!(target_os = "macos") {
                    "onnxruntime/libonnxruntime.dylib"
                } else {
                    "onnxruntime/libonnxruntime.so"
                };
                if let Ok(p) = app
                    .path()
                    .resolve(lib, tauri::path::BaseDirectory::Resource)
                {
                    if p.exists() {
                        std::env::set_var("ORT_DYLIB_PATH", &p);
                    }
                }
            }
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            } else {
                // Release builds retain one small, content-free resilience log
                // across renderer and native-host exits. Do not widen this
                // filter: ordinary application logs may contain paths, URLs or
                // user-authored text that do not belong in incident telemetry.
                // Warnings and errors go to a separate errors.log instead.
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .max_file_size(1024 * 1024)
                        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                        .clear_targets()
                        .target(
                            tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                                file_name: Some("resilience".into()),
                            })
                            .filter(|metadata| metadata.target().contains("watchdog")),
                        )
                        // Warnings and errors, so a failure leaves a trace a
                        // person can read back (errors.log, same folder).
                        .target(
                            tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                                file_name: Some("errors".into()),
                            })
                            .filter(error_log_keeps),
                        )
                        .build(),
                )?;
            }
            // Adoption ran before the log plugin existed; its outcome goes in
            // the resilience log now (content-free: counts and reason words).
            log::info!(
                target: "canopy::watchdog::pty_host",
                "{}",
                pty_hosted::launch_report(adopted)
            );
            // Edge's built-in shortcuts are not Canopy's to hand out — see
            // webview_keys.rs. Done here rather than at window creation
            // because the setting lives on CoreWebView2, which only exists
            // once the webview has been created.
            // Every window rather than a label: tauri.conf.json does not name
            // this one, so "main" is a default we would be relying on.
            for w in app.webview_windows().values() {
                webview_keys::disable_browser_accelerators(w);
            }
            // Cold remote-only launches must not install local CLI hooks or start
            // local agent monitors. A deliberate switch back initializes them.
            if !client_mode::is_remote(app.handle()) {
                start_local_services(app.handle());
            }
            // Webview heartbeat + memory-pressure watchdogs (issue #488).
            watchdog::start(app.handle().clone());
            // Only does anything when this launch asked to test itself.
            selftest::start(app.handle());
            // The System One download starts when the frontend reports the setting is on.
            system_one::start_idle_watch(app.handle().clone());
            let menu = build_menu(app.handle(), "canopy")?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                let _ = app.emit("menu", event.id().0.clone());
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            js_log,
            set_shortcut_profile,
            change::store_changes,
            crash::report_crash,
            crash::send_crash,
            crash::take_pending_crash,
            crash::crash_issue_draft,
            crash::file_crash_issue,
            cli::cli_take_pending_open,
            cli::cli_take_pending_link,
            cli::cli_take_pending_targets,
            cli::cli_install_shim,
            notify::notify_native,
            native_term::native_term_available,
            native_term::native_term_open,
            native_term::native_term_hand_over,
            native_term::native_term_take_back,
            native_term::native_term_forget,
            native_term::native_term_handover_status,
            native_term::native_term_windows,
            selftest::selftest_config,
            selftest::selftest_checkpoint,
            selftest::selftest_checkpoint_save,
            selftest::selftest_finish,
            selftest::selftest_reload_renderer,
            selftest::selftest_spawn_remote,
            selftest::selftest_store_contains,
            companion::companion_spawn,
            companion::companion_dir,
            companion::companion_write,
            companion::companion_kill,
            companion::companion_status,
            structured_runner::structured_runner_spawn,
            structured_runner::structured_runner_write,
            structured_runner::structured_runner_kill,
            brain::brain_call,
            brain::brain_kill,
            brain::brain_write,
            brain::brain_home,
            teleport::teleport_home,
            teleport::teleport_transcript_read,
            teleport::teleport_transcript_write,
            teleport::teleport_git_relation,
            teleport::teleport_bundle_create,
            teleport::teleport_bundle_apply,
            teleport::teleport_patch_create,
            teleport::teleport_patch_apply,
            ledger::ledger_append,
            ledger::ledger_query,
            ledger::ledger_root,
            ledger::ledger_update_status,
            command_runner::receipt_run_check,
            machine_channel::machine_file_read,
            machine_channel::machine_file_write,
            session_doc::session_transcript_tail,
            session_activity::session_activity,
            session_activity::subagent_conversation,
            gates_commands::gates_policy_write,
            gates_commands::gates_set_global,
            gates_commands::gates_policy_read,
            gates_commands::gates_allow_once,
            tasks::task_reserve,
            tasks::task_attempt_reserve,
            tasks::task_attempt_start,
            tasks::task_attempt_settle,
            tasks::task_attempt_wait,
            tasks::task_list,
            tasks::task_get,
            tasks::task_get_for_attempt,
            tasks::task_list_all,
            tasks::task_list_history,
            tasks::task_update_metadata,
            tasks::task_interrupt_stale,
            tasks::task_delete,
            tasks::task_clear_history,
            tasks::task_transcript_append,
            tasks::task_transcript_list,
            tasks::task_event_append,
            tasks::task_event_list,
            tasks::task_artifact_write,
            tasks::task_artifact_read,
            workflow::workflow_run_create,
            workflow::workflow_step_record,
            workflow::workflow_run_advance,
            workflow::workflow_run_resume,
            workflow::workflow_run_list,
            workflow::workflow_run_get,
            execution::environment_identity,
            client_mode::execution_mode_get,
            client_mode::execution_mode_set,
            client_mode::execution_remote_get,
            client_mode::canopy_account_request,
            client_mode::canopy_account_cache_key,
            client_mode::execution_remote_set,
            client_mode::execution_remote_list,
            client_mode::execution_remote_saved_connection,
            client_mode::execution_remote_forget,
            client_mode::execution_remote_activate,
            client_mode::execution_remote_import_accounts,
            client_mode::execution_remote_account_candidates,
            client_mode::execution_remote_import_git,
            client_mode::execution_remote_login_prepare,
            mirror::execution_mirror_inspect,
            mirror::execution_mirror_send,
            mirror::execution_mirror_candidates,
            remote_download::execution_remote_download,
            remote_upload::execution_remote_upload,
            remote_upload::execution_remote_upload_cancel,
            remote_upload::execution_remote_stage_images,
            pty::pty_spawn,
            pty::pty_spawn_detached,
            pty::pty_spawn_argv,
            pty::pty_spawn_attached_argv,
            pty::pty_output,
            pty::pty_attach_desktop,
            pty::pty_read_desktop,
            pty::pty_detach_desktop,
            pty::pty_renderer_register,
            pty::pty_renderer_sessions,
            pty::pty_renderer_events,
            pty::pty_write,
            pty::pty_write_binary,
            pty::pty_ack,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_stop_foreground,
            pty::pty_foreground_running,
            pty::pty_dev_reap_all,
            pty::pty_set_title,
            pty::pty_set_name,
            pty::pty_set_name_theme,
            pty::instance_id,
            pty::launch_id,
            pty::app_quit,
            pty::pty_host_enabled,
            pty::pty_host_setting,
            pty::pty_host_set_setting,
            pty::pty_stop_all_preview,
            pty::pty_host_notice,
            android::android_sdk_status,
            android::android_devices,
            android::android_avds,
            android::android_emulator_start,
            android::android_emulator_stop,
            android::android_screencap,
            android::android_ui_dump,
            android::android_layout,
            android::android_foreground,
            android::android_tap,
            android::android_reverse,
            android::android_reverse_remove,
            android::android_text,
            android::android_swipe,
            android::android_key,
            android::android_logcat,
            android::android_describe,
            android::android_run,
            android::android_stage_file,
            android::android_remote_connect,
            android::android_remote_disconnect,
            preview_host::preview_host_start,
            canopy_host_package::canopy_host_package,
            canopy_host_package::canopy_host_package_read,
            devicehub::device_hub_status,
            devicehub::device_hub_install,
            devicehub::device_hub_start,
            devicehub::device_hub_stop,
            devicehub::device_hub_access,
            devicehub::device_hub_devices,
            devicehub::device_hub_boot,
            devicehub::device_hub_attach,
            devicehub::device_hub_shutdown,
            clipboard::clipboard_watch_set,
            clipboard::clipboard_recent,
            clipboard::clipboard_read,
            clipboard::clipboard_image_png,
            clipboard::clipboard_write_text,
            clipboard::clipboard_read_text,
            clipboard::clipboard_forget,
            clipboard::clipboard_clear,
            clipboard::clipboard_status,
            companion::companion_save_attachment,
            spot::spot_ingest,
            spot::spot_search,
            spot::spot_index_stats,
            spot::spot_index_clear,
            spot::spot_save_context_image,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_change_passphrase,
            vault::vault_list,
            vault::vault_matches,
            vault::vault_save,
            vault::vault_delete,
            vault::vault_reveal,
            vault::vault_fill,
            vault::vault_read,
            vault::vault_approve,
            vault::vault_import_kdbx,
            vault::vault_approvals,
            vault::vault_revoke,
            research::research_list,
            research::research_search,
            research::research_get,
            research::research_start,
            research::research_update,
            research::research_add_source,
            research::research_set_status,
            research::research_link,
            research::research_read_file,
            research::research_dir,
            research::research_import,
            research::research_for_file,
            research::research_delete,
            notes::notes_list,
            notes::notes_get,
            notes::notes_search,
            notes::notes_create,
            notes::notes_update,
            notes::notes_add_attachment,
            notes::notes_attach_file,
            notes::notes_set_status,
            notes::notes_link,
            notes::notes_read_file,
            notes::notes_read_image,
            notes::notes_dir,
            notes::notes_delete,
            notes::notes_remind,
            notes::notes_due,
            provenance::provenance_record,
            provenance::provenance_for_pr,
            provenance::provenance_for_session,
            provenance::provenance_backfill,
            spot::spot_save_context_text,
            spot::spot_stage_drop_images,
            fsx::workspace_add,
            fsx::workspace_remove,
            fsx::workspace_list,
            fsx::fs_read_dir,
            fsx::fs_read_file,
            fsx::fs_read_preview,
            fsx::fs_write_file,
            fsx::fs_write_file_confined,
            fsx::fs_stat,
            fsx::fs_set_link_grants,
            fsx::fs_grant_link_file,
            fsx::fs_repo_path,
            fsx::fs_stat_many,
            fsx::fs_link_probe,
            fsx::fs_open_link_folder,
            fsx::fs_list_files,
            fsx::fs_snapshot_files,
            fsx::fs_search,
            fsx::fs_create_file,
            fsx::fs_create_dir,
            fsx::fs_rename,
            fsx::fs_trash,
            fsx::fs_reveal,
            fsx::fs_duplicate,
            fsx::workspace_export,
            fsx::workspace_import,
            process_capture::process_capture_metrics,
            instructions::instructions_scan,
            instructions::instructions_read,
            instructions::instructions_write,
            git::git_repos,
            git::git_repo_status,
            git::git_branches,
            git::git_checkout,
            git::git_checkout_detached,
            git::git_checkout_carry,
            git::git_branch_release,
            git::git_operation_quit,
            git::git_branch_at,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_commit_paths,
            git::git_fetch,
            git::git_pull,
            git::git_push,
            sync::git_sync_probe,
            sync::git_sync_apply,
            sync::git_sync_abort,
            sync::git_pr_merge_probe,
            git::git_clone,
            git::git_diff,
            git::git_log,
            git::git_commit_detail,
            git::git_commit_patch,
            git::git_worktrees,
            git::git_work_audit,
            git::git_branch_delete,
            git::git_branch_delete_remote,
            git::git_remote_url,
            git::git_branch_commits,
            git::git_branch_patch,
            git::agent_workspace,
            git::agent_workspace_at,
            git::agent_edits,
            turn_rollback::turn_snapshot,
            turn_rollback::turn_list,
            turn_rollback::turn_preview,
            turn_rollback::turn_restore,
            turn_rollback::turn_native_checkpoint,
            git::git_worktree_add,
            git::git_worktree_add_pr,
            git::git_worktree_bootstrap,
            git::git_worktree_remove,
            git::git_worktree_realign,
            git::git_worktree_prune,
            git::gh_available,
            git::gh_auth,
            git::gh_pr_list,
            git::gh_pr_diff,
            git::gh_pr_body,
            git::gh_pr_state,
            git::gh_pr_branch_state,
            git::gh_pr_review,
            git::git_show_at,
            git::git_rev_count,
            git::git_share_context,
            git::git_project_checkouts,
            git::gh_pr_checkout,
            git::gh_pr_merge,
            git::gh_pr_close,
            git::gh_pr_ready,
            git::gh_pr_create,
            git::git_pr_context,
            git::gh_pr_conversation,
            git::gh_pr_links,
            git::gh_pr_thread_reply,
            git::gh_pr_thread_resolved,
            git::gh_pr_file_viewed,
            git::gh_pr_review_batch,
            git::gh_pr_update_branch,
            git::gh_pr_request_review,
            git::gh_pr_retarget,
            git::gh_pr_auto_merge,
            git::gh_pr_failing_logs,
            git::gh_pr_diff_since,
            git::gh_pr_reviewer_candidates,
            prwatch::pr_watch_set,
            prwatch::pr_watch_now,
            git::gh_issue_list,
            git::gh_issue_detail,
            git::gh_issue_set_state,
            git::gh_issue_comment,
            git::linear_issues,
            git::linear_issue_detail,
            git::linear_issue_set_state,
            git::linear_issue_comment,
            fsx::git_status,
            fsx::git_head_content,
            fsx::store_load,
            fsx::store_save,
            fsx::build_operation_acquire,
            fsx::build_operation_release,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            agents::kill_process,
            agents::which_check,
            agents::model_catalog,
            agents::cli_versions,
            cli_update::cli_run_update,
            cli_update::cli_set_native_update_env,
            agents::setup_agent_hooks,
            agents::agent_hooks_installed,
            agents::agent_integration_health,
            agents::agent_health_report,
            mcp::mcp_servers,
            mcp::mcp_update_sources,
            mcp_client::mcp_connect,
            mcp_client::mcp_call_tool,
            mcp_client::mcp_task_get,
            mcp_client::mcp_task_update,
            mcp_client::mcp_task_cancel,
            mcp_client::mcp_disconnect,
            mcp_client::mcp_connected,
            agents::claude_session_stats,
            agents::opencode_session_stats,
            agents::agent_usage,
            agents::plan_usage,
            agents::hook_bridge_path,
            agents::set_context_scopes,
            agents::session_digests,
            agents::pty_stats,
            agents::app_stats,
            agents::probe_http_readiness,
            governor::terminal_governor_status,
            governor::terminal_governor_incidents,
            governor::terminal_governor_grant,
            governor::terminal_governor_stop,
            governor::terminal_governor_resume,
            governor::terminal_governor_remember_default,
            governor::terminal_governor_memory_maxima,
            governor::terminal_governor_set_memory_maximum,
            agents::session_forget,
            profiles::profiles_list,
            profiles::profile_create,
            profiles::profile_delete,
            profiles::profile_accounts,
            profiles::profile_activate,
            profiles::profile_env,
            session_transfer::profile_prepare_session,
            session_transfer::profile_carry_trust,
            profiles::profiles_ensure_integration,
            profiles::profile_setup,
            relay::relay_host_start,
            relay::relay_host_stop,
            relay::relay_regenerate_code,
            relay::relay_connect,
            relay::relay_disconnect,
            relay::relay_status,
            relay::relay_send_chat,
            relay::relay_send_command,
            relay::relay_send_collab,
            relay::relay_offer_file,
            relay::relay_accept_file,
            desk::desk_request,
            desk::desk_respond,
            desk::desk_permissions,
            desk::desk_request_permission,
            privacy::privacy_status,
            privacy::privacy_open_settings,
            desk::desk_send_input,
            desk::desk_end,
            desk::desk_status,
            preview::preview_start,
            preview::preview_stop,
            preview::preview_allow_ports,
            browser::browser_supported,
            workspace_forward::workspace_forward_open,
            workspace_forward::workspace_forward_ticket,
            workspace_forward::workspace_forward_probe,
            workspace_forward::workspace_forward_close,
            browser::browser_open,
            browser::browser_navigate,
            browser::browser_painted,
            browser::browser_set_bounds,
            browser::browser_set_visible,
            browser::browser_close,
            browser::browser_close_metrics,
            browser::browser_pressure_reload_metrics,
            browser::browser_run_op,
            browser::browser_command,
            browser::browser_here,
            browser::browser_clear_data,
            cleanup::cleanup_scan,
            cleanup::cleanup_run,
            cleanup::cleanup_disk,
            context::context_publish,
            context::context_remove,
            context::companion_dispatch_origin,
            context::companion_open_requests,
            context::context_tools,
            context::context_claims,
            context::context_claim_history,
            context::context_claim_history_for_path,
            context::context_release_claim,
            context::context_messages,
            context::context_mesh_severed,
            context::context_mesh_sever,
            context::context_mesh_job_update,
            context::context_hotspot_claim,
            context::context_device_op,
            awareness::git_churn,
            context::context_agent_spawn_ready,
            context::browser_result,
            context::context_ui_listening,
            context::prepare_workspace_switch,
            context::cancel_workspace_switch,
            claude_ide::claude_ide_resolve_diff,
            claude_ide::claude_ide_reply,
            claude_ide::claude_ide_connections,
            claude_ide::claude_ide_selection,
            claude_ide::claude_ide_at_mention,
            snapshot::webview_snapshot,
            snapshot::browser_snapshot,
            snapshot::browser_frame,
            snapshot::snapshot_capture_metrics,
            portal::remote_enable,
            portal::remote_disable,
            portal::remote_status,
            portal::remote_socket_metrics,
            portal::remote_rotate_pin,
            portal::remote_set_theme,
            portal::remote_set_clis,
            portal::remote_set_companion,
            portal::remote_set_hibernated,
            portal::remote_set_attention,
            portal::remote_qr,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_status,
            tailnet::tailscale_status,
            tailnet::tailscale_allow_set,
            tailnet::tailscale_allowed_list,
            tailnet::tailscale_open_app,
            tailnet_client::tailnet_remote_list,
            tailnet_client::tailnet_remote_open,
            tailnet_client::tailnet_remote_close,
            tailnet_client::tailnet_remote_reconnect,
            dictation::dictation_models,
            dictation::dictation_status,
            dictation::dictation_download,
            dictation::dictation_delete_model,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::dictation_cancel,
            dictation::dictation_supported,
            system_one::system_one_status,
            system_one::system_one_enable,
            system_one::system_one_decide,
            watchdog::watchdog_generation,
            watchdog::watchdog_ack,
            watchdog::memory_info,
            watchdog::watchdog_incidents,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Before anything else: never leave the speakers muted because
                // the app quit mid-dictation. Cheap, and the one piece of state
                // here that outlives the process.
                sysaudio::restore();
                // No peer keeps typing into terminals that are being closed.
                if let Some(serve) = app.try_state::<std::sync::Arc<tailnet_serve::TailnetServe>>()
                {
                    serve.shutdown();
                }
                app.state::<system_one::SystemOne>().stop();
                let pty = app.state::<pty::PtyManager>();
                app.state::<std::sync::Arc<watchdog::WatchdogState>>()
                    .app_exiting(pty.live_count() as u64);
                // Guarantee no child processes outlive the app.
                // Hosted terminals keep running unless the user chose "Quit
                // and Stop All".
                let pty_cleanup = pty.kill_all_on_exit();
                app.state::<std::sync::Arc<watchdog::WatchdogState>>()
                    .app_exit_cleanup_returned(pty_cleanup.requested, pty_cleanup.force_signals);
                app.state::<lsp::LspManager>().kill_all();
                // ... and no preview Chromium: its pages run beforeunload as it goes.
                app.state::<preview_host::PreviewHost>().shutdown();
                // ... and no Claude Code IDE lock naming a pid that is about
                // to be gone.
                if let Some(ide) = app.try_state::<claude_ide::ClaudeIde>() {
                    ide.close_all();
                }
                // ... and no relay socket either.
                app.state::<desk::DeskManager>()
                    .shutdown(&app.state::<relay::RelayManager>());
                app.state::<relay::RelayManager>().shutdown();
                // ... and stop the remote-access server.
                app.state::<portal::RemoteManager>().shutdown();
                // ... and any preview proxies.
                app.state::<preview::PreviewManager>().shutdown_all();
                // ... and any embedded-browser views.
                app.state::<browser::BrowserManager>().shutdown_all(app);
                app.state::<workspace_forward::WorkspaceForwards>()
                    .shutdown_all();
                // ... and the Android devices those tunnels carried.
                android::disconnect_remote_all();
                // ... and any public-link tunnel process.
                app.state::<tunnel::TunnelManager>().kill_all();
                // ... and the device hub (expo-device-hub), whose record is
                // removed so the next launch has nothing to reap.
                app.state::<devicehub::DeviceHubManager>().shutdown();
                // ... and stop polling GitHub for pull requests.
                app.state::<prwatch::PrWatcher>().shutdown();
                // ... and stop watching the pasteboard.
                app.state::<clipboard::Clipboard>().shutdown();
                // AppHandle::exit(code) does not propagate that code through
                // wry's macOS event-loop return. Cleanup is complete here, so
                // make a selftest report authoritative for CI before Tauri can
                // turn every scenario into process status 0.
                if let Some(code) = selftest::exit_code() {
                    std::process::exit(code);
                }
            }
        });
}

#[cfg(test)]
mod error_log_tests {
    use super::*;

    #[test]
    fn error_line_keeps_one_short_clean_line() {
        let line = error_line_with_home(
            "fetch failed\n  https://h.example/api?token=abc#x at /Users/pat/code/app.ts:3",
            "/Users/pat",
        );
        assert_eq!(
            line,
            "fetch failed https://h.example/api?… at ~/code/app.ts:3"
        );
        let long = error_line_with_home(&"y".repeat(5000), "/Users/pat");
        assert_eq!(long.chars().count(), ERROR_LINE_MAX + 1);
    }

    #[test]
    fn error_log_keeps_webview_warnings_only() {
        fn meta(level: log::Level, target: &str) -> log::Metadata<'_> {
            log::Metadata::builder().level(level).target(target).build()
        }
        assert!(error_log_keeps(&meta(log::Level::Error, "webview")));
        assert!(error_log_keeps(&meta(log::Level::Warn, "webview")));
        assert!(!error_log_keeps(&meta(log::Level::Warn, "app_lib::pty")));
        assert!(!error_log_keeps(&meta(log::Level::Info, "webview")));
        assert!(!error_log_keeps(&meta(
            log::Level::Warn,
            "reqwest::connect"
        )));
        assert!(!error_log_keeps(&meta(
            log::Level::Warn,
            "canopy::watchdog::pty_host"
        )));
    }
}
