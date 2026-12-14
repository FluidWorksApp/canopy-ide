// Terminal links follow the same fixed rule as every other URL in Canopy: a
// plain click opens internally and a command-click opens the OS browser.
import { IS_MAC } from "./platform";
import { commandHeld, format } from "./shortcuts";

/** The chord, spelled the way this platform spells it. */
export const LINK_CHORD = `${format("open-external")}${IS_MAC ? " " : "+"}click`;

/** True when this mouse event is a request to follow the link under it.
 *
 *  Left button only. xterm's Linkifier activates on *any*
 *  mouseup over a link, so without this a right-click — the gesture that opens
 *  the terminal's own context menu — opened the URL as well.
 *
 *  The other platform modifier must be off: on macOS Ctrl+click is a
 *  right-click, and ⌃⌘-click belongs to whatever the OS makes of it.
 *
 *  `hasSelection` is the terminal's own selection state at mouseup. The gesture
 *  that follows a link and the gesture that selects text are the same button,
 *  and the drag ends over the link it started on — so a bare release that
 *  leaves text selected is a selection, not a navigation. A command-click is
 *  unambiguous and still opens externally when old text remains selected. */
export function opensLink(e: MouseEvent, hasSelection = false): boolean {
  if (e.button !== 0) return false;
  // The *other* platform's modifier is never a follow: on
  // macOS Ctrl+click is a right-click, and ⌃⌘-click belongs to the OS.
  if (IS_MAC ? e.ctrlKey : e.metaKey) return false;
  return !hasSelection || commandHeld(e);
}

export interface TerminalFileLink {
  path: string;
  /** Zero-based start and exclusive end columns. */
  start: number;
  end: number;
  line?: number;
}

const withLine = (value: string) => {
  const match = /^(.*?):(\d+)(?::\d+)?$/.exec(value);
  return match
    ? { path: match[1], line: Number(match[2]) }
    : { path: value, line: undefined };
};

/** Find quoted and unquoted absolute paths in one terminal row. */
export function terminalFileLinks(text: string): TerminalFileLink[] {
  const found: TerminalFileLink[] = [];
  const occupied: [number, number][] = [];
  const add = (value: string, start: number, end: number) => {
    const trimmed = value.replace(/[.,;!?)\]}]+$/, "");
    if (!trimmed || occupied.some(([a, b]) => start < b && end > a)) return;
    const at = withLine(trimmed);
    found.push({ ...at, start, end: start + trimmed.length });
    occupied.push([start, end]);
  };

  for (const match of text.matchAll(/(['"])((?:\/|[A-Za-z]:[\\/])[^'"\r\n]+)\1/g)) {
    const start = (match.index ?? 0) + 1;
    add(match[2], start, start + match[2].length);
  }
  for (const match of text.matchAll(
    /(?:^|[\s([{<])((?:\/(?!\/)|[A-Za-z]:[\\/])[^\s'"<>|]*)/g,
  )) {
    const value = match[1];
    const start = (match.index ?? 0) + match[0].length - value.length;
    add(value, start, start + value.length);
  }
  return found.sort((a, b) => a.start - b.start);
}

/** One terminal row as a link scanner needs it: its full text (not trimmed)
 *  and whether the terminal itself wrapped the row above onto it. */
export interface TerminalRow {
  text: string;
  wrapped: boolean;
}

export interface LogicalLine {
  text: string;
  /** Where each row's piece starts in `text`, and in which column on screen.
   *  `hard` marks a piece joined by the guess below rather than by the terminal. */
  pieces: { row: number; offset: number; col: number; hard: boolean }[];
}

/** Rows joined in each direction at most: a link longer than this is not one. */
const MAX_JOINED_ROWS = 12;

/** How the row `y` runs on into the next one, if it does.
 *
 *  "soft": the terminal wrapped it (the row below is marked as wrapped).
 *  "hard": the program drew its own wrapping, as Claude Code and most TUIs do,
 *  so the terminal only sees separate rows. That is guessed from the shape: the
 *  row is filled to the last column with no space at the end, and the next row
 *  has text. A word broken at the edge looks exactly like that; a sentence the
 *  program wrapped at a space does not, because it stops short of the edge. */
function joinKind(row: (y: number) => TerminalRow | undefined, y: number, cols: number): "soft" | "hard" | null {
  const next = row(y + 1);
  if (!next) return null;
  if (next.wrapped) return "soft";
  const current = row(y)?.text.trimEnd() ?? "";
  if (current.length < cols - 1) return null;
  return next.text.trim() ? "hard" : null;
}

/** The whole line row `y` belongs to, so a path or URL that runs past the edge
 *  of the terminal is read in one piece instead of one row at a time. A program
 *  that wraps its own text usually indents what follows, so a hard-joined row
 *  drops its leading spaces and the pieces remember the column they start at. */
export function logicalLine(row: (y: number) => TerminalRow | undefined, y: number, cols: number): LogicalLine {
  let first = y;
  while (first > 0 && y - first < MAX_JOINED_ROWS && joinKind(row, first - 1, cols)) first--;
  let last = y;
  while (last - y < MAX_JOINED_ROWS && joinKind(row, last, cols)) last++;

  let text = "";
  const pieces: LogicalLine["pieces"] = [];
  for (let r = first; r <= last; r++) {
    const raw = row(r)?.text ?? "";
    const hard = r > first && joinKind(row, r - 1, cols) === "hard";
    const col = hard ? raw.length - raw.trimStart().length : 0;
    // A piece followed by a hard join loses its trailing padding; the last
    // piece too. A soft-wrapped row keeps every cell, spaces included.
    const trimEnd = r === last || joinKind(row, r, cols) === "hard";
    let piece = raw.slice(col);
    if (trimEnd) piece = piece.trimEnd();
    pieces.push({ row: r, offset: text.length, col, hard });
    text += piece;
  }
  return { text, pieces };
}

/** The xterm-style range (1-based columns and rows, end inclusive) of the
 *  characters [start, end) of a logical line. */
export function logicalRange(line: LogicalLine, start: number, end: number) {
  const at = (offset: number) => {
    let piece = line.pieces[0];
    for (const p of line.pieces) if (p.offset <= offset) piece = p;
    return { x: piece.col + (offset - piece.offset) + 1, y: piece.row + 1 };
  };
  return { start: at(start), end: at(Math.max(start, end - 1)) };
}

/** Does the range include buffer row `y` (1-based, as link providers count)? */
export function rangeTouchesRow(range: ReturnType<typeof logicalRange>, y: number): boolean {
  return range.start.y <= y && range.end.y >= y;
}

/** URLs written out in the text, for the ones that run onto another row: the
 *  engines find single-row URLs themselves. */
export function terminalUrls(text: string): { url: string; start: number; end: number }[] {
  const out: { url: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(/(?:https?|ftp):\/\/[^\s"'<>`\u0000-\u001f]*[^\s"'<>`\u0000-\u001f.,;:!?)\]}]/gi)) {
    const start = m.index ?? 0;
    out.push({ url: m[0], start, end: start + m[0].length });
  }
  return out;
}

/** One row as the path finder reads it: the text of each cell ("" for the
 *  second half of a wide character, so cells and columns stay in step) and
 *  whether the terminal itself wrapped the row above onto this one. */
export interface TerminalCells {
  cells: string[];
  wrapped: boolean;
}

/** A row's cells for the path finder. xterm's cell API knows a wide
 *  character's second half (width 0); an engine without one answers "" for it. */
export function rowCells(row: { translateToString(trimRight?: boolean, from?: number, to?: number): string; isWrapped: boolean }, cols: number): TerminalCells {
  const cellAt = (row as { getCell?: (x: number) => { getWidth(): number; getChars(): string } | undefined }).getCell?.bind(row);
  const cells: string[] = [];
  for (let col = 0; col < cols; col++) {
    const cell = cellAt?.(col);
    cells.push(cell ? (cell.getWidth() === 0 ? "" : cell.getChars() || " ") : row.translateToString(false, col, col + 1));
  }
  return { cells, wrapped: row.isWrapped };
}

/** The text around a row, joined the way a path can run through it. */
export interface PathWindow {
  text: string;
  /** For each UTF-16 index of `text`: its buffer row and column (0-based), or
   *  null for a row break the program drew itself (see `pathWindow`). */
  at: ({ row: number; col: number } | null)[];
}

/** Rows read on each side of the row under the pointer: a path that starts
 *  above it, or runs on below it, is found from any row it touches. The
 *  Ghostty engine keeps an answer while these rows read the same
 *  (PROVIDED_ROWS in shared/terminalEngine/ghostty/GhosttyTerminal.ts). */
const WINDOW_ROWS = 4;
const ROW_BREAK = "\n";

/** The rows around `y` that a path through `y` could cover, as one string.
 *
 *  A row the terminal wrapped joins the row above cell for cell, unless it
 *  starts with a space. Any other row with text joins through a row break: the program wrapped its own text
 *  (Claude Code and most TUIs do, padding or not padding the row), and from
 *  the cells alone nobody can tell whether it broke a path mid-word, broke it
 *  at a space it then dropped, or ended the sentence there. The path finder
 *  tries each reading and lets the file system decide. The continuation's
 *  indent is not part of anything, so it is left out. A blank row ends it. */
export function pathWindow(row: (y: number) => TerminalCells | undefined, y: number): PathWindow {
  const blank = (r: TerminalCells | undefined) => !r || r.cells.every((c) => c === "" || c === " ");
  let first = y;
  while (first > 0 && y - first < WINDOW_ROWS && !blank(row(first - 1)) && !blank(row(first))) first--;
  let last = y;
  while (last - y < WINDOW_ROWS && !blank(row(last + 1)) && !blank(row(last))) last++;

  let text = "";
  const at: PathWindow["at"] = [];
  const push = (chars: string, r: number, col: number) => {
    for (let i = 0; i < chars.length; i++) at.push({ row: r, col });
    text += chars;
  };
  for (let r = first; r <= last; r++) {
    const current = row(r);
    if (!current) break;
    let col = 0;
    // An indented row is never a plain continuation, even when the terminal
    // says it wrapped: Ghostty marks a TUI's own continuation row as wrapped
    // when the row above was written to its last column, and joining it cell
    // for cell would put the indent inside the path. Read it as a break.
    const soft = current.wrapped && current.cells[0] !== " " && current.cells[0] !== "";
    if (r > first && !soft) {
      // A break drawn by the program: no trailing padding before it, no indent after it.
      const trimmed = text.replace(/ +$/, "");
      at.length = trimmed.length;
      text = trimmed;
      if (text) {
        text += ROW_BREAK;
        at.push(null);
      }
      while (col < current.cells.length && (current.cells[col] === " " || current.cells[col] === "")) col++;
    }
    for (; col < current.cells.length; col++) {
      const chars = current.cells[col];
      if (chars) push(chars, r, col);
    }
  }
  const trimmed = text.replace(/ +$/, "");
  at.length = trimmed.length;
  return { text: trimmed, at };
}

/** A path found in a window, and the file system's word on it. */
export interface PathLink {
  path: string;
  line?: number;
  /** Index range [start, end) of the link in the window's text. */
  start: number;
  end: number;
  isDir: boolean;
}

/** Parse a terminal OSC 8 `file://` URI into an absolute filesystem path plus
 *  an optional 1-based line number (`#L12`, `#L12-L34`, `#12`, or `:12`).
 *  Rejects non-`file:` schemes and non-local hosts (e.g. `file://remote/share`). */
export function parseFileUri(uri: string): { path: string; line?: number } | null {
  if (!/^file:/i.test(uri)) return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host && host !== "localhost" && host !== "127.0.0.1") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  // Windows file URIs arrive as `/C:/Users/...` — drop the leading slash.
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(decoded)) return null;

  let line: number | undefined;
  const hash = parsed.hash.replace(/^#/, "");
  const hashLine = /^L?(\d+)(?:-L?\d+)?$/i.exec(hash);
  if (hashLine) {
    line = Number(hashLine[1]);
  }
  const at = withLine(decoded);
  return {
    path: at.path,
    line: line ?? at.line,
  };
}

function normalizePath(value: string): string {
  const winDrive = /^([A-Za-z]:)[\\/]/.exec(value);
  const slash = value.replace(/\\/g, "/");
  const prefix = winDrive ? `${winDrive[1]}/` : slash.startsWith("/") ? "/" : "";
  const rest = winDrive ? slash.slice(3) : slash.startsWith("/") ? slash.slice(1) : slash;
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(part);
  }
  return prefix + parts.join("/");
}

/** Parse any terminal OSC 8 local file target — `file://` URI, absolute path,
 *  home-relative `~/...`, or relative path (resolved against `cwd`, e.g. Codex
 *  CLI links like `./design/mobile-preview/index.html`) — into a filesystem
 *  path and optional 1-based line number. Rejects web URLs and unsafe schemes. */
export function parseOsc8FileTarget(
  uri: string,
  cwd?: string,
): { path: string; line?: number } | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (/^file:/i.test(trimmed)) return parseFileUri(trimmed);
  // Reject any URI scheme (http:, https:, javascript:, data:, ssh:, etc.),
  // except a single-letter Windows drive prefix like `C:\` or `C:/`.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return null;
  }
  let rawPath = trimmed;
  let line: number | undefined;
  const hashIdx = rawPath.indexOf("#");
  if (hashIdx >= 0) {
    const hash = rawPath.slice(hashIdx + 1);
    rawPath = rawPath.slice(0, hashIdx);
    const hashLine = /^L?(\d+)(?:-L?\d+)?$/i.exec(hash);
    if (hashLine) line = Number(hashLine[1]);
  }
  const at = withLine(rawPath);
  const target = at.path;
  const resolvedLine = line ?? at.line;
  if (!target) return null;

  if (target.startsWith("~/")) {
    return { path: target, line: resolvedLine };
  }
  if (/^(?:\/|[A-Za-z]:[\\/])/.test(target)) {
    return { path: normalizePath(target), line: resolvedLine };
  }
  // Relative path (e.g. `./design/mobile-preview/index.html`, `../a.ts`, `src/a.ts`).
  if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) return null;
  const base = cwd.replace(/[\\/]+$/, "");
  return {
    path: normalizePath(`${base}/${target}`),
    line: resolvedLine,
  };
}

/** Answers which of `paths` exist, and whether each is a folder. Missing paths
 *  are left out. `resolved` carries the expanded absolute path for `~/` links.
 *  Throws when the file system cannot be asked at all. */
export type PathProbe = (
  paths: string[],
) => Promise<Map<string, { isDir: boolean; resolved?: string }>>;

/** Where a path can start: a slash (not two: that is a URL's), a home-relative
 *  `~/`, or a drive letter, at the start of the text or after a space, bracket,
 *  quote or `=`. */
const PATH_START = /(?:^|(?<=[\s([{<'"`=]))(?:\/(?!\/)|~\/|[A-Za-z]:[\\/])/g;
/** Characters that end a sentence or a quote, not a path, when they end the
 *  words read. Each is tried both ways: a folder can be named "Notes (2026)". */
const TRAILING = /[.,;:!?)\]}>'"`\u2026\u3002\uff0c\u3001\uff1b\uff1a\uff01\uff1f]$/;
/** `file.ts:12`, `file.ts:12:3`, `file.ts(12)`, `file.ts(12, 3)`. */
const LINE_SUFFIX = /^(.+?)(?::(\d+)(?::\d+)?|\((\d+)(?:, ?\d+)?\))$/;
/** Words read past the path's first one, and program-drawn row breaks crossed. */
const MAX_WORDS = 10;
const MAX_BREAKS = 2;
const MAX_PATH = 1024;
/** Paths asked about for one window, and for one path in it, at most. */
export const MAX_PROBES = 240;
const MAX_PROBES_PER_PATH = 96;

interface Reading {
  /** The path as read, breaks resolved. */
  value: string;
  /** Where it ends in the window's text (exclusive). */
  end: number;
}

/** Every way the text from `start` can be read as a path: one more word at a
 *  time, each row break read both as nothing (a word broken at the edge) and
 *  as the space the program dropped there. */
function readings(text: string, start: number): Reading[] {
  const out: Reading[] = [];
  const word = /[^ \n]+/y;
  word.lastIndex = start;
  const firstWord = word.exec(text);
  if (!firstWord) return out;
  let current: Reading[] = [{ value: firstWord[0], end: start + firstWord[0].length }];
  out.push(...current);
  let index = current[0].end;
  let breaks = 0;
  for (let words = 0; words < MAX_WORDS && index < text.length; words++) {
    const gap = /[ \n]+/y;
    gap.lastIndex = index;
    const sep = gap.exec(text)?.[0] ?? "";
    if (!sep) break;
    word.lastIndex = index + sep.length;
    const next = word.exec(text);
    if (!next) break;
    const crossing = sep.includes(ROW_BREAK);
    if (crossing && ++breaks > MAX_BREAKS) break;
    const joins = crossing ? ["", " "] : [sep];
    const end = index + sep.length + next[0].length;
    current = current.flatMap((r) => joins.map((join) => ({ value: r.value + join + next[0], end })));
    if (current.some((r) => r.value.length > MAX_PATH)) break;
    out.push(...current);
    index = end;
  }
  return out;
}

interface Candidate {
  path: string;
  line?: number;
  end: number;
}

/** The paths one reading can stand for: as written, without what looks like
 *  closing punctuation, and without a `:line` suffix (kept as the line). */
function candidates(reading: Reading): Candidate[] {
  const out: Candidate[] = [];
  let value = reading.value;
  let end = reading.end;
  for (;;) {
    // A shell-escaped space or bracket is the plain character in the file name.
    const path = value.replace(/\\([ ()[\]&'])/g, "$1");
    out.push({ path, end });
    const suffix = LINE_SUFFIX.exec(path);
    if (suffix) out.push({ path: suffix[1], line: Number(suffix[2] ?? suffix[3]), end });
    if (!TRAILING.test(value) || value.length < 2) break;
    value = value.slice(0, -1);
    end -= 1;
    if (/[ \n]$/.test(value)) break;
  }
  return out;
}

/** Paths in the window, each as far as the file system says it reaches.
 *
 *  This is iTerm2's rule (Semantic History): read on from where a path starts,
 *  try every reading against the file system, keep the longest that exists.
 *  Shape alone cannot tell "…/Store 2026-12/;" from "…/Store, 2026" or a path
 *  a program broke at the edge from two words it wrapped there; the file
 *  system can, in one batched question per window. A path nothing on disk
 *  matches is not a link, since a click on it would open nothing.
 *
 *  If the probe cannot run at all, each path falls back to its first word,
 *  as typed. */
export async function findPathLinks(text: string, probe: PathProbe, { before = text.length } = {}): Promise<PathLink[]> {
  // Only paths that start before `before` matter (the caller's row ends there);
  // each one gets its own share of the questions, nearest readings first.
  const starts = [...text.matchAll(PATH_START)].map((m) => m.index ?? 0).filter((start) => start < before);
  const perStart = starts.map((start) => {
    const all = readings(text, start).flatMap(candidates);
    return { start, all, first: all.filter((c) => c.end <= (all[0]?.end ?? 0)) };
  });
  const asked = new Set<string>();
  for (const { all } of perStart) {
    let mine = 0;
    for (const c of all) {
      if (asked.size >= MAX_PROBES || mine >= MAX_PROBES_PER_PATH) break;
      if (!asked.has(c.path)) {
        asked.add(c.path);
        mine++;
      }
    }
  }
  let found: Map<string, { isDir: boolean; resolved?: string }> | null;
  try {
    found = await probe([...asked]);
  } catch {
    found = null;
  }
  const links: PathLink[] = [];
  let taken = 0;
  for (const { start, all, first } of perStart) {
    if (start < taken) continue;
    let best: (Candidate & { isDir: boolean }) | null = null;
    if (!found) {
      // The file system could not be asked: the first word as written, less
      // closing punctuation, as links were found before the file system was.
      const plain = first[first.length - 1];
      if (plain && !plain.path.startsWith("~/")) best = { ...plain, isDir: false };
    } else {
      for (const c of all) {
        const hit = found.get(c.path);
        if (!hit || (best && c.end <= best.end)) continue;
        // A folder never carries a line number.
        if (hit.isDir && c.line !== undefined) continue;
        best = { ...c, path: hit.resolved ?? c.path, isDir: hit.isDir };
      }
    }
    if (!best) continue;
    links.push({ path: best.path, line: best.line, start, end: best.end, isDir: best.isDir });
    taken = best.end;
  }
  return links;
}

/** The xterm-style range (1-based, end inclusive) of [start, end) in a window. */
export function windowRange(window: PathWindow, start: number, end: number) {
  const first = window.at[start];
  let last = end - 1;
  while (last > start && !window.at[last]) last--;
  const final = window.at[last] ?? first;
  if (!first || !final) return null;
  return { start: { x: first.col + 1, y: first.row + 1 }, end: { x: final.col + 1, y: final.row + 1 } };
}

/** The bubble that appears while the pointer rests on a link. xterm underlines
 *  a hovered link whether or not the modifier is down, and an underline that
 *  does nothing when clicked reads as a broken link rather than a guarded one —
 *  so under "modifier" the affordance ships with its instruction. Under "click"
 *  the click does what the underline promises, and there is no chord to name. */
export interface LinkHint {
  /** Pointer entered a link; `e` places the bubble. */
  show(e: MouseEvent, kind?: "url" | "file" | "folder"): void;
  hide(): void;
  dispose(): void;
}

/** Long enough that dragging the pointer across output doesn't strobe, short
 *  enough to arrive before the user has decided the link is dead. */
const SHOW_DELAY_MS = 300;
/** Gap between pointer and bubble, and the bubble's margin from the edges. */
const OFFSET = 10;
const MARGIN = 4;

/** Plain DOM rather than the React `<Tooltip>`: xterm hands hover and leave to
 *  us as imperative callbacks on a surface React does not render into. `host`
 *  must be a positioned element — the terminal's own container. */
export function createLinkHint(host: HTMLElement): LinkHint {
  let el: HTMLDivElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hide = () => {
    clearTimeout(timer);
    timer = undefined;
    el?.remove();
    el = null;
  };

  const place = (node: HTMLDivElement, e: MouseEvent) => {
    const r = host.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    const maxLeft = Math.max(MARGIN, host.clientWidth - w - MARGIN);
    node.style.left = `${Math.min(maxLeft, Math.max(MARGIN, x - w / 2))}px`;
    // Above the pointer, unless the link is near the top — then below it, so
    // the bubble never covers the thing it is describing.
    const above = y - h - OFFSET;
    node.style.top = `${above >= MARGIN ? above : y + OFFSET * 2}px`;
  };

  return {
    show(e, kind = "url") {
      clearTimeout(timer);
      // The event is pooled by nobody here, but it does not survive the delay
      // in any useful sense — read the coordinates now.
      const at = { clientX: e.clientX, clientY: e.clientY } as MouseEvent;
      timer = setTimeout(() => {
        timer = undefined;
        if (!el) {
          el = host.ownerDocument.createElement("div");
          el.className = "term-link-hint";
          const label = host.ownerDocument.createElement("span");
          label.className = "term-link-hint-label";
          const chip = host.ownerDocument.createElement("span");
          chip.className = "term-link-hint-chord";
          el.append(label);
          el.append(chip);
          host.append(el);
        }
        const label = el.querySelector<HTMLElement>(".term-link-hint-label");
        const chip = el.querySelector<HTMLElement>(".term-link-hint-chord");
        if (label)
          label.textContent = kind === "folder" ? `Open folder in ${IS_MAC ? "Finder" : "the file manager"}` : kind === "file" ? "Open file in Canopy" : "Open in Canopy";
        if (chip) {
          chip.textContent = kind === "url" ? `${LINK_CHORD} for browser` : "";
          chip.hidden = kind !== "url";
        }
        place(el, at);
      }, SHOW_DELAY_MS);
    },
    hide,
    dispose: hide,
  };
}
