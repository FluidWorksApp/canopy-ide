import {stopStartupHeartbeat} from './startupHeartbeat';
import {startupRoot} from "./startupRoot";
import { invoke } from "./host";
// Bundled, not fetched: this is a desktop app that has to look the same on a
// machine with no network and no fonts installed. Variable weight axis only —
// one file per subset covers 100–900, so the four weights the Vitrine skin
// uses cost no more than one would. Each @font-face carries a unicode-range,
// so a session that never types Cyrillic never loads the Cyrillic file.
// Referenced by --font-ui/--font-mono; see src/skins/vitrine.css.
import "@fontsource-variable/archivo/wght.css";
import "@fontsource-variable/jetbrains-mono/index.css";
// The Pixel skin's voice. Single weight, latin only, and a few KB — an 8-bit
// skin whose type fell back to the system sans would be the one thing in it
// that isn't 8-bit. Press Start 2P was here too and is gone: it is a display
// face 2x the sans's advance, which broke every row it touched. See
// src/skins/pixel.css.
import "@fontsource/vt323/index.css";
import "./index.css";
import { loadGlyphFallback } from "./glyphFallback";
import { monacoReady } from "./monaco-setup";
import { applyTheme, getSettings, watchSystemTheme } from "./settings";
import { ghosttyFailure, preloadTerminalEngine } from "./terminalEngine";
import { openLink } from "./links";
import { matchesModifierClick } from "./shortcuts";
import App from "./App.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { registerRendererWithRetry } from "./rendererRegistration";
import {
  configureSelftestPtyListenerFailures,
  installEarlyWatchdogHeartbeat,
  onPtyExit,
  ptyRendererRegister,
  selftestConfig,
} from "./ipc";
import { setSelftestMode } from "./selftest/mode";
import { forwardConsole } from "./errorLog";

// On Linux, bundled fonts for the symbols no system font may have (glyphFallback.ts).
loadGlyphFallback();

// Before first paint, so there's no flash of the wrong palette.
applyTheme(getSettings().theme, getSettings().customAccent);
// Keep Auto tracking the OS day/night flip for the whole app lifetime.
watchSystemTheme();

// Surface WebView errors in the dev terminal (Rust log).
const jsLog = (level: string, message: string) =>
  void invoke("js_log", { level, message }).catch(() => {});
// The webview's native context menu belongs to a browser, not an IDE: it offers
// Reload / Inspect Element, or macOS's Look Up / Translate / Search with Google
// over selected text. Suppress it everywhere except real text inputs, where the
// system clipboard menu is genuinely what you want. Components that have their
// own menu (the file tree) call preventDefault themselves and open it.
window.addEventListener(
  "contextmenu",
  (e) => {
    const t = e.target as HTMLElement | null;
    const editable =
      t?.closest("input, textarea, [contenteditable='true'], .monaco-editor, .xterm") != null;
    if (!editable) e.preventDefault();
  },
  { capture: true },
);


// Every http(s) link in the app is followed through links.ts, wherever it
// lives: issue bodies, commit messages, PR descriptions, rendered markdown,
// anything added later. Delegated once here rather than per-view — a webview has
// nowhere to navigate back from, so a link that "works" by replacing the app is
// worse than one that does nothing, and solving it per view is how some get
// forgotten (commit messages had).
window.addEventListener("click", (e) => {
  const anchor = (e.target as HTMLElement | null)?.closest?.("a");
  const href = anchor?.getAttribute("href");
  if (!href) return;
  // Cancel FIRST, for every scheme. Returning early on a non-http href left
  // the webview to navigate it itself — and `javascript:` or `file:` in an
  // issue body or a converted document is then a free script execution or a
  // local read. openLink refuses everything but http(s).
  e.preventDefault();
  // The opposite platform's command key is not a link gesture. In particular,
  // Ctrl-click on macOS is the system's right-click.
  if (e.metaKey || e.ctrlKey) {
    if (!matchesModifierClick(e, "open-external")) return;
    openLink(href, true);
    return;
  }
  openLink(href);
});

window.addEventListener("error", (e) =>
  jsLog("error", `${e.message} @ ${e.filename}:${e.lineno}`),
);
window.addEventListener("unhandledrejection", (e) =>
  jsLog("error", `unhandled rejection: ${e.reason}`),
);
// Warnings and errors written to the console reach the app's error log too
// (errors.log): a failure that only ever reached the console left no trace in
// a release build.
forwardConsole((level, message) => jsLog(level, message));
jsLog("info", "webview booting");
// Replace the prior page's native attachments before any terminal can mount.
// PTY children survive and keep draining into bounded Rust rings; orphaned
// native browser views are closed because their React owners cannot survive a
// page replacement. App reconciles the returned sessions after projects mount.
function StartupMessage({ text }: { text: string }) {
  return (
    <main className="startup-recovery">
      <p role="status">{text}</p>
      <button className="btn" onClick={() => window.location.reload()}>
        Retry now
      </button>
    </main>
  );
}
const appRoot = startupRoot();
appRoot.render(<StartupMessage text="Starting…" />);
const rendererReady = registerRendererWithRetry(ptyRendererRegister, (message) => {
  jsLog("warn", message);
  appRoot.render(<StartupMessage text={message} />);
})
  .then(async (registration) => {
    // Start the renderer's one exit puller as part of the boot handshake. The
    // old event-plugin registration could remain unresolved while a rapid next
    // reload destroyed WebKit, eventually wedging both pages. The IPC fan-out
    // replays any exit that lands before React's consumers subscribe.
    const releaseBootstrapExitPuller = await onPtyExit(() => {});
    releaseBootstrapExitPuller();
    await installEarlyWatchdogHeartbeat();
    stopStartupHeartbeat();
    const selftest = await selftestConfig();
    if (selftest) setSelftestMode(selftest.scenario);
    configureSelftestPtyListenerFailures(selftest?.listenerFailures ?? 0);
    return registration;
  });
// A native panic from a previous run parks a report on disk; flush it now if
// the user is opted in (the backend clears it either way, so it's offered once).

// Wait for the monaco-vscode-api services barrier before mounting — editor and
// model calls queue behind it. If it fails we still mount: the terminal (the
// heart of the app) works without Monaco.
// No StrictMode: its dev-mode double-mount would spawn and kill a real PTY for
// every terminal on each mount, which churns native child processes.
// The terminal engine (our Ghostty build, a 1 MB wasm module) loads alongside.
// Terminals restored at startup mount with the app, so the mount waits for it,
// but never for long: a terminal opened before the engine is ready simply runs
// on xterm.
const terminalEngineReady =
  getSettings().terminalEngine === "ghostty"
    ? preloadTerminalEngine(3000).then((ready) =>
        jsLog(
          "info",
          ready
            ? "terminal engine: ghostty"
            : `terminal engine: xterm (${ghosttyFailure() || "not-loaded"})`,
        ),
      )
    : Promise.resolve();
Promise.all([
  monacoReady
    .then(() => jsLog("info", "monaco services initialized"))
    .catch((err) => jsLog("error", `monaco services failed to initialize: ${err}`)),
  rendererReady,
  terminalEngineReady,
])
  .finally(() => {
    appRoot.render(
      <ErrorBoundary label="ztide">
        <App />
      </ErrorBoundary>,
    );
    jsLog("info", "app mounted");
  });
