import {registerSelectAll} from '../selectAll';
import { pastedImages } from '../spotCompose';
import { MAX_CONTEXT_IMAGE_BYTES, readFileBase64 } from '../fileData';
// One xterm.js terminal bound to one PTY session. Raw bytes pass straight
// through in both directions — no filtering or normalization anywhere.
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useReducer,
  useRef,
  type MouseEvent as ReactMouseEvent,
  useState,
} from "react";
import { DropUploadProgress } from "./DropUploadProgress";
import { dropUploadErrorText, dropUploadReducer } from "../dropUpload";
import "@xterm/xterm/css/xterm.css";
import { createTerminal, type CreatedTerminal, type TerminalStats, type TermLike } from "../terminalEngine";
import { TerminalEngineStats } from "./TerminalEngineStats";
import { openFileLink, openLink } from "../links";

/** Link detection runs on every pointer move over a row. A window's answer is
 *  kept for a few seconds, so moving across it does not ask the file system
 *  again for each step (each ask is a round trip on a remote workspace). */
const pathLinkCache = new Map<string, { at: number; links: Promise<PathLink[]> }>();
/** On another machine the paths are that machine's: ask it, not this Mac. */
const probePaths = (env?: string): PathProbe => async (paths) => {
  const found = env ? await remoteLinkProbe(env, paths) : await ipc.fsLinkProbe(paths);
  return new Map(
    found.map((entry) => [
      entry.path,
      { isDir: entry.is_dir, ...(entry.resolved ? { resolved: entry.resolved } : {}) },
    ]),
  );
};

function cachedPathLinks(text: string, before: number, env?: string) {
  const key = `${env ?? ""}\n${before}\n${text}`;
  const hit = pathLinkCache.get(key);
  if (hit && Date.now() - hit.at < 5000) return hit.links;
  const links = findPathLinks(text, probePaths(env), { before });
  pathLinkCache.set(key, { at: Date.now(), links });
  if (pathLinkCache.size > 200) pathLinkCache.delete(pathLinkCache.keys().next().value as string);
  return links;
}

import { matchesModifierClick } from "../shortcuts";
import * as ipc from "../ipc";
import { holdsInput } from "../tailnetRemote";
import { isRemoteHost } from "../host";
import { liveEnvironments } from "../environments/live";
import { openRemoteFile, remoteLinkProbe } from "../environments/remoteFiles";
import { remoteDiagnostic } from "../remoteExecution/remoteDiagnostic";
import { getSettings, type Settings } from "../settings";
import { terminalTheme } from "../terminalThemes";
import {
  createLinkHint,
  findPathLinks,
  opensLink,
  parseOsc8FileTarget,
  logicalLine,
  logicalRange,
  pathWindow,
  rangeTouchesRow,
  terminalUrls,
  windowRange,
  type PathLink,
  type PathProbe,
  rowCells,
} from "../terminalLinks";
import { matches, matchesChord, resolve } from "../shortcuts";
import { ContextMenu, useContextMenu, type MenuItem } from "./ContextMenu";
import { buildTerminalCard, shareWith } from "../shareCards";
import {
  osc52Copy,
  readClipboardText,
  terminalMenuItems,
  writeClipboardText,
} from "../terminalClipboard";
import { TerminalStreamLedger } from "../terminalStreamLedger";
import { terminalRetentionRegistry } from "../terminalRetention";
import { TerminalCompactionController } from "../terminalCompaction";
import { terminalCompactionProtected } from "../terminalGroups";
import { registerTerminalPressureShedder } from "../rendererPressureRelief";
import { registerTerminalWindowEvents } from "../terminalWindowEvents";
import { terminalKeyBlocked } from "../useEscape";
import { claudeIdeLaunchEnv } from "../claudeIde";
import { remoteRoot } from '../remoteExecution/remoteRoot';

/** Quote a dropped path for the shell, the way iTerm2/Terminal.app do. Paths
 *  that are pure safe chars pass through bare; anything else is single-quoted,
 *  which neutralizes every shell metacharacter except the quote itself. */
const SAFE_PATH = /^[A-Za-z0-9_\-./~+@%:=,]+$/;
const shellQuote = (p: string) =>
  SAFE_PATH.test(p) ? p : `'${p.replaceAll("'", `'\\''`)}'`;

/** Ids announced for spawns that were refused. Real pty ids from Rust are
 *  non-negative, so counting down from -1 can never name a live session. */
let nextSpawnFailureId = -1;

/** The active skin's terminal palette, with the user's accent substituted in
 *  when they set one. Always fully opaque: xterm's DOM renderer paints cell
 *  backgrounds, and a transparent background makes a cleared cell show
 *  whatever was beneath it — which reads as "delete did nothing". */
function themeFor(settings: Settings) {
  return terminalTheme(settings.theme, settings.customAccent);
}

export interface TermHandle {
  clearScrollback: () => void;
  /** Reclaim this terminal's reconstructable renderer state. Hidden terminals
   * compact losslessly; a visible terminal purges scrollback while keeping the
   * live screen and PTY. */
  releaseMemory: () => "compacting" | "purged" | "unavailable";
  hardReset: () => void;
  focus: () => void;
  /** The text currently selected in the terminal, "" when none. */
  getSelection: () => string;
  /** Put text in at the cursor, as a paste — bracketed-paste markers and all,
   *  so zsh and TUIs treat it as pasted rather than typed. Never appends a
   *  carriage return: a clipboard row hands you the text to look at, it does
   *  not run it. */
  paste: (text: string) => void;
  /** The scrollback as plain text, keeping the newest `maxChars`. Plain rather
   *  than ANSI on purpose: this is read back in the task-history pane, not
   *  replayed into a terminal, so escape sequences would only be noise. */
  captureText: (maxChars?: number) => string;
  /** Wait for queued xterm writes before capturing a final process tail. */
  captureTextSettled: (maxChars?: number) => Promise<string>;
}

interface TermProps {
  cwd?: string;
  /** Stable owner persisted with desktop PTY lifetime state for recovery. */
  projectId?: string;
  componentId?: string;
  runCommandId?: string;
  workspacePath?: string;
  /** Per-cell foreground/background correction performed by xterm. Leave at 1
   *  for ordinary shells and CLIs so their authored colours remain untouched;
   *  Codex uses 4.5 to repair its mixed light/dark TUI surfaces. */
  minimumContrastRatio?: number;
  /** Owns keyboard/focus and window-global input events. */
  active: boolean;
  /** The pane is actually onscreen and should consume native output. All panes
   *  in a visible split stream; only one of them is `active`. */
  streaming: boolean;
  /** Typed into the shell right after spawn (e.g. launch an agent CLI). */
  initialCommand?: string;
  /** Optional native handshake that must finish before `initialCommand` can
   * start. Spawned agents use it to bind bridge-owned lineage before their CLI
   * receives a brief and can call tools. */
  beforeInitialCommand?: (ptyId: number) => Promise<void>;
  /** A run tab's one-shot command: the shell is spawned to run it and exit with
   *  its status (native, per-shell), rather than typing it in. Mutually
   *  exclusive with initialCommand. */
  runCommand?: string;
  /** Agent-discovered configured runs bypass the shell entirely. */
  runArgv?: string[];
  /** Stamped onto the child at spawn. A run inside a workspace carries that
   *  workspace's port lease here, which is what lets two checkouts of the same
   *  repo serve at once instead of losing the race for one hard-coded port. */
  env?: [string, string][];
  runId?: string;
  attemptId?: string;
  /** Attach to an already-running PTY (spawned headless from the remote portal)
   *  instead of spawning a fresh one. The tab mirrors that session's live
   *  output and drives its input; closing the tab detaches, it does not kill the
   *  agent (it stays controllable from the phone). */
  attachId?: number;
  killAttachedOnClose?: boolean;
  /** Run on this other machine ("remote:<workspaceId>", connected beforehand by
   *  environments/live.ts) instead of the window's own. Fixed at mount. */
  machine?: string;
  onSpawned: (ptyId: number, name?: string, sessionGeneration?: number) => void;
  onExited: (event: ipc.PtyExit) => void;
  onTitle?: (title: string) => void;
  /** The program in this terminal asked for attention — see the OSC handlers. */
  onNotify?: (message: string) => void;
}

export const Term = forwardRef<TermHandle, TermProps>(function Term(
  {
    cwd,
    projectId,
    componentId,
    runCommandId,
    workspacePath,
    minimumContrastRatio = 1,
    active,
    streaming,
    initialCommand,
    beforeInitialCommand,
    runCommand,
    runArgv,
    env,
    runId,
    attemptId,
    attachId,
    killAttachedOnClose,
    machine,
    onSpawned,
    onExited,
    onTitle,
    onNotify,
  },
  ref,
) {
  // Frozen once: a Term never switches between spawn and attach mid-life, and
  // the mount-once effect closes over it.
  const [dropUpload, dispatchDrop] = useReducer(dropUploadReducer, null);
  const attachIdRef = useRef(attachId);
  const killAttachedOnCloseRef = useRef(killAttachedOnClose);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<TermLike | null>(null);
  const [engineStats, setEngineStats] = useState<TerminalStats | null>(null);
  const mouseModesRef = useRef<CreatedTerminal["mouseModes"] | null>(null);
  const ptyIdRef = useRef<number | null>(null);
  /** Attach/detach the native output viewer as this pane becomes visible/hidden. */
  const streamVisibilityRef = useRef<((visible: boolean) => void) | null>(null);
  /** Repaint + size-sync immediately (no debounce); set by the mount effect. */
  const syncNowRef = useRef<(() => void) | null>(null);
  // Mirrored so the mount-once drop listener can see the current value.
  const activeRef = useRef(active);
  activeRef.current = active;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const onSpawnedRef = useRef(onSpawned);
  onSpawnedRef.current = onSpawned;
  const releaseMemoryRef = useRef<() => "compacting" | "purged" | "unavailable">(
    () => "unavailable",
  );
  const menu = useContextMenu();

  // Copy and paste that never depend on WebKit validating a DOM selection —
  // xterm's selection is not one (see terminalClipboard.ts). Refs only, so the
  // mount-once effect can call the first render's copies safely.
  const copySelection = async () => {
    const term = termRef.current;
    const text = term?.getSelection() ?? "";
    if (!term || !text) return;
    if (!(await writeClipboardText(text))) {
      void ipc.notifyNative("Copy failed", "Canopy could not write to the clipboard.");
    }
    term.focus();
  };
  const pasteClipboard = async () => {
    const text = await readClipboardText();
    const term = termRef.current;
    if (!term || !text) return;
    term.paste(text);
    term.focus();
  };
  const openMenu = (e: ReactMouseEvent) => {
    const term = termRef.current;
    if (!term) return;
    const selected = term.hasSelection() ? term.getSelection() : "";
    // Text to read and copy on the other end — a card never runs anything.
    const sendOutput: MenuItem[] = [
      { separator: true },
      {
        label: "Send output to…",
        hint: "team chat",
        disabled: !selected.trim(),
        onClick: () =>
          shareWith(async () => ({
            kind: "share",
            card: buildTerminalCard(
              runCommand ?? (cwd ? `Terminal in ${cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd}` : "Terminal output"),
              selected,
              runCommand,
            ),
          })),
      },
    ];
    menu.open(
      e,
      [...terminalMenuItems({
        hasSelection: term.hasSelection(),
        mouseTracking: term.modes.mouseTrackingMode !== "none",
        copy: () => void copySelection(),
        paste: () => void pasteClipboard(),
        selectAll: () => {
          term.selectAll();
          term.focus();
        },
        clear: () => {
          term.clear();
          term.focus();
        },
      }), ...sendOutput],
    );
  };

  const captureText = (maxChars = 8000) => {
    const term = termRef.current;
    if (!term) return "";
    // Whichever screen the CLI is actually on. For an inline agent (claude,
    // which micro-tasks prefer) that's the normal buffer and this really is
    // the tail of the run. For a full-TUI agent on the alternate screen there
    // is no scrollback to have: that buffer is one screenful, so what gets
    // stored is the final frame. Deliberately not falling back to
    // `buffer.normal` there — it holds what was on screen *before* the CLI
    // took over, which is the shell prompt, and that is worse than the frame.
    const buf = term.buffer.active;
    const lines: string[] = [];
    // Walk backwards and stop once we have enough: the scrollback is up to
    // `scrollback` rows (5k by default) and a finished task only needs its
    // ending, so reading the whole buffer to throw most of it away would be
    // the expensive way round.
    let chars = 0;
    for (let i = buf.length - 1; i >= 0 && chars < maxChars; i--) {
      // `true` trims trailing whitespace — xterm pads every row to the full
      // terminal width, so without it each line arrives with ~80 spaces.
      const line = buf.getLine(i)?.translateToString(true) ?? "";
      lines.push(line);
      chars += line.length + 1;
    }
    // The tail of an agent's run is typically preceded by a screenful of
    // blank rows; dropping them keeps the stored transcript to what was said.
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.reverse().join("\n").trimStart().slice(-maxChars);
  };

  useImperativeHandle(ref, () => ({
    clearScrollback: () => termRef.current?.clear(),
    releaseMemory: () => releaseMemoryRef.current(),
    hardReset: () => {
      mouseModesRef.current?.reset();
      termRef.current?.reset();
      // \x0c: ask the shell to repaint its prompt after the hard reset
      if (ptyIdRef.current != null) void ipc.ptyWrite(ptyIdRef.current, "\x0c");
    },
    focus: () => termRef.current?.focus(),
    getSelection: () => termRef.current?.getSelection() ?? "",
    paste: (text: string) => {
      const term = termRef.current;
      if (!term || !text) return;
      // Same path the OS-drop and dictation handlers take (see below): xterm's
      // ordered input, wrapped in bracketed-paste markers.
      term.paste(text);
      term.focus();
    },
    captureText,
    captureTextSettled: (maxChars = 8000) => {
      const term = termRef.current;
      const id = ptyIdRef.current;
      // Hidden viewers may have no parsed output. The host retains the final
      // tail after exit; never let a suspended parser block repair forever.
      return new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve(captureText(maxChars)), 1500);
        const finish = (text: string) => { clearTimeout(timer); resolve(text); };
        const parsed = () => {
          if (term) term.write("", () => finish(captureText(maxChars)));
          else finish("");
        };
        if (id == null) parsed();
        else void ipc.ptyOutput(id, maxChars).then((text) => text ? finish(text) : parsed()).catch(parsed);
      });
    },
  }));

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const settings = getSettings();
    // Links must go through the OS, not window.open(): WKWebView has no popup
    // support, so a default handler gets null back from window.open() and the
    // click dies silently. The opener plugin's default scope already allows
    // http/https, which is all the URL matcher produces.
    //
    // Same fixed rule as every other URL: click opens in Canopy and command-click
    // opens the OS browser. Selection gestures still fall through untouched.
    const linkHint = createLinkHint(el);
    // The engine is chosen once, when the tab opens (Settings > Terminal):
    // our Ghostty engine by default, xterm.js when the user picked it or the
    // engine is unavailable. Everything below works the same on either.
    const created = createTerminal({
      engine: settings.terminalEngine,
      webLinks: {
        activate: (event, uri) => {
          if (!opensLink(event, term.hasSelection())) return;
          linkHint.hide();
          // Same route as every other link in the app — a dev server printing
          // its address is the case the in-app browser was built for.
          openLink(uri, matchesModifierClick(event, "open-external"));
        },
        hover: (event) => linkHint.show(event),
        leave: () => linkHint.hide(),
      },
      scrollback: settings.scrollback,
      fontSize: settings.fontSize,
      fontFamily: settings.terminalFontFamily,
      cursorStyle: settings.terminalCursorStyle,
      cursorBlink: settings.terminalCursorBlink,
      macOptionIsMeta: true,
      // A TUI with mouse tracking on (Claude Code, vim, tmux) receives every
      // plain drag, so xterm makes no selection of its own. Off a Mac,
      // Shift-drag already forces one; on a Mac xterm's default leaves NO
      // gesture that does. Option-drag is the iTerm2/Terminal.app convention.
      macOptionClickForcesSelection: true,
      minimumContrastRatio,
      theme: themeFor(settings),
    });
    const { term, fit, serializer, mouseModes } = created;
    setEngineStats(created.stats);
    // Our engine repairs itself and, failing that, the tab carries on with
    // xterm (shared/terminalEngine). This fires only if that failed too.
    const engineFailureSub = created.onEngineFailure(() => {
      el.dataset.engineFailed = "true";
    });
    termRef.current = term;
    mouseModesRef.current = mouseModes;

    // Everything else recolors for free via CSS custom properties when the
    // skin changes; xterm renders its own surface and needs the theme object
    // pushed explicitly. Reassigning .options.theme repaints immediately — no
    // remount, no fresh PTY, the running shell/agent is untouched.
    let deferredTheme = false;
    const onThemeChange = () => {
      if (!streamingRef.current) {
        deferredTheme = true;
        return;
      }
      deferredTheme = false;
      const next = getSettings();
      term.options.theme = themeFor(next);
      // Font and cursor used to apply only to newly opened terminals. That is
      // worse than it sounds: an open terminal kept a grid measured for the
      // OLD font while everything else re-rendered, which is precisely the
      // mismatch above. Apply them here and re-measure.
      const metricsChanged =
        term.options.fontFamily !== next.terminalFontFamily ||
        term.options.fontSize !== next.fontSize;
      term.options.fontFamily = next.terminalFontFamily;
      term.options.fontSize = next.fontSize;
      term.options.cursorStyle = next.terminalCursorStyle;
      term.options.cursorBlink = next.terminalCursorBlink;
      if (metricsChanged) syncNowRef.current?.();
    };
    const openTerminalFile = (filePath: string, line?: number, isDir = false) => {
      if (isDir) {
        if (!machine && !isRemoteHost()) {
          void ipc
            .fsOpenLinkFolder(filePath)
            .catch((error) =>
              console.warn(`[terminal-link] could not open ${filePath}: ${String(error)}`),
            );
        }
        return;
      }
      if (machine) {
        // The file is on that machine: a read-only view through its own file commands.
        openRemoteFile({
          env: machine,
          machine: liveEnvironments.get(machine)?.name ?? "the workspace",
          path: filePath,
          line,
        });
        return;
      }
      const open = () => openFileLink(filePath, line, cwd);
      // A file outside every project folder opens only when Settings →
      // Privacy allows it, and then only that file (native code decides).
      if (getSettings().allowOutsideFileLinks) {
        void ipc.fsGrantLinkFile(filePath).catch(() => {}).then(open);
      } else {
        open();
      }
    };
    // The addon only covers URLs typed out in the text. OSC 8 hyperlinks — the
    // explicit kind agent TUIs (like Antigravity CLI) emit, where the visible
    // text is a label and the URL or file:// URI travels in the escape sequence
    // — are claimed by the engine's OSC link handler before the addon runs.
    // allowNonHttpProtocols lets `file://` and local/relative file links (e.g.
    // Antigravity CLI and Codex CLI) reach activate, where we explicitly allow
    // only `http(s):` and local file targets and drop all else.
    term.options.linkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, uri) => {
        if (!opensLink(event, term.hasSelection())) return;
        linkHint.hide();
        if (/^https?:/i.test(uri)) {
          openLink(uri, matchesModifierClick(event, "open-external"));
          return;
        }
        const parsed = parseOsc8FileTarget(uri, cwd);
        if (!parsed) return;
        void probePaths(machine)([parsed.path])
          .then((found) => {
            const hit = found.get(parsed.path);
            openTerminalFile(hit?.resolved ?? parsed.path, parsed.line, Boolean(hit?.isDir));
          })
          .catch(() => openTerminalFile(parsed.path, parsed.line, false));
      },
      hover: (event, uri) => {
        if (/^https?:\/\//i.test(uri)) linkHint.show(event, "url");
        else if (parseOsc8FileTarget(uri, cwd)) linkHint.show(event, "file");
      },
      leave: () => linkHint.hide(),
    };
    const fileLinkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        // The whole line, not just this row: a path or URL longer than the
        // terminal is wide runs onto the next row, wrapped either by the
        // terminal or by the program itself (Claude Code wraps its own text).
        const buffer = term.buffer.active;
        const line = logicalLine((y) => {
          const row = buffer.getLine(y);
          return row ? { text: row.translateToString(false), wrapped: row.isWrapped } : undefined;
        }, bufferLineNumber - 1, term.cols);
        const text = line.text;
        if (!text.trim()) return callback(undefined);
        // Paths: read from the rows around this one, so a path that started
        // above it or runs on below it is found here too. The file system
        // decides where each one ends (findPathLinks), so the answer arrives
        // a moment later.
        const y = bufferLineNumber - 1;
        const around = pathWindow((r) => {
          const row = buffer.getLine(r);
          return row ? rowCells(row, term.cols) : undefined;
        }, y);
        const nextRow = around.at.findIndex((cell) => cell != null && cell.row > y);
        // A folder opens in Finder, which only this Mac can do.
        const folders = !machine && !isRemoteHost();
        void cachedPathLinks(around.text, nextRow < 0 ? around.text.length : nextRow, machine).then((all) => {
          const files = all
            .filter((file) => folders || !file.isDir)
            .map((file) => ({ file, range: windowRange(around, file.start, file.end) }))
            .filter((entry): entry is { file: PathLink; range: NonNullable<typeof entry.range> } =>
              entry.range != null && rangeTouchesRow(entry.range, bufferLineNumber));
          const urls = terminalUrls(text)
            .map((found) => ({ found, range: logicalRange(line, found.start, found.end) }))
            // A URL on one row is the engine's own; only one that runs on is ours.
            .filter(({ range }) => range.start.y !== range.end.y && rangeTouchesRow(range, bufferLineNumber))
            .map(({ found, range }) => ({
              range,
              text: found.url,
              activate: (event: MouseEvent) => {
                if (!opensLink(event, term.hasSelection())) return;
                linkHint.hide();
                openLink(found.url, matchesModifierClick(event, "open-external"));
              },
              hover: (event: MouseEvent) => linkHint.show(event),
              leave: () => linkHint.hide(),
            }));
          const links = files.map(({ file, range }) => ({
            range,
            text: file.path,
            activate: (event: MouseEvent) => {
              if (!opensLink(event, term.hasSelection())) return;
              linkHint.hide();
              openTerminalFile(file.path, file.line, file.isDir);
            },
            hover: (event: MouseEvent) => linkHint.show(event, file.isDir ? "folder" : "file"),
            leave: () => linkHint.hide(),
          }));
          links.push(...urls);
          try {
            callback(links.length ? links : undefined);
          } catch {
            // The terminal went away while the file system was being asked.
          }
        });
      },
    });
    term.open(el);

    // xterm does not expose trustworthy heap-byte accounting: cell strings,
    // attributes, links and engine overhead are variable. Keep content-free,
    // constant-size aggregate shape metrics instead, so a soak can correlate
    // renderer growth with the number of retained rows/cells without copying
    // the scrollback (which would itself become another retention path).
    const retentionSample = () => ({
      visible: streamingRef.current,
      normalRows: term.buffer.normal.length,
      alternateRows: term.buffer.alternate.length,
      cols: term.cols,
      viewportRows: term.rows,
      configuredScrollbackRows: settings.scrollback,
    });
    const retention = terminalRetentionRegistry.track(retentionSample());
    const updateRetention = () => retention.update(retentionSample());
    const retentionSubs = [
      term.onWriteParsed(() => {
        updateRetention();
      }),
      term.onResize(updateRetention),
      term.buffer.onBufferChange(updateRetention),
    ];
    // React publishes refs during render, before the passive effect below can
    // call show()/hide(). Pressure may arrive in that gap, so compaction asks
    // the current paint/focus truth directly rather than trusting its last
    // effect-delivered state.
    // A remote terminal is never compacted: it stays attached while hidden (see
    // the hide branch below), and emptying the buffer under a live stream would
    // corrupt what arrives next.
    const compactionVisible = () =>
      isRemoteHost() || !!machine || terminalCompactionProtected(activeRef.current, streamingRef.current);
    let compactedViewportY: number | null = null;
    const compaction = new TerminalCompactionController(
      {
        // An empty write is an xterm parser barrier: its callback runs only
        // after every previously accepted PTY chunk has updated the buffer.
        drain: (done) => term.write("", done),
        serialize: () => {
          compactedViewportY = term.buffer.active.viewportY;
          return mouseModes.serialize(serializer, { scrollback: settings.scrollback });
        },
        clearCells: () => {
          mouseModes.reset();
          term.reset();
          term.clear();
          updateRetention();
        },
        restore: (snapshot, done) => {
          // The controller does not resolve show() until this callback, so
          // native replay can never overtake restoration of the older state.
          term.write(snapshot, () => {
            if (compactedViewportY != null) {
              term.scrollToLine(
                Math.min(compactedViewportY, term.buffer.active.baseY),
              );
              compactedViewportY = null;
            }
            updateRetention();
            done();
          });
        },
      },
      {
        isVisible: compactionVisible,
        metrics: {
          attempted: retention.compactionAttempted,
          reserve: retention.reserveCompaction,
          release: retention.releaseCompaction,
          compacted: retention.compacted,
          rejectedTooLarge: retention.compactionRejected,
          rejectedGlobalBudget: retention.compactionBudgetRejected,
          failed: retention.compactionFailed,
          restored: retention.restored,
        },
      },
    );
    const unregisterPressureShedder = registerTerminalPressureShedder(() =>
      !compactionVisible() && compaction.compactNow(),
    );
    releaseMemoryRef.current = () => {
      if (!compactionVisible() && compaction.compactNow()) return "compacting";
      // Compaction deliberately refuses a visible terminal: serializing and
      // immediately restoring it saves nothing. Purge only scrollback there;
      // the viewport and live PTY remain intact.
      if (streamingRef.current) {
        term.clear();
        updateRetention();
        return "purged";
      }
      return "unavailable";
    };

    // No WebGL renderer. @xterm/addon-webgl 0.19.0 corrupts rendering on
    // WKWebView/macOS: a stale texture binding after an atlas page swap makes
    // the GPU sample the wrong page, so xterm's buffer is correct while the
    // screen shows ghosts, stale glyphs or blanked rows. It masquerades as
    // broken keyboard input — a character is deleted but never repaints, so
    // arrow keys look like they destroy the line. See xtermjs/xterm.js#5847
    // (Tauri + WKWebView + Retina — our exact stack) and #5816. Fixed by PR
    // #5883, but that is beta-only: addon-webgl 0.20.0-beta peers on xterm
    // 6.1.0-beta, so taking it means moving the whole core onto betas. Not
    // worth it to speed up a shell prompt — xterm 6's DOM renderer is correct.
    // Deleted rather than made a setting: stored settings win over DEFAULTS, so
    // a `webgl: false` default would silently do nothing for existing users.

    // Natural text editing — on a Mac, the same mapping iTerm2 ships under
    // that name; off it, only the parts that make sense without a Cmd key.
    //
    // xterm.js's defaults are wrong for a Mac shell, and actively destructive.
    // From its own Keyboard.ts, with `modifiers = alt?2 | meta?8`:
    //   Option+Arrow  -> ESC[1;3D / ESC[1;3C
    //   Option/Cmd+Del -> ESC[3;3~ / ESC[3;9~
    //   Cmd+Arrow     -> nothing at all (`if (ev.metaKey) break`), and the
    //                    un-cancelled event then reaches the WebView, which
    //                    applies macOS text editing to xterm's hidden textarea.
    // zsh binds NONE of those CSI forms (`bindkey "^[[1;3D"` => undefined-key).
    // Given one, zle discards the part it matched and SELF-INSERTS the rest, so
    // Option+Left literally types "3D" into your command. Verified against a
    // real login zsh: each sequence below does exactly what its name says.
    //
    // Deliberately absent: Option+Backspace. xterm already sends ESC+DEL for it
    // (case 8), which zsh binds to backward-kill-word — it works, so leave it.
    //
    // These MUST go through term.input(). It feeds xterm's own ordered input
    // path (-> onData -> the single ptyWrite stream), keeping them in sequence
    // with typed characters. Writing to the PTY directly from here opens a
    // second, racing channel: the bytes then land wherever they land, which is
    // how an earlier attempt at this ended up typing "^E^E" into the prompt.
    // Movement widgets plus exactly ONE kill: Cmd+Delete. An earlier version
    // mapped several kill widgets (ESC d, C-k, C-u) and one was mis-keyed —
    // on a Mac the key labelled "delete" reports key="Backspace", while
    // key="Delete" is fn+delete — so a destructive sequence sat armed on a
    // key nobody meant to press, and all of them were removed. Cmd+Delete
    // comes back keyed to the name the key actually reports, verified above.
    // fn+delete ("Delete") stays unmapped on purpose. The sequence is C-u,
    // what iTerm2's natural preset sends for Cmd+Delete; zsh's emacs mode
    // reads it as kill-whole-line (bash: to line start) — the accepted
    // terminal meaning of the chord. Option+Backspace needs no entry: xterm
    // itself sends ESC+DEL, which zsh binds to backward-kill-word.
    //
    // The chords come from the registry, which is what keeps this map from
    // shipping macOS semantics to everyone. The three Cmd-based entries are
    // unbound off a Mac (see shared/shortcuts.json): there is no Command key
    // there — Mod resolves to Ctrl, where Ctrl+Left already means word-jump,
    // and Super belongs to the window manager. Home/End cover line start/end
    // on those platforms natively. The Option ones stay: ESC-b/ESC-f is what
    // readline binds to word movement on every platform.
    const NATURAL_EDITING = (
      [
        ["term-word-left", "\x1bb"], // backward-word
        ["term-word-right", "\x1bf"], // forward-word
        ["term-line-start", "\x01"], // beginning-of-line (C-a)
        ["term-line-end", "\x05"], // end-of-line       (C-e)
        ["term-kill-line", "\x15"], // kill line         (C-u)
      ] as const
    ).flatMap(([id, seq]) => {
      const chord = resolve(id);
      return chord && chord.code ? [{ chord, seq }] : [];
    });
    const releaseSelectAll=registerSelectAll(el,()=>term.selectAll());
    // When the user last gave this terminal input themselves — a key, a
    // click, a paste. Gates OSC 52 (see osc52Copy). Deliberately not onData:
    // xterm also emits that for its own automatic replies to terminal
    // queries, which program output (including replayed output) triggers.
    let lastUserInputAt = Number.NEGATIVE_INFINITY;
    let lastPasteEventAt = 0;
    const noteUserInput = () => {
      lastUserInputAt = performance.now();
    };
    const notePaste = () => {
      lastPasteEventAt += 1;
      noteUserInput();
    };
    el.addEventListener("mousedown", noteUserInput, true);
    el.addEventListener("mouseup", noteUserInput, true);
    el.addEventListener("paste", notePaste, true);
    // WebKit enables Edit > Copy (and the Cmd+C key equivalent that goes
    // through it) only for a DOM selection, or when a `beforecopy` handler
    // cancels. xterm never answers `beforecopy`, so its own copy handler was
    // unreachable from the menu. Cancelling here, only while xterm holds a
    // selection, is what validates the command.
    const onBeforeCopy = (event: Event) => {
      if (term.hasSelection()) event.preventDefault();
    };
    el.addEventListener("beforecopy", onBeforeCopy, true);
    let imagePastePending = false;
    term.attachCustomKeyEventHandler((ev) => {
      // An overlay is open over this terminal: nothing typed goes to the pty.
      // Above all not Escape — to an agent CLI that is "interrupt", and the
      // user pressed it to close the popup, not to stop the agent. The overlay
      // stack normally takes the key before xterm sees it; this is the floor
      // under that, for keys some surface lets through and for focus that
      // stayed in the terminal while a menu was up.
      if (terminalKeyBlocked(ev)) return false;
      if (ev.type !== "keydown") return true;
      // Never touch a key that is mid-composition. Option+letter starts a dead
      // key on a US layout (Option+e = acute), and WebKit then reports a
      // collapsed, length-2 ev.key and stops honouring preventDefault. Bailing
      // lets xterm's own dead-key handling run — it is downstream of this
      // handler, so returning false here would skip it and strand the
      // composition, making the next keypress behave as if Option were held.
      if (ev.isComposing || ev.keyCode === 229) return true;
      noteUserInput();
      // Copy only with a selection: without one the key is the program's
      // (and off a Mac, plain Ctrl+C is SIGINT and never matches this chord).
      if (matches(ev, "term-copy") && term.hasSelection()) {
        ev.preventDefault();
        void copySelection();
        return false;
      }
      // Ctrl+Shift+V off macOS; on a Mac Cmd+V stays the native paste event.
      // The webview may already turn this chord into a native paste event —
      // the better path, since it carries images too — so the default is left
      // alone, and the clipboard is read only when no paste event follows.
      // Returning false keeps xterm from encoding the key as ^V.
      if (matches(ev, "term-paste")) {
        const before = lastPasteEventAt;
        requestAnimationFrame(() => {
          if (!disposed && lastPasteEventAt === before) void pasteClipboard();
        });
        return false;
      }
      if (isRemoteHost() && matchesChord(ev, { code: "KeyV", ctrl: true, meta: false, alt: false, shift: false })) {
        ev.preventDefault();
        if (!imagePastePending) {
          imagePastePending = true;
          void ipc.clipboardImagePng().then(async image => {
            if (disposed) return;
            if (!image) { term.input("\x16"); return; }
            const path = await ipc.spotSaveContextImage(cwd || remoteRoot(), image);
            if (!disposed) term.paste(shellQuote(path) + " ");
          }).catch(error => void ipc.notifyNative("Image paste failed", String(error)))
            .finally(() => { imagePastePending = false; });
        }
        return false;
      }

      // Every modifier flag must agree, so a composed character can never
      // collide with these entries and Option+Cmd+Left matches nothing.
      const hit = NATURAL_EDITING.find(({ chord }) => matchesChord(ev, chord));
      if (!hit) return true;
      ev.preventDefault();
      term.input(hit.seq);
      return false;
    });

    // The pty owns the size; this only proposes one.
    //
    // fit.fit() resizes the grid locally and tells the pty afterwards, which
    // means the two disagree for a moment on every resize — and the shell lays
    // its line out against the pty's winsize, so during that window a redraw
    // wraps at the wrong column and smears. Worse, a terminal mounted in a
    // hidden tab (every inactive tab is display:none) measures nothing:
    // proposeDimensions returns NaN, and `NaN < 10` is false, so the obvious
    // guard doesn't catch it.
    //
    // So: propose -> pty applies and reports back -> resize the grid to that.
    // One authority, and a hidden tab simply proposes nothing.
    // Below this, a measurement is an artifact of being taken mid-layout, not
    // a terminal anyone asked for. Pushing one to the pty makes the child
    // re-wrap its output at that width, and everything it prints before the
    // size is corrected stays shredded in the scrollback forever — the damage
    // outlives the bad measurement, which is why this reads as random
    // corruption rather than a momentarily narrow terminal.
    const MIN_COLS = 20;
    const MIN_ROWS = 4;
    const propose = (): { cols: number; rows: number } | null => {
      const d = fit.proposeDimensions();
      if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return null;
      if (d.cols < MIN_COLS || d.rows < MIN_ROWS) return null;
      return { cols: d.cols, rows: d.rows };
    };
    const applyGeometry = (g: { cols: number; rows: number }) => {
      if (term.cols !== g.cols || term.rows !== g.rows) term.resize(g.cols, g.rows);
    };
    let disposed = false;

    // Becoming visible again needs an explicit repaint. While the tab is
    // display:none the renderer drops its painted cells, and nothing on the
    // way back triggers a redraw by itself: the ResizeObserver path only
    // repaints when the grid size actually *changed*, which on a plain tab
    // switch it didn't. Without this, the buffer stays blank until the
    // program in the terminal happens to emit output (an agent's spinner, a
    // prompt repaint) — the "blank for a second or two" on every switch.
    // Size sync rides along so a resize that happened while hidden is also
    // corrected now rather than on the debounced observer.
    const pushGeometry = (next: { cols: number; rows: number }) => {
      if (ptyIdRef.current == null) {
        applyGeometry(next);
      } else if (next.cols !== term.cols || next.rows !== term.rows) {
        void ipc
          .ptyResize(ptyIdRef.current, next.cols, next.rows)
          .then(geometry => { if(!isRemoteHost() && !machine)applyGeometry(geometry); })
          .catch(() => {});
      }
    };

    // Repaint now, but never resize off a single measurement.
    //
    // Every caller of this runs at a moment when the layout may still be
    // settling — the biggest being a tab switch, where the container flips
    // from display:none and the panel group has not necessarily applied its
    // final widths yet. One frame is not enough to guarantee it has, so the
    // old code could measure a container that was briefly a fraction of its
    // real width, SIGWINCH the running child with it, and shred the output of
    // whatever was mid-command. It self-corrected 50ms later via the observer,
    // which is exactly why it looked intermittent and unreproducible.
    //
    // So: take two measurements a frame apart and only push if they agree. A
    // settling layout disagrees and we defer to the ResizeObserver, which is
    // debounced and measures once things are stable anyway. The repaint — the
    // part a tab switch actually needs, to refill a buffer blanked while
    // hidden — still happens immediately.
    syncNowRef.current = () => {
      term.refresh(0, term.rows - 1);
      const first = propose();
      if (!first) return;
      requestAnimationFrame(() => {
        if (disposed) return;
        const second = propose();
        if (!second) return;
        if (second.cols !== first.cols || second.rows !== first.rows) return;
        pushGeometry(second);
      });
    };

    const initial = propose();
    // Cell size is a function of the font, and a font resolves
    // asynchronously — the first proposeDimensions() above can be measured
    // against a fallback face. If the real font is even slightly wider or
    // narrower, xterm keeps the columns it computed while the glyphs render
    // at a different width, so the shell wraps and redraws against a column
    // the terminal no longer agrees with. That is what "backspace deletes
    // nothing, and the line vanishes when I press right" actually is: the
    // redraw is landing in the wrong place, not the keys failing. Re-measure
    // once the fonts are ready and push the corrected size to the pty.
    void document.fonts?.ready
      .then(() => {
        if (!disposed) syncNowRef.current?.();
      })
      .catch(() => {});

    // The same drift has other routes in: moving the window to a display with
    // a different pixel ratio changes the measured cell size, and waking from
    // sleep can leave a stale measurement behind. xterm does not re-measure on
    // its own, and nothing resizes the container, so the ResizeObserver never
    // fires — the grid quietly stops matching the pty and every mid-line
    // redraw lands in the wrong column until the terminal is recreated.
    // Re-checking when the window regains focus is cheap: syncNow only talks
    // to the pty when the numbers actually differ.
    const onFocus = () => {
      if (activeRef.current) syncNowRef.current?.();
    };
    let unlistenExit: (() => void) | undefined;
    const earlyExits = new Map<number, ipc.PtyExit>();
    let streamGeneration: number | null = null;
    const streamLedger = new TerminalStreamLedger();
    let streamEpoch = 0;
    let streamAttached = false;
    let streamConnecting = false;
    let attachRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let attachFailureCount = 0;
    let hasBound = false;
    let processExited = false;
    let setResizeObservation = (_visible: boolean) => {};

    const writeStream = (chunk: ipc.PtyChunk, epoch = streamEpoch) => {
      const { bytes } = chunk;
      if (disposed) return;
      if (!streamLedger.accept(epoch, streamEpoch, chunk.end)) return;
      el.dataset.streamEnd = String(chunk.end);
      // Remote frames are parser-acknowledged one at a time. Their geometry
      // belongs to these bytes, not to a later HTTP resize response.
      if(chunk.reset){mouseModes.reset();term.reset();}
      if(chunk.cols && chunk.rows)applyGeometry({cols:chunk.cols,rows:chunk.rows});
      // xterm owns the bytes as soon as write() accepts them into its ordered
      // parser queue. Advancing here (rather than in the completion callback)
      // makes a hide/show between enqueue and parse resume after this chunk,
      // instead of replaying and painting it twice.
      if (chunk.gap) {
        term.write("\r\n\x1b[33m[Canopy: earlier terminal output was truncated]\x1b[0m\r\n");
      }
      const parseStartedAt = performance.now();
      term.write(bytes, () => {
        if (epoch !== streamEpoch) return;
        retention.parsedWrite(bytes.length, performance.now() - parseStartedAt);
        if (streamGeneration != null && ptyIdRef.current != null) {
          void ipc.ptyAck(ptyIdRef.current, streamGeneration, bytes.length);
        } else {
          // Spawn/attach can deliver output before its invoke resolves with the
          // generation. Count only after xterm consumed it, then release that
          // exact amount once the stream identity is known.
          streamLedger.addPendingAck(epoch, bytes.length);
        }
      });
    };

    // Once the pty (fresh or attached) is bound: adopt its grid and announce
    // the id. Exit listening is installed before either spawn path, so a
    // command that fails immediately cannot disappear between spawn and listen.
    const bound = (
      id: number,
      geom: { cols: number; rows: number; name?: string; session_generation?: number },
    ) => {
      ptyIdRef.current = id;
      el.dataset.ptyId = String(id);
      applyGeometry(geom);
      if (!hasBound) {
        hasBound = true;
        onSpawnedRef.current(id, geom.name, geom.session_generation);
      }
      const early = earlyExits.get(id);
      if (early) {
        earlyExits.delete(id);
        finishProcess(early);
      }
    };

    const adoptStream = (
      id: number,
      geom: { cols: number; rows: number },
      generation: number,
      epoch: number,
    ) => {
      streamGeneration = generation;
      streamAttached = true;
      el.dataset.streamAttached = "true";
      delete el.dataset.reconnecting;
      bound(id, geom);
      const pending = streamLedger.takePendingAck(epoch);
      if (pending > 0) {
        void ipc.ptyAck(id, generation, pending);
      }
    };

    const detachViewer = () => {
      // An attach invoke can remain unresolved after this pane hides. Drop any
      // early parser acknowledgements now rather than retaining one entry per
      // hide/show epoch until each obsolete invoke eventually settles.
      streamLedger.discard(streamEpoch);
      streamEpoch += 1;
      const id = ptyIdRef.current;
      const generation = streamGeneration;
      streamGeneration = null;
      streamAttached = false;
      el.dataset.streamAttached = "false";
      delete el.dataset.reconnecting;
      streamConnecting = false;
      clearTimeout(attachRetryTimer);
      attachRetryTimer = undefined;
      attachFailureCount = 0;
      if (id != null && generation != null) {
        void ipc.ptyDetachDesktop(id, generation);
      }
    };

    const finishProcess = (event: ipc.PtyExit) => {
      if (processExited) return;
      processExited = true;
      detachViewer();
      if (!hasBound) {
        hasBound = true;
        onSpawnedRef.current(event.id);
      }
      onExitedRef.current(event);
    };

    const attachViewer = async () => {
      const id = ptyIdRef.current;
      if (disposed || processExited || id == null || streamAttached || streamConnecting) return;
      streamConnecting = true;
      if (attachIdRef.current != null) el.dataset.reconnecting = "true";
      const epoch = ++streamEpoch;
      let attachTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const pending = ipc.ptyAttachDesktop(
          id,
          streamLedger.replayAfter(),
          (chunk) => writeStream(chunk, epoch),
        );
        const attached = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            // A remote attach is a ticket request and a socket over the
            // network, not a local call: two seconds timed out on slow links.
            attachTimeout = setTimeout(
              () => reject(new Error("terminal attach timed out")),
              isRemoteHost() || machine ? 15_000 : 2_000,
            );
          }),
        ]).catch((error) => {
          // A native attach can commit even when WebKit loses its invoke
          // response. If that response eventually arrives after our deadline,
          // release only its exact attachment generation; a newer retry is
          // protected by Rust's generation match.
          void pending
            .then((late) => ipc.ptyDetachDesktop(id, late.generation))
            .catch(() => {});
          throw error;
        });
        if (disposed || epoch !== streamEpoch || !streamingRef.current) {
          streamLedger.discard(epoch);
          void ipc.ptyDetachDesktop(id, attached.generation);
          return;
        }
        adoptStream(id, attached, attached.generation, epoch);
        attachFailureCount = 0;
      } catch (err) {
        if (!disposed && epoch === streamEpoch && streamingRef.current) {
          if (isRemoteHost()) remoteDiagnostic("terminal-attach-failed");
          if (/no pty session \d+/.test(String(err))) {
            finishProcess({ id, session_generation: ipc.rendererSessionGeneration(), exit_code: null, requested: false });
            const output = await ipc.ptyOutput(id, 8000);
            if (!disposed) {
              if (output) { mouseModes.reset(); term.reset(); term.write(output); }
              term.writeln("\r\n\x1b[33mThis process has ended. Restart the run to continue.\x1b[0m");
            }
            return;
          }
          attachFailureCount += 1;
          if (attachFailureCount === 1) {
            term.writeln(`\r\n\x1b[33mterminal stream interrupted; reconnecting: ${err}\x1b[0m`);
          }
          // A committed tab is not a receipt for a native stream. Retry this
          // independent boundary forever with a bounded delay: the PTY remains
          // alive and its native ring keeps draining while the bridge recovers.
          // One timer + streamConnecting make the retry resource-bounded.
          const retryMs = Math.min(100 * 2 ** (attachFailureCount - 1), 2_000);
          clearTimeout(attachRetryTimer);
          attachRetryTimer = setTimeout(() => {
            attachRetryTimer = undefined;
            if (!disposed && streamingRef.current) void attachViewer();
          }, retryMs);
        }
      } finally {
        clearTimeout(attachTimeout);
        if (epoch === streamEpoch) streamConnecting = false;
      }
    };

    streamVisibilityRef.current = (visible) => {
      setResizeObservation(visible);
      updateRetention();
      if (visible) {
        if (deferredTheme) onThemeChange();
        term.refresh(0, Math.max(0, term.rows - 1));
        void (async () => {
          await compaction.show();
          if (!disposed && streamingRef.current) await attachViewer();
        })();
      } else {
        linkHint.hide();
        if ("releaseCanvas" in term && typeof term.releaseCanvas === "function") {
          term.releaseCanvas();
        }
        // Hiding a remote terminal used to detach its stream and empty its buffer,
        // and showing it again meant a new ticket, a new socket and a snapshot of
        // up to 683 KiB over the network: a blank pane and "Reconnecting…" every
        // time you switched tab or project. The stream stays open and the contents
        // stay put; output keeps arriving into the buffer while it is out of view.
        // (Local terminals still detach and compact: that is cheap and saves memory.)
        if (isRemoteHost() || machine) return;
        detachViewer();
        compaction.hide();
      }
    };

    const installExitListener = async () => {
      const off = await ipc.onPtyExit((event) => {
        const id = ptyIdRef.current;
        if (id == null) earlyExits.set(event.id, event);
        else if (event.id === id) finishProcess(event);
      });
      if (disposed) {
        off();
        return false;
      }
      unlistenExit = off;
      return true;
    };

    const start = async () => {
      if (attachIdRef.current != null) {
        // Every desktop viewer gets one bounded, generation-scoped stream.
        // Ownership changes only close behaviour: a restored desktop-owned PTY
        // is killed on explicit close; a remote/micro-task viewer detaches.
        //
        // Do not put native listener registration in front of this attach.
        // WebKit can leave a listen invoke unresolved while a renderer is being
        // replaced; the PTY identity and pull stream are already sufficient to
        // resume output, while App owns a renderer-global exit listener too.
        // Waiting here stranded every recovered Term before it could bind.
        const id = attachIdRef.current;
        ptyIdRef.current = id;
        if (streamingRef.current) await attachViewer();
        // Start only after the stream handshake too: invoking listen first can
        // serialize a later attach behind the same wedged WebKit bridge even
        // when this promise is intentionally not awaited.
        void installExitListener().catch(() => {});
        return;
      }

      // A fresh command can exit as soon as it spawns, so keep its listener as
      // the prerequisite and retain the early-exit buffer above.
      if (!(await installExitListener())) return;

      try {
        const spawnEpoch = streamEpoch;
        // Decided at spawn rather than stored on the tab: whether this launch
        // gets a Claude Code IDE server depends on the setting *now*, and a
        // restored tab must not carry a marker from a launch long gone.
        const ideEnv = machine ? [] : claudeIdeLaunchEnv({
          command: initialCommand,
          runCommand,
          root: workspacePath,
          cwd,
        });
        const spawnOpts = {
            // 0 tells Rust to fall back to 80x24; the first resize once the tab is
            // visible corrects it.
            cols: initial?.cols ?? 0,
            rows: initial?.rows ?? 0,
            cwd,
            highWater: settings.ptyHighWater,
            runCommand,
            env: ideEnv.length ? [...(env ?? []), ...ideEnv] : env,
            runId,
            attemptId,
            projectId,
            componentId,
            runCommandId,
            workspacePath,
          };
        const onData = (chunk: ipc.PtyChunk) => {
          // Feed xterm's own write buffer and ack once it has consumed the
          // chunk. The native generation makes a late callback from a prior
          // page harmless.
          writeStream(chunk, spawnEpoch);
        };
        const connected = machine ? liveEnvironments.get(machine) : undefined;
        if (machine && !connected) throw new Error(`${machine} is not connected`);
        const result = connected
          ? await ipc.ptySpawnOnMachine(
              { id: connected.id, host: connected.host, readOnly: connected.readOnly },
              { ...spawnOpts, ...(runArgv?.length ? { argv: runArgv } : {}) },
              onData,
            )
          : runArgv?.length
            ? await ipc.ptySpawnAttachedArgv({ ...spawnOpts, argv: runArgv }, onData)
            : await ipc.ptySpawn(spawnOpts, onData);
        if (disposed) {
          void ipc.ptyKill(result.id);
          return;
        }
        // Adopt whatever the pty opened at, including the 80x24 fallback when
        // we proposed nothing — better a grid that matches the shell than one
        // that looks right and wraps wrong.
        if (result.generation == null) throw new Error("PTY spawned without a stream generation");
        if (spawnEpoch !== streamEpoch || !streamingRef.current) {
          // The pane became hidden while native spawn was in flight. Bind the
          // id for later reattach, but never adopt its now-stale channel.
          bound(result.id, result);
          streamLedger.discard(spawnEpoch);
          void ipc.ptyDetachDesktop(result.id, result.generation);
        } else {
          adoptStream(result.id, result, result.generation, spawnEpoch);
        }
        // A run tab's command was handed to the shell at spawn (runCommand),
        // so it's already executing — only a typed initialCommand needs sending.
        if (initialCommand && !runCommand) {
          await beforeInitialCommand?.(result.id);
          await ipc.ptyWrite(result.id, `${initialCommand}\r`);
        }
      } catch (err) {
        term.writeln(`\r\n\x1b[31mfailed to spawn shell: ${err}\x1b[0m`);
        // A refused spawn produces no pty and therefore no pty:exit, which
        // left run tabs reading as "running" forever (and Build's auto-start
        // dedupe never retrying them). Send the failure down the same
        // spawn->exit path a crashed process takes: announce a pty id no real
        // session can own, then retire it. Interactive tabs stay out — their
        // consumers close the tab on exit, which would take the error text
        // above with it.
        if (disposed || (!runCommand && !runArgv?.length)) return;
        const id = nextSpawnFailureId--;
        onSpawned(id);
        onExitedRef.current({
          id,
          session_generation: ipc.rendererSessionGeneration(),
          exit_code: 127,
          requested: false,
          spawnError: String(err),
        });
      }
    };
    void start();

    const dataSub = term.onData((data) => {
      if (ptyIdRef.current != null && !holdsInput(ptyIdRef.current)) void ipc.ptyWrite(ptyIdRef.current, data);
    });
    const binarySub = term.onBinary((data) => {
      if (ptyIdRef.current != null && !holdsInput(ptyIdRef.current)) void ipc.ptyWriteBinary(ptyIdRef.current, data);
    });
    const titleSub = term.onTitleChange((title) => {
      onTitle?.(title);
      if (ptyIdRef.current != null) void ipc.ptySetTitle(ptyIdRef.current, title);
    });

    // Desktop notifications, straight out of the byte stream.
    //
    // This is how a terminal program says "I need you" — and it costs nothing
    // per agent, because the agent CLIs already emit these. Anything that can
    // write to a tty gets it for free: `printf '\e]9;done\a'` from a shell
    // script raises the same signal claude does. The alternative — teaching the
    // app about each agent's output format — would need per-agent parsing that
    // breaks whenever one of them changes a string.
    //
    // Three spellings of the same idea, none standard:
    //   OSC 9  ;<body>                 iTerm2 / Windows Terminal
    //   OSC 777;notify;<title>;<body>  urxvt, adopted by kitty and others
    //   OSC 99 ;<meta>;<body>          kitty's own, which chunks long bodies
    // Return false so the sequence still reaches the renderer: swallowing it
    // would suppress whatever else a program layers on the same OSC.
    const oscSubs = [
      term.parser.registerOscHandler(9, (data) => {
        const body = data.trim();
        if (body) onNotify?.(body);
        return false;
      }),
      term.parser.registerOscHandler(777, (data) => {
        // notify;<title>;<body> — the body is optional, so fall back to title.
        const parts = data.split(";");
        if (parts[0] !== "notify") return false;
        const body = (parts[2] ?? parts[1] ?? "").trim();
        if (body) onNotify?.(body);
        return false;
      }),
      // OSC 52: a program asking to set the clipboard. For anything running
      // in a remote workspace this is the ONLY route to the clipboard of the
      // computer showing the IDE. Writes only — a `?` query is refused, since
      // answering it would hand the clipboard to whatever program asked — and
      // only shortly after the user's own input. Consumed (true): nothing
      // downstream has a use for the payload.
      term.parser.registerOscHandler(52, (data) => {
        const text = osc52Copy(data, performance.now() - lastUserInputAt);
        if (text) void writeClipboardText(text);
        return true;
      }),
      term.parser.registerOscHandler(99, (data) => {
        // <metadata>:<body>. Kitty splits long bodies across several sequences
        // keyed by an id; we take the payload as-is rather than reassemble --
        // a truncated first chunk is still a usable "look at me".
        const body = data.split(";").slice(1).join(";").trim();
        if (body) onNotify?.(body);
        return false;
      }),
    ];

    // One renderer-global listener set routes native drops, dictation/clipboard
    // insertion, focus and theme events to terminals. This terminal contributes
    // only a small target record; hidden tabs do not each retain four global
    // event closures and a Tauri drag/drop subscription.
    // Capture image paste before xterm forwards it to the remote CLI's X11
    // clipboard. Upload through the same workspace boundary as screenshots.
    const onImagePaste = (event: ClipboardEvent) => {
      const images = pastedImages(event.clipboardData);
      if (!images.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void (async () => {
        for (const image of images) {
          const base64 = await readFileBase64(image, { scope: cwd || "terminal", maxBytes: MAX_CONTEXT_IMAGE_BYTES });
          if (!base64 || disposed) continue;
          const uploaded = await ipc.spotSaveContextImage(cwd || remoteRoot(), base64);
          if (disposed) return;
          term.paste(shellQuote(uploaded) + ' ');
        }
        term.focus();
      })().catch(error => void ipc.notifyNative('Image upload failed', String(error)));
    };
    el.addEventListener('paste', onImagePaste, true);
    const unregisterWindowEvents = registerTerminalWindowEvents({
      active: () => activeRef.current,
      containsPoint: (x, y) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          x >= rect.left &&
          x <= rect.right &&
          y >= rect.top &&
          y <= rect.bottom
        );
      },
      focus: () => onFocus(),
      insertText: (text) => {
        term.paste(text);
        term.focus();
      },
      dropPaths: (paths) => {
        const paste = (ready: string[]) => {
          if (disposed) return;
          term.paste(ready.map(shellQuote).join(" ") + " ");
          term.focus();
        };
        if (machine) {
          // Dropped files are on this Mac; a path to one means nothing on the other
          // machine, and typing it there would point the agent at a different file.
          // Say so rather than paste a path that does not exist.
          const id = `drop-${Date.now().toString(36)}`;
          dispatchDrop({ type: "start", id, totalFiles: paths.length, name: paths[0]?.split(/[\\/]/).pop() });
          dispatchDrop({
            type: "fail",
            id,
            error: `Files on this Mac can't be dropped into a terminal on ${liveEnvironments.get(machine)?.name ?? "another machine"} yet. Put the file in the project there, or open it in a terminal on this Mac.`,
          });
          return;
        }
        if (!cwd && !isRemoteHost()) return paste(paths);
        const remote = isRemoteHost();
        const id = `drop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        let unlisten: (() => void) | undefined;
        let stopped = false;
        const stopListening = () => {
          unlisten?.();
          unlisten = undefined;
        };
        if (remote) {
          // Show the strip now; the upload can take a while before any bytes land.
          dispatchDrop({ type: "start", id, totalFiles: paths.length, name: paths[0]?.split(/[\\/]/).pop() });
          void ipc
            .onDropUploadProgress((event) => {
              if (event.id === id) dispatchDrop({ type: "progress", ...event });
            })
            .then((off) => {
              if (stopped) off();
              else unlisten = off;
            });
        }
        void ipc.spotStageDropImages(cwd || remoteRoot(), paths, remote ? id : undefined).then((ready) => {
          stopped = true;
          stopListening();
          if (remote) dispatchDrop({ type: "done", id });
          paste(ready);
        }).catch((error) => {
          stopped = true;
          stopListening();
          if (!remote) return paste(paths);
          dispatchDrop({ type: "fail", id, error: dropUploadErrorText(error) });
        });
      },
      themeChanged: onThemeChange,
    });

    // Debounced resize: propose, let the pty apply it and SIGWINCH the child,
    // then match the grid to what it confirmed. A hidden tab proposes nothing
    // and is left alone until it is shown, which fires this again.
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        // Already stable by construction: 50ms of quiet since the last size
        // change. The pty may also be gone by now (exited between the observer
        // firing and this call); pushGeometry swallows that.
        const next = propose();
        if (next) pushGeometry(next);
      }, 50);
    });
    let observing = false;
    setResizeObservation = (shouldObserve) => {
      if (shouldObserve === observing) return;
      if (shouldObserve) observer.observe(el);
      else observer.disconnect();
      observing = shouldObserve;
    };
    setResizeObservation(streamingRef.current);

    return () => {
      disposed = true;
      clearTimeout(resizeTimer);
      clearTimeout(attachRetryTimer);
      observer.disconnect();
      unregisterWindowEvents();
      fileLinkProvider.dispose();
      linkHint.dispose();
      dataSub.dispose();
      binarySub.dispose();
      mouseModes.dispose();
      engineFailureSub.dispose();
      mouseModesRef.current = null;
      titleSub.dispose();
      unregisterPressureShedder();
      releaseMemoryRef.current = () => "unavailable";
      compaction.dispose();
      retentionSubs.forEach((s) => s.dispose());
      retention.dispose();
      oscSubs.forEach((s) => s.dispose());
      unlistenExit?.();
      // Attached tabs detach on close — the agent was spawned from the phone and
      // stays alive and controllable there. Only a tab that OWNS its pty kills it.
      if (ptyIdRef.current != null) {
        if (attachIdRef.current == null || killAttachedOnCloseRef.current) {
          void ipc.ptyKill(ptyIdRef.current);
        } else if (streamGeneration != null) {
          void ipc.ptyDetachDesktop(ptyIdRef.current, streamGeneration);
        }
      }
      streamVisibilityRef.current = null;
      syncNowRef.current = null;
      el.removeEventListener('paste', onImagePaste, true);
      el.removeEventListener("mousedown", noteUserInput, true);
      el.removeEventListener("mouseup", noteUserInput, true);
      el.removeEventListener("paste", notePaste, true);
      el.removeEventListener("beforecopy", onBeforeCopy, true);
      releaseSelectAll();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    streamVisibilityRef.current?.(streaming);
    if (!streaming) return;
    // One frame so display:block has landed and the container measures; then
    // repaint the buffer that went blank while the tab was hidden.
    const raf = requestAnimationFrame(() => syncNowRef.current?.());
    return () => cancelAnimationFrame(raf);
  }, [streaming]);

  useEffect(() => {
    if (active) termRef.current?.focus();
  }, [active]);

  // Canopy's own menu, not the webview's: WebKit's Copy validates against the
  // DOM and so is greyed out over xterm's selection.
  return (
    <>
      <div className="term-container" ref={containerRef} onContextMenu={openMenu} />
      <TerminalEngineStats stats={engineStats} />
      {dropUpload && (
        <DropUploadProgress state={dropUpload} onDismiss={() => dispatchDrop({ type: "dismiss" })} />
      )}
      {menu.menu && (
        <ContextMenu
          x={menu.menu.x}
          y={menu.menu.y}
          items={menu.menu.items}
          onClose={menu.close}
        />
      )}
    </>
  );
});
