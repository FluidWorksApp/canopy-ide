// What each agent CLI — each "harness" — can natively do, as far as Canopy has
// actually checked.
//
// The brain (brain.ts) is whichever CLI the person connected; this is the
// ledger of what that brain brings with it. Features like rewind, plan mode or
// an IDE protocol will be surfaced from the harness when it has them and fall
// back to a Canopy-native version when it does not — and that decision is only
// as good as the claim it is made on. So every entry here is evidence, not
// memory: a field is "native" or "partial" only when a dated stamp elsewhere in
// the repo (a structured runner's verification, a registry line marked
// Verified, docs/agent-parity.md) says so, and it names that stamp in `source`.
// Anything not yet checked is "unknown", which is a different statement from
// "none": it means the IDE must not promise the feature, not that the CLI
// lacks it.
//
// The first reader is the Claude Code IDE link (claudeIde.ts), which serves
// `ideProtocol` only where it is native. The ledger exists so the research
// that fills it in has a typed place to land, and so a surface built on it
// cannot quietly assume Claude's shape for every CLI.

/** How far a harness supports one feature.
 *
 *  `native`  — the CLI does it itself, verified.
 *  `partial` — some of it is verified; `note` says which part.
 *  `none`    — verified absent; Canopy must supply the fallback.
 *  `unknown` — not checked. Treated like `none` for promises, but kept distinct
 *              so a fallback is never mistaken for a finding. */
export type HarnessSupport = "native" | "partial" | "none" | "unknown";

/** The features the IDE intends to surface from a harness. One key per thing a
 *  surface would have to decide about, so a single verdict can drive it. */
export type HarnessFeature =
  /** A non-interactive run whose events are read back off a JSON stream —
   *  what Build, repair and every other headless task run on. */
  | "headlessStructuredRun"
  /** Restoring the workspace and conversation to an earlier turn. */
  | "checkpointsRewind"
  /** A live editor protocol (open file, selection, diagnostics) between the
   *  CLI and an IDE. */
  | "ideProtocol"
  /** A read-only planning mode that waits for approval before acting. */
  | "planMode"
  /** Reopening a conversation by id, and branching one into a new session. */
  | "sessionsResumeFork"
  /** Lifecycle hooks Canopy can attach to (session start, tool use, stop). */
  | "hooks"
  /** Delegating work to child agents inside one session. */
  | "subagents"
  /** Summarising a long conversation to keep working inside the window. */
  | "compaction"
  /** Token, cost and model figures Canopy can read for the status tray. */
  | "usageReporting"
  /** An in-place self-updater, as opposed to reinstalling the package. */
  | "selfUpdate"
  /** A hook that can refuse a tool call before it runs — what the Rules
   *  panel's gates are enforced through. */
  | "ruleEnforcement";

export interface HarnessCapability {
  support: HarnessSupport;
  /** What exactly was or wasn't verified, when the verdict alone would
   *  overstate it. */
  note?: string;
  /** Where the evidence lives: a repo path plus the stamp it carries. Required
   *  in spirit for anything but `unknown`. */
  source?: string;
  /** What Canopy layers on top of (or instead of) the native part, when it
   *  owns one — the half of the feature that does not depend on the CLI. */
  canopyLayer?: string;
}

export type HarnessCapabilities = Record<HarnessFeature, HarnessCapability>;

/** Every feature, in a stable order — for iteration and for tests that check
 *  an entry is complete. */
export const HARNESS_FEATURES: readonly HarnessFeature[] = [
  "headlessStructuredRun",
  "checkpointsRewind",
  "ideProtocol",
  "planMode",
  "sessionsResumeFork",
  "hooks",
  "subagents",
  "compaction",
  "usageReporting",
  "selfUpdate",
  "ruleEnforcement",
];

const UNKNOWN: HarnessCapability = { support: "unknown" };

/** A record that claims nothing. What every unresearched CLI gets, including
 *  user-added ones, which by definition nobody here has checked. */
function allUnknown(): HarnessCapabilities {
  return Object.fromEntries(
    HARNESS_FEATURES.map((feature) => [feature, UNKNOWN]),
  ) as HarnessCapabilities;
}

const CLAUDE_RUNNER_STAMP =
  "src/structuredRunners.ts CLAUDE_RUNNER.verification (Claude Code 2.1.310, `claude --help` + live run, 2026-10-26)";

const ACTIVITY_STAMP =
  "src-tauri/src/session_activity.rs header (Claude Code 2.1.311 transcripts on disk, 2026-10-27)";

/** Claude Code, filled only from what the repo has already stamped. */
const CLAUDE_CODE: HarnessCapabilities = {
  ...allUnknown(),
  subagents: {
    support: "native",
    note: "Task/Agent tool calls; background agents report back through task notifications. Read from the transcript, not from hooks.",
    source: ACTIVITY_STAMP,
    canopyLayer: "The subagent tree under each session (SubagentTree.tsx), from session_activity.",
  },
  compaction: {
    support: "native",
    note: "`/compact [instructions]` typed at an idle prompt, or sent as a stream-json user message to `claude -p --resume <id>` (emits system/compact_boundary with pre/post tokens). It always condenses the whole conversation; instructions steer what the summary keeps.",
    source: `${ACTIVITY_STAMP}; live run of /compact over --input-format stream-json --resume, 2026-10-27`,
    canopyLayer: "Context controls on the turn timeline (contextCompaction.ts).",
  },
  checkpointsRewind: {
    support: "partial",
    note: "Files only, and only what Write/Edit/NotebookEdit touched: `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true claude -p --resume <id> --rewind-files <uuid>`, keyed on the replayed prompt's uuid, printed \"Files rewound to state at message <uuid>\" and restored the file; a Bash-created file was left behind. Conversation rewind is interactive-only.",
    source: `${CLAUDE_RUNNER_STAMP}; src-tauri/src/turn_rollback.rs native_rewind`,
    canopyLayer: "Turn snapshots on UserPromptSubmit/Stop into refs/canopy/turns/<session>/<n> (temp index, user's git state untouched), restored after the native rewind to cover Bash, subagent and external edits; scoped by the edit journal on shared checkouts.",
  },
  headlessStructuredRun: {
    support: "native",
    note: "stream-json in and out over a long-lived process (structured tier). No OS-backed workspace boundary: tool flags gate which tools run, not which paths they touch.",
    source: CLAUDE_RUNNER_STAMP,
  },
  planMode: {
    support: "native",
    note: "`--permission-mode plan`.",
    source: `${CLAUDE_RUNNER_STAMP}; flags.planMode`,
  },
  ideProtocol: {
    support: "native",
    note: "Lock file + loopback WebSocket (MCP over `ws`, subprotocol `mcp`): openDiff/close_tab/closeAllDiffTabs, getDiagnostics, selection_changed, at_mentioned. Interactive TUI only — `-p` runs never connect. executeCode's shape is unverified.",
    source: "research_notes/Harness capability parity matrix/claude_ide_protocol_capture.md (Claude Code 2.1.310, wire capture, 2026-10-26)",
  },
  sessionsResumeFork: {
    support: "partial",
    note: "Resume by session id (`--resume`) is verified; forking a session is not.",
    source: "src/projects.ts claude registry entry `resume` (Verified against 2.1.226 --help, 2026-08-09)",
  },
  hooks: {
    support: "native",
    note: "Canopy installs and consumes the full hook set.",
    source: "docs/agent-parity.md, Hook auto-setup: full",
  },
  usageReporting: {
    support: "native",
    note: "Tokens, cost and model from the session transcript.",
    source: "docs/agent-parity.md, Token/cost/model tray: yes",
  },
  selfUpdate: {
    support: "native",
    note: "`claude update`, for both npm and native installs.",
    source: "src/projects.ts claude registry entry `update` (Verified)",
  },
  ruleEnforcement: {
    support: "native",
    note: "PreToolUse hook denies with hookSpecificOutput.permissionDecision \"deny\".",
    source: "src-tauri/src/agents.rs setup_claude_hooks GATE_TOOLS_MATCHER; code.claude.com/docs/en/hooks",
    canopyLayer: "canopy-hook evaluates the approved gates and the always-on irreversible-action check before Bash, edits, reads, fetches and the vault run.",
  },
};

/** The ledger, keyed by agent registry id. Only Claude Code has a full entry:
 *  the other CLIs are being researched, and Codex's runner stamps, for one,
 *  will move in here with that research rather than ahead of it. */
export const HARNESS_CAPABILITIES: Readonly<Record<string, HarnessCapabilities>> = {
  claude: CLAUDE_CODE,
};

const CHECKED = "checked against the vendor docs, 2026-10-27";

/** How the Rules panel's gates reach each CLI, from each vendor's pre-tool
 *  hook contract. Kept apart from the full entries above because it is the
 *  one feature researched for every CLI Canopy installs hooks for; the rest
 *  of their records stay `unknown` until their own research lands. */
export const RULE_ENFORCEMENT: Readonly<Record<string, HarnessCapability>> = {
  codex: {
    support: "native",
    note: "PreToolUse on Bash and apply_patch; the deny shape is Claude's. Run /hooks in Codex once to trust the updated hook file.",
    source: `learn.chatgpt.com/docs/hooks (${CHECKED}); src-tauri/src/agents.rs CODEX_GATE_MATCHER`,
  },
  cursor: {
    support: "native",
    note: "preToolUse on Shell, Write, Read, Delete and MCP tools; denies with permission \"deny\" and tells the agent why.",
    source: `cursor.com/docs/hooks (${CHECKED}); src-tauri/src/agents.rs CURSOR_GATE_MATCHER`,
  },
  grok: {
    support: "native",
    note: "PreToolUse with Claude's tool names; denies with decision \"deny\".",
    source: `docs.x.ai/build/features/hooks (${CHECKED}); grok 1.0.46 embedded docs`,
  },
  kiro: {
    support: "native",
    note: "preToolUse hook on the canopy agent matches every tool; exit code 2 blocks the call and returns the reason to the model.",
    source: "kiro-cli 3.1.0 hook triggers read from the binary; exit-code-2 block per Kiro's hooks docs, not yet exercised against a signed-in session; src-tauri/src/agents.rs setup_kiro_hooks",
  },
  agy: {
    support: "native",
    note: "PreToolUse on run_command, the file writers, view_file, read_file and read_url_content; denies with decision \"deny\", otherwise defers to Antigravity's own permissions.",
    source: `antigravity.google/docs/hooks (${CHECKED}; auto_approve present in the 1.2.14 binary)`,
  },
  opencode: {
    support: "native",
    note: "Canopy's plugin asks before bash, edits, reads and fetches in tool.execute.before, and throws to refuse.",
    source: `opencode.ai/docs/plugins (${CHECKED})`,
  },
  omp: {
    support: "native",
    note: "Canopy's extension answers tool_call with {block, reason}.",
    source: "@oh-my-pi/pi-coding-agent 18.4.10 ToolCallEventResult types",
  },
  amp: {
    support: "native",
    note: "Canopy's plugin answers tool.call with reject-and-continue. Amp's tool names were read from the installed binary.",
    source: "`amp plugins show-docs`; Bash/create_file/edit_file/Read/read_web_page in the amp binary",
  },
  aider: {
    support: "none",
    note: "No hook can stop a tool call. Rules reach Aider as guidance, and Aider asks you before running each shell command unless skip-permissions is on.",
    source: "docs/agent-parity.md Aider: no hooks",
    canopyLayer: "Guidance at session start; Aider's own confirm-before-shell prompt.",
  },
};

/** What this CLI is known to support. Never undefined: an id with no entry
 *  gets a record of `unknown`s, so a caller cannot mistake absence of research
 *  for absence of the feature — or crash on it. */
export function harnessCapabilities(cliId: string): HarnessCapabilities {
  const base = HARNESS_CAPABILITIES[cliId] ?? allUnknown();
  const rules = RULE_ENFORCEMENT[cliId];
  return rules ? { ...base, ruleEnforcement: rules } : base;
}

/** One feature's verdict for one CLI — the question a surface actually asks. */
export function harnessSupport(
  cliId: string,
  feature: HarnessFeature,
): HarnessSupport {
  return harnessCapabilities(cliId)[feature].support;
}

/** How to ask a harness to compact its conversation, where `compaction` is
 *  supported: the command typed at its prompt (or sent as a user message to a
 *  resumed headless run), followed by optional instructions. */
export const HARNESS_COMPACT_COMMAND: Readonly<Record<string, string>> = {
  claude: "/compact",
};

/** The oldest version of a harness Canopy's launches are written for, with
 *  the behaviour that makes it the floor. Separate from the feature ledger:
 *  a floor is a property of the binary, not of any one feature. */
export interface HarnessMinVersion {
  version: string;
  why: string;
  source: string;
}

export const HARNESS_MIN_VERSION: Readonly<Record<string, HarnessMinVersion>> = {
  claude: {
    version: "2.1.302",
    why: "From 2.1.302 `claude -p` starts in Manual permission mode; Canopy names the mode on every launch and assumes that behaviour.",
    source: "research_notes/Harness capability parity matrix/claude_code.md §1 (code.claude.com/docs/en/headless)",
  },
};

/** First x.y.z in a version string — `--version` output such as
 *  "2.1.310 (Claude Code)" included. */
function parseVersion(s: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(s);
  return m ? m.slice(1, 4).map(Number) : null;
}

/** A sentence for the person when the installed harness is older than its
 *  floor; null when it is new enough, has no floor, or the version is
 *  unknown (an unknown version is not evidence of an old one). */
export function harnessVersionWarning(
  cliId: string,
  installed: string | null | undefined,
): string | null {
  const floor = HARNESS_MIN_VERSION[cliId];
  if (!floor || !installed) return null;
  const have = parseVersion(installed);
  const need = parseVersion(floor.version);
  if (!have || !need) return null;
  for (let i = 0; i < 3; i++) {
    if (have[i] > need[i]) return null;
    if (have[i] < need[i]) {
      return `${have.join(".")} is older than ${floor.version}, the oldest version Canopy supports. ${floor.why}`;
    }
  }
  return null;
}

/** Whether Canopy snapshots this CLI's turns for rollback: true exactly when
 *  its ledger entry names a Canopy layer for checkpoints, i.e. its turn-start
 *  and turn-end hooks are wired to the snapshot store. */
export function supportsTurnRollback(cliId: string): boolean {
  return !!harnessCapabilities(cliId).checkpointsRewind.canopyLayer;
}
