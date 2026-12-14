import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  findPathLinks,
  MAX_PROBES,
  pathWindow,
  rowCells,
  windowRange,
  type PathProbe,
  type TerminalCells,
  logicalLine,
  logicalRange,
  rangeTouchesRow,
  terminalUrls,
  createLinkHint,
  opensLink,
  LINK_CHORD,
  terminalFileLinks,
  parseFileUri,
  parseOsc8FileTarget,
} from "./terminalLinks";
import { IS_MAC } from "./platform";

/** A MouseEvent stand-in — only the button and modifier flags are read. */
const click = (mods: Partial<MouseEvent> = {}) =>
  ({
    button: 0,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    clientX: 0,
    clientY: 0,
    ...mods,
  }) as MouseEvent;

/** The follow-link modifier on this platform, and the one it must never be
 *  confused with (on macOS that other one is a right-click). */
const linkMod = IS_MAC ? { metaKey: true } : { ctrlKey: true };
const otherMod = IS_MAC ? { ctrlKey: true } : { metaKey: true };

describe("opensLink", () => {
  it("follows links on both a bare click and the platform's modifier", () => {
    expect(opensLink(click())).toBe(true);
    expect(opensLink(click(linkMod))).toBe(true);
  });

  it("ignores the other platform's modifier", () => {
    expect(opensLink(click(otherMod))).toBe(false);
    expect(opensLink(click({ ...linkMod, ...otherMod }))).toBe(false);
  });

  it("ignores every button but the left one", () => {
    // xterm activates on any mouseup over a link, so right-click used to open
    // the URL *and* the context menu.
    expect(opensLink(click({ ...linkMod, button: 2 }))).toBe(false);
    expect(opensLink(click({ ...linkMod, button: 1 }))).toBe(false);
    expect(opensLink(click({ button: 2 }))).toBe(false);
  });

  it("tolerates Shift and Alt riding along", () => {
    expect(opensLink(click({ ...linkMod, shiftKey: true }))).toBe(true);
    expect(opensLink(click({ ...linkMod, altKey: true }))).toBe(true);
  });

  it("leaves a click that ended a selection alone", () => {
    // Same button, same gesture: a drag across a link ends over the link.
    expect(opensLink(click(), true)).toBe(false);
    // The explicit external-browser gesture remains unambiguous even if older
    // selected text is still present in the terminal.
    expect(opensLink(click(linkMod), true)).toBe(true);
  });
});

describe("terminalFileLinks", () => {
  it("finds a scratch log path inside the displayed shell command", () => {
    const path = "/scratch/relay-android-env/build-fix.log";
    const prefix = "grep -E '^> Task|^BUILD|^e:' ";
    expect(terminalFileLinks(`${prefix}${path} | tail -12; git diff --check`))
      .toEqual([{ path, start: prefix.length, end: prefix.length + path.length, line: undefined }]);
  });

  it("finds a quoted screenshot path containing spaces", () => {
    const path =
      "/var/folders/x/T/TemporaryItems/Screenshot 2026-08-18 at 6.28.15 PM.png";
    expect(terminalFileLinks(`read '${path}'`)).toEqual([
      { path, start: 6, end: 6 + path.length, line: undefined },
    ]);
  });

  it("finds source locations and strips terminal punctuation", () => {
    expect(terminalFileLinks("at /repo/src/main.ts:42:7)."))
      .toEqual([
        {
          path: "/repo/src/main.ts",
          start: 3,
          end: 3 + "/repo/src/main.ts:42:7".length,
          line: 42,
        },
      ]);
  });

  it("does not mistake a web URL for a local path", () => {
    expect(terminalFileLinks("open https://example.com/image.png")).toEqual([]);
  });
});

describe("createLinkHint", () => {
  let host: HTMLDivElement;
  const bubble = () => host.querySelector(".term-link-hint");

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    host.remove();
  });

  it("waits before showing, then explains both destinations", () => {
    const hint = createLinkHint(host);
    hint.show(click());
    expect(bubble()).toBeNull();
    vi.advanceTimersByTime(300);
    expect(bubble()?.textContent).toContain("Open in Canopy");
    expect(bubble()?.textContent).toContain(LINK_CHORD);
    hint.dispose();
  });

  it("labels local paths as files", () => {
    const hint = createLinkHint(host);
    hint.show(click(), "file");
    vi.advanceTimersByTime(300);
    expect(bubble()?.textContent).toContain("Open file in Canopy");
    expect(bubble()?.textContent).not.toContain("browser");
    hint.dispose();
  });

  it("a pointer passing over a link never shows one", () => {
    const hint = createLinkHint(host);
    hint.show(click());
    vi.advanceTimersByTime(100);
    hint.hide();
    vi.advanceTimersByTime(1000);
    expect(bubble()).toBeNull();
    hint.dispose();
  });

  it("leaves nothing behind when the terminal goes away", () => {
    const hint = createLinkHint(host);
    hint.show(click());
    vi.advanceTimersByTime(300);
    expect(bubble()).not.toBeNull();
    hint.dispose();
    expect(bubble()).toBeNull();
  });

  it("shows one bubble however many links the pointer crosses", () => {
    const hint = createLinkHint(host);
    hint.show(click({ clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(300);
    hint.show(click({ clientX: 80, clientY: 40 }));
    vi.advanceTimersByTime(300);
    expect(host.querySelectorAll(".term-link-hint")).toHaveLength(1);
    hint.dispose();
  });
});

describe("paths, as far as the file system says they reach", () => {
  const COLS = 60;
  /** Rows as a terminal holds them: one string per cell, padded to the width.
   *  "✅" is a wide character: its second cell is "". */
  const screen = (rows: (string | { text: string; wrapped: true })[]) => (y: number): TerminalCells | undefined => {
    const row = rows[y];
    if (row === undefined) return undefined;
    const text = typeof row === "string" ? row : row.text;
    const cells: string[] = [];
    for (const ch of text) cells.push(...(ch === "✅" ? [ch, ""] : [ch]));
    while (cells.length < COLS) cells.push(" ");
    return { cells, wrapped: typeof row !== "string" };
  };
  /** A file system holding these files and folders (folders end in "/"). */
  const disk = (entries: string[]) => {
    const asked: string[][] = [];
    const probe = async (paths: string[]) => {
      asked.push(paths);
      const found = new Map<string, { isDir: boolean }>();
      for (const entry of entries) {
        const isDir = entry.endsWith("/");
        for (const form of isDir ? [entry, entry.slice(0, -1)] : [entry]) if (paths.includes(form)) found.set(form, { isDir });
      }
      return found;
    };
    return { probe, asked };
  };
  /** The links touching row `y`, with the text each covers on screen. */
  const linksAt = async (rows: Parameters<typeof screen>[0], y: number, probe: PathProbe) => {
    const read = screen(rows);
    const around = pathWindow(read, y);
    const nextRow = around.at.findIndex((cell) => cell != null && cell.row > y);
    const links = await findPathLinks(around.text, probe, { before: nextRow < 0 ? around.text.length : nextRow });
    return links
      .map((link) => ({ link, range: windowRange(around, link.start, link.end)! }))
      .filter(({ range }) => rangeTouchesRow(range, y + 1))
      .map(({ link, range }) => ({ path: link.path, line: link.line, isDir: link.isDir, range }));
  };

  it("reads a folder with a space in its name to its end, not to the space (the screenshot)", async () => {
    const { probe, asked } = disk(["/Users/me/HandOff/GTM/Store 2026-12/"]);
    const rows = ["  /Users/me/HandOff/GTM/Store 2026-12/; the May files stay."];
    const [link] = await linksAt(rows, 0, probe);
    expect(link).toMatchObject({ path: "/Users/me/HandOff/GTM/Store 2026-12/", isDir: true });
    expect(link.range).toEqual({ start: { x: 3, y: 1 }, end: { x: 38, y: 1 } });
    expect(asked).toHaveLength(1);
  });

  it("joins a path Claude Code wrapped at a space inside it, from either row", async () => {
    // Claude Code's own wrap: the row stops short of the edge, the space is
    // dropped, and the next row is indented under the bullet's text.
    const rows = ["  - The folder /w/HandOff/GTM/Store", "    2026-12/ exists and holds one file.", ""];
    for (const y of [0, 1]) {
      const [link] = await linksAt(rows, y, disk(["/w/HandOff/GTM/Store 2026-12/"]).probe);
      expect(link).toMatchObject({ path: "/w/HandOff/GTM/Store 2026-12/", isDir: true });
      expect(link.range).toEqual({ start: { x: 16, y: 1 }, end: { x: 12, y: 2 } });
    }
  });

  it("keeps spaces, brackets and & in a file name, across a wrap", async () => {
    const file = "/w/Client Work (2026)/Q4 & Wrap-up [final]/notes v2.md";
    const rows = ["  - /w/Client Work (2026)/Q4 & Wrap-up", "    [final]/notes v2.md exists but is 0 bytes."];
    const [link] = await linksAt(rows, 1, disk([file]).probe);
    expect(link).toMatchObject({ path: file, isDir: false });
    expect(link.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 23, y: 2 } });
  });

  it("joins a path broken mid-word at the edge, over three rows", async () => {
    const file = "/w/averyveryverylongdirectorynamethatkeepsgoing/anotherlongsegmentwithoutanyspaces/checklist.md";
    const rows = [
      "  See /w/averyveryverylongdirectorynamethatkeepsgoing/anoth",
      "  erlongsegmentwithoutanyspaces/checklist.md, which lists",
      "  every step.",
    ];
    for (const y of [0, 1]) {
      const [link] = await linksAt(rows, y, disk([file]).probe);
      expect(link?.path).toBe(file);
      expect(link.range.end).toEqual({ x: 44, y: 2 });
    }
  });

  it("joins a row the terminal wrapped cell for cell, as ls and cat print", async () => {
    const file = "/w/reports/a very long report name that runs past the edge.md";
    const rows = ["-rw-r--r-- 1 me staff 0 /w/reports/a very long report name th", { text: "at runs past the edge.md", wrapped: true as const }];
    const [link] = await linksAt(rows, 1, disk([file]).probe);
    expect(link.path).toBe(file);
  });

  it("reads an indented row as a break even when the engine calls it wrapped", async () => {
    // Ghostty flags Claude Code's continuation row as wrapped when the row
    // above ran to the last column; the indent is still not part of the path.
    const file = "/w/averyveryverylongdirectorynamethatkeepsgoingonandonan/x.md";
    const rows = ["  - /w/averyveryverylongdirectorynamethatkeepsgoingonandonan", { text: "    /x.md exists but is 0 bytes.", wrapped: true as const }];
    const [link] = await linksAt(rows, 1, disk([file]).probe);
    expect(link?.path).toBe(file);
  });

  it("does not swallow the sentence after a path", async () => {
    const [link] = await linksAt(["see /tmp/a.md and then read the other notes.txt for more"], 0, disk(["/tmp/a.md"]).probe);
    expect(link.path).toBe("/tmp/a.md");
    expect(link.range.end.x).toBe(13);
  });

  it("reads a :line after a name with spaces, and the link covers it", async () => {
    const [link] = await linksAt(["open /w/My Notes/final draft.md:12 now"], 0, disk(["/w/My Notes/final draft.md"]).probe);
    expect(link).toMatchObject({ path: "/w/My Notes/final draft.md", line: 12 });
    expect(link.range.end.x).toBe(34);
  });

  it("reads shell-escaped spaces and stops at a closing quote", async () => {
    const shot = "/w/Shots/Screen Shot 1.png";
    expect((await linksAt(["open /w/Shots/Screen\\ Shot\\ 1.png"], 0, disk([shot]).probe))[0].path).toBe(shot);
    const [quoted] = await linksAt([`read '${shot}' first`], 0, disk([shot]).probe);
    expect(quoted.path).toBe(shot);
    expect(quoted.range).toEqual({ start: { x: 7, y: 1 }, end: { x: 6 + shot.length, y: 1 } });
  });

  it("puts the underline under the right cells after a wide character", async () => {
    const [link] = await linksAt(["✅ saved /w/out.md"], 0, disk(["/w/out.md"]).probe);
    expect(link.range).toEqual({ start: { x: 10, y: 1 }, end: { x: 18, y: 1 } });
  });

  it("links nothing the file system has not got, not even half of it", async () => {
    expect(await linksAt(["  /Users/me/HandOff/GTM/Store 2026-12/; the May files"], 0, disk([]).probe)).toEqual([]);
  });

  it("falls back to the first word as written when the file system cannot be asked", async () => {
    const broken: PathProbe = async () => {
      throw new Error("no file system");
    };
    const [link] = await linksAt(["at /repo/src/main.ts:42:7). and more"], 0, broken);
    expect(link).toMatchObject({ path: "/repo/src/main.ts", line: 42 });
  });

  it("asks about a bounded number of readings, in one batch", async () => {
    const { probe, asked } = disk([]);
    await linksAt([`see /a/b ${"word ".repeat(40)}`, "  and /c/d more words here", "  /e/f"], 1, probe);
    expect(asked).toHaveLength(1);
    expect(asked[0].length).toBeLessThanOrEqual(MAX_PROBES);
    // The path that starts below this row is not asked about at all.
    expect(asked[0].some((p) => p.startsWith("/e/f"))).toBe(false);
  });

  it("does not take a URL's path for a file", async () => {
    expect(await linksAt(["open https://example.com/image.png"], 0, async () => {
      throw new Error("not asked");
    })).toEqual([]);
  });

  it("resolves home-relative ~/ paths using the probe's expanded path", async () => {
    const raw = "~/.gemini/antigravity-cli/brain/abc/audit.md";
    const resolved = "/Users/me/.gemini/antigravity-cli/brain/abc/audit.md";
    const probe: PathProbe = async (paths) => {
      const found = new Map<string, { isDir: boolean; resolved?: string }>();
      if (paths.includes(raw)) found.set(raw, { isDir: false, resolved });
      return found;
    };
    const [link] = await linksAt([`See ${raw} for details.`], 0, probe);
    expect(link).toMatchObject({ path: resolved, isDir: false });
    expect(link.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 4 + raw.length, y: 1 } });
  });

  it("does not emit unexpanded ~/ paths when the file system cannot be probed", async () => {
    const broken: PathProbe = async () => {
      throw new Error("no file system");
    };
    expect(await linksAt(["See ~/.gemini/audit.md now"], 0, broken)).toEqual([]);
  });
});

describe("parseFileUri", () => {
  it("parses local file:// URIs with percent-encoding and line hashes", () => {
    expect(parseFileUri("file:///Users/me/My%20Notes/plan.md#L12-L34")).toEqual({
      path: "/Users/me/My Notes/plan.md",
      line: 12,
    });
    expect(parseFileUri("file://localhost/Users/me/audit.md#42")).toEqual({
      path: "/Users/me/audit.md",
      line: 42,
    });
    expect(parseFileUri("file:///Users/me/main.ts:19:4")).toEqual({
      path: "/Users/me/main.ts",
      line: 19,
    });
  });

  it("normalizes Windows drive file URIs", () => {
    expect(parseFileUri("file:///C:/Users/me/notes.md#L7")).toEqual({
      path: "C:/Users/me/notes.md",
      line: 7,
    });
  });

  it("rejects non-file schemes and non-local hosts", () => {
    expect(parseFileUri("https://example.com/a.md")).toBeNull();
    expect(parseFileUri("javascript:alert(1)")).toBeNull();
    expect(parseFileUri("file://remote-host/share/secret.txt")).toBeNull();
  });
});

describe("parseOsc8FileTarget", () => {
  it("resolves Codex-style relative OSC 8 targets against POSIX and Windows cwds", () => {
    expect(
      parseOsc8FileTarget("./design/mobile-preview/index.html", "/Users/me/everyapp"),
    ).toEqual({
      path: "/Users/me/everyapp/design/mobile-preview/index.html",
      line: undefined,
    });
    expect(
      parseOsc8FileTarget("../shared/notes.md:14", "/Users/me/everyapp/app"),
    ).toEqual({
      path: "/Users/me/everyapp/shared/notes.md",
      line: 14,
    });
    expect(
      parseOsc8FileTarget(".\\design\\index.html#L7", "C:\\Users\\me\\everyapp"),
    ).toEqual({
      path: "C:/Users/me/everyapp/design/index.html",
      line: 7,
    });
  });

  it("handles file://, bare absolute, Windows drive, and ~/ targets while rejecting unsafe schemes", () => {
    expect(parseOsc8FileTarget("file:///Users/me/a.ts#L5")).toEqual({
      path: "/Users/me/a.ts",
      line: 5,
    });
    expect(parseOsc8FileTarget("~/notes/todo.md:3")).toEqual({
      path: "~/notes/todo.md",
      line: 3,
    });
    expect(parseOsc8FileTarget("C:\\repo\\src\\main.ts:12")).toEqual({
      path: "C:/repo/src/main.ts",
      line: 12,
    });
    expect(parseOsc8FileTarget("https://example.com/a")).toBeNull();
    expect(parseOsc8FileTarget("javascript:alert(1)")).toBeNull();
    expect(parseOsc8FileTarget("ssh://host/repo")).toBeNull();
    expect(parseOsc8FileTarget("file://remote-host/share/secret.txt")).toBeNull();
    expect(parseOsc8FileTarget("./relative.html")).toBeNull();
  });
});

describe("rowCells", () => {
  it("reads xterm's cells, where a wide character's second half has width 0", () => {
    const cells = [["✅", 2], ["", 0], ["", 1], ["/", 1]] as const;
    const row = {
      isWrapped: true,
      translateToString: () => "unused",
      getCell: (x: number) => ({ getChars: () => cells[x][0], getWidth: () => cells[x][1] }),
    };
    expect(rowCells(row, 4)).toEqual({ cells: ["✅", "", " ", "/"], wrapped: true });
  });

  it("reads an engine without a cell API one column at a time", () => {
    const text = ["✅", "", " ", "/"];
    const row = { isWrapped: false, translateToString: (_trim?: boolean, from = 0) => text[from] };
    expect(rowCells(row, 4)).toEqual({ cells: text, wrapped: false });
  });
});

describe("URLs that run onto the next row", () => {
  const COLS = 40;
  const rowsOf = (rows: { text: string; wrapped?: boolean }[]) => (y: number) => {
    const row = rows[y];
    return row ? { text: row.text.padEnd(COLS, " "), wrapped: !!row.wrapped } : undefined;
  };

  it("joins a row the terminal wrapped, keeping every cell", () => {
    const rows = rowsOf([
      { text: "see https://github.com/FluidWorksApp/can" },
      { text: "opy-ide/pull/888 now", wrapped: true },
    ]);
    const line = logicalLine(rows, 1, COLS);
    const [url] = terminalUrls(line.text);
    expect(url.url).toBe("https://github.com/FluidWorksApp/canopy-ide/pull/888");
    const range = logicalRange(line, url.start, url.end);
    expect(range.start.y).toBe(1);
    expect(range.end).toEqual({ x: 16, y: 2 });
  });

  it("joins a URL a program broke at the edge, dropping the indent it added", () => {
    const rows = rowsOf([{ text: "  see https://example.com/a/very/long/pa" }, { text: "  th/to/page now" }]);
    const line = logicalLine(rows, 0, COLS);
    expect(terminalUrls(line.text)[0].url).toBe("https://example.com/a/very/long/path/to/page");
  });

  it("does not join a full row onto a blank one", () => {
    const full = "x".repeat(COLS);
    const rows = rowsOf([{ text: full }, { text: "" }]);
    expect(logicalLine(rows, 0, COLS).text).toBe(full);
  });
});
