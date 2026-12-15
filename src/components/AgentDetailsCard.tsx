// A small frosted card at the top right of an agent's terminal: where it runs,
// its branch and PR, what it changed, who else is helping, and its task list.
// Shaped after T3 Code's thread details card (an inline card with accordion
// rows), replacing the vertical "Workspace" handle. The full workspace (files,
// diffs, commits) is one row away, so nothing is lost by opening less often.
//
// It only reads: the digest the hook wrote, `git status`, and the PR list. The
// task actions send the agent a message, exactly as typing it would.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { runCommitPushPr } from "../commitPushPrIpc";
import { draftPrWithBrain, type BrainPrDraft } from "../prDraftBrain";
import * as ipc from "../ipc";
import { PROVENANCE_WRITTEN_EVENT, prIdentity } from "../provenance";
import { offersAutoMerge } from "../prMergeAuto";
import { AGENT_CLIS, agentCliFor, canonicalAgentCliId } from "../projects";
import { DEFAULT_AGENT_CLI_ID } from "../../shared/agentCliIdentity";
import { prConflictContext, prFixChecksContext } from "../prs";
import { openInOsBrowser } from "../links";
import { activeWorkspace } from "../remoteExecution/workspace";
import {
  completePrompt,
  focusPrompt,
  subAgentPrompt,
  normalizeTasks,
  withRequests,
  summarizeTasks,
  taskHeadline,
  type AgentTask,
} from "../agentTasks";
import {
  fmtSpan,
  readSubagentConversation,
  subagentSpan,
  useSessionActivity,
  type ActivityKey,
} from "../sessionActivity";
import { fmtTokens } from "../format";
import { liveEnvironments } from "../environments/live";
import { openRemoteFile } from "../environments/remoteFiles";
import { collectAssets, previewAssets, type Asset } from "../agentAssets";
import { useWorkingCheckout } from "../agentCheckout";
import { AssetPreview } from "./AssetPreview";
import { requestTasksFor, subscribeRequestTasks } from "../requestTasks";
import { WaitingOnYou } from "./WaitingOnYou";
import { openAsksFor, subscribeAsks } from "../waitingOnYou";
import { AgentIcon, GitBranchIcon, TasksIcon } from "./icons";
import type { LineageThread } from "../agentHierarchy";
import type { Life } from "../../shared/agentLife";

const COLLAPSED_KEY = "canopy:agentCard:collapsed";
const DOCKED_KEY = "canopy:agentCard:docked";
const TASKS_OPEN_KEY = "canopy:agentCard:tasksOpen";
const PR_TTL_MS = 60_000;

const prCache = new Map<string, { at: number; prs: ipc.PrInfo[] }>();
/** `gh` missing or failing is remembered for a while too, so a card does not
 *  re-run it on every branch change. */
const prFailures = new Map<string, number>();
const PR_FAILURE_TTL_MS = 5 * 60_000;

/** PRs per repo, shared by every card and refreshed at most once a minute: the
 *  card mounts and unmounts as tabs change, and `gh` is not free. */
async function prsFor(repo: string): Promise<ipc.PrInfo[]> {
  const hit = prCache.get(repo);
  if (hit && Date.now() - hit.at < PR_TTL_MS) return hit.prs;
  const failedAt = prFailures.get(repo);
  if (failedAt && Date.now() - failedAt < PR_FAILURE_TTL_MS) return [];
  try {
    const prs = await ipc.ghPrList(repo);
    prFailures.delete(repo);
    prCache.set(repo, { at: Date.now(), prs });
    return prs;
  } catch (error) {
    prFailures.set(repo, Date.now());
    throw error;
  }
}

/** Docked is the default: a card floating over the terminal hides its text. */
function readDocked(): boolean {
  try {
    return localStorage.getItem(DOCKED_KEY) !== "0";
  } catch {
    return true;
  }
}

/** Whether the task list is open. The card remounts when the terminal tab or
 *  the workspace drawer changes, and a plain `useState(false)` closed the list
 *  each time, so a list you opened vanished after your next request. */
function readTasksOpen(): boolean {
  try {
    return localStorage.getItem(TASKS_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

const METHOD_KEY = "canopy.prMergeMethod";
const METHOD_LABEL = {
  squash: "Squash & merge",
  merge: "Merge commit",
  rebase: "Rebase & merge",
} as const;
function readMergeMethod(): "squash" | "merge" | "rebase" {
  try {
    const v = localStorage.getItem(METHOD_KEY);
    if (v === "squash" || v === "merge" || v === "rebase") return v;
  } catch {
    /* default */
  }
  return "squash";
}
const DEFAULT_BRANCHES = new Set(["main", "master", "develop"]);
/** "fix/hub-prefetch-scrcpy" becomes "Fix hub prefetch scrcpy". */
/** Longest "Raise PR" waits for the brain's draft before using the offline text. */
const DRAFT_WAIT_MS = 8000;

export function titleFromBranch(branch: string): string {
  const text = branch
    .replace(/^[^/]+\//, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return text ? text[0].toUpperCase() + text.slice(1) : branch;
}

export function prStatusLabel(pr: ipc.PrInfo): string {
  const state = pr.state.toUpperCase();
  if (state === "MERGED") return "Merged";
  if (state === "CLOSED") return "Closed";
  if (pr.draft) return "Draft";
  if (pr.checks === "FAIL") return "Checks failing";
  if (pr.mergeable === "CONFLICTING") return "Conflicts";
  if (pr.review_decision === "APPROVED") return "Approved";
  return "Ready";
}

/** Ticks once a second while something is running, so an age keeps counting. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [live]);
  return now;
}

/** Elapsed runtime in ms for a Lineage thread; accepts either epoch seconds or
 *  epoch milliseconds so callers using either unit format accurately. */
function threadElapsedMs(startedAt: number | undefined, now: number): number | null {
  if (startedAt == null || !Number.isFinite(startedAt)) return null;
  const startedMs = startedAt < 1e12 ? startedAt * 1000 : startedAt;
  return Math.max(0, now - startedMs);
}

const MAX_PREVIOUS = 30;

type CheckRun = NonNullable<ipc.PrInfo["check_runs"]>[number];
const CHECK_ORDER: Record<CheckRun["state"], number> = {
  failed: 0,
  running: 1,
  queued: 2,
  passed: 3,
};
const CHECK_WORD: Record<CheckRun["state"], string> = {
  failed: "Failed",
  running: "Running",
  queued: "Queued",
  passed: "Passed",
};

/** The PR's checks as one dot (red failing, pulsing orange running, green
 *  passed). Hover or focus opens every check with its own dot; passed ones
 *  fold into one row so a long list stays short. Drawn in a portal: the card's
 *  blur would otherwise clip it. */
function ChecksBadge({ pr }: { pr: ipc.PrInfo }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [showPassed, setShowPassed] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  const runs = [...(pr.check_runs ?? [])].sort(
    (a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state],
  );
  const open = runs.filter((c) => c.state !== "passed");
  const passed = runs.length - open.length;
  const overall =
    pr.checks === "FAIL" ? "failed" : pr.checks === "PENDING" ? "running" : "passed";
  const count = runs.length ? `${passed}/${runs.length}` : "";
  const label = runs.length
    ? `${passed} of ${runs.length} checks passed`
    : pr.checks_summary || `Checks ${CHECK_WORD[overall].toLowerCase()}`;
  const show = (el: HTMLElement) => {
    window.clearTimeout(closeTimer.current);
    setAnchor(el.getBoundingClientRect());
  };
  const keep = () => window.clearTimeout(closeTimer.current);
  const hide = () => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      setAnchor(null);
      setShowPassed(false);
    }, 150);
  };
  const row = (c: CheckRun, i: number) => (
    <li key={`${i}:${c.name}`} title={CHECK_WORD[c.state]}>
      <span className={`agent-card-dot agent-card-dot-${c.state}`} aria-hidden="true" />
      <span className="agent-card-ellipsis">{c.name}</span>
      <span className="agent-card-sr">{CHECK_WORD[c.state]}</span>
    </li>
  );
  return (
    <span
      className="agent-card-checks-anchor"
      onMouseEnter={(e) => show(e.currentTarget)}
      onMouseLeave={hide}
    >
      <button
        type="button"
        className="agent-card-checks-btn"
        aria-label={label}
        aria-expanded={!!anchor}
        onFocus={(e) => show(e.currentTarget)}
        onBlur={hide}
        onKeyDown={(e) => e.key === "Escape" && setAnchor(null)}
      >
        <span className={`agent-card-dot agent-card-dot-${overall}`} aria-hidden="true" />
        {count && <span className="agent-card-checks-count">{count}</span>}
      </button>
      {anchor &&
        createPortal(
          <div
            className="agent-card-checks-pop"
            role="tooltip"
            onMouseEnter={keep}
            onMouseLeave={hide}
            style={{
              top: Math.min(anchor.bottom + 4, window.innerHeight - 120),
              right: Math.max(8, window.innerWidth - anchor.right),
            }}
          >
            <div className="agent-card-checks-pop-head">{label}</div>
            {runs.length > 0 && (
              <ul aria-label="Checks">
                {open.map(row)}
                {passed > 0 &&
                  (showPassed ? (
                    runs.filter((c) => c.state === "passed").map(row)
                  ) : (
                    <li>
                      <button
                        type="button"
                        className="agent-card-checks-more"
                        onClick={() => setShowPassed(true)}
                      >
                        <span className="agent-card-dot agent-card-dot-passed" aria-hidden="true" />
                        <span>{passed} passed</span>
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}

/** Best-effort CLI brand id from a thread's subtitle via the CLI manifest. */
function inferAgentId(subtitle?: string): string | null {
  if (!subtitle) return null;
  const s = subtitle.toLowerCase();
  for (const cli of AGENT_CLIS) {
    const terms = [cli.id, cli.name, cli.bin, ...(cli.aliases ?? [])];
    if (terms.some((term) => term && s.includes(term.toLowerCase()))) return cli.id;
  }
  return null;
}

/** Normalize agent aliases for AgentIcon brand lookup via the CLI manifest. */
function brandIdFor(agent: string): string {
  const lower = agent.trim().toLowerCase();
  return canonicalAgentCliId(lower) ?? (lower || DEFAULT_AGENT_CLI_ID);
}

/** Spacious live conversation viewer for an in-CLI subagent (Claude Code, etc.),
 *  reading `subagents/agent-<id>.jsonl` and polling every 2.5s while running. */
function SubagentConversationDialog({
  subagent,
  agent,
  activityKey,
  now,
  onClose,
}: {
  subagent: ipc.SubagentRun;
  agent: string;
  activityKey: ActivityKey | null;
  now: number;
  onClose: () => void;
}) {
  const [conv, setConv] = useState<ipc.SubagentConversation | null>(null);
  const [loading, setLoading] = useState(Boolean(subagent.agent_id && activityKey));
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (!activityKey || !subagent.agent_id) {
      setConv(null);
      setLoading(false);
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (initial: boolean) => {
      if (initial) setLoading(true);
      const next = await readSubagentConversation(activityKey, subagent.agent_id!);
      if (!alive) return;
      setConv(next);
      setLoading(false);
      if (subagent.status === "running") {
        timer = setTimeout(() => void poll(false), 2500);
      }
    };
    void poll(true);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [
    activityKey?.agent,
    activityKey?.sessionId,
    activityKey?.cwd,
    activityKey?.profile,
    activityKey?.env,
    subagent.agent_id,
    subagent.status,
  ]);

  const span = subagentSpan(subagent, now);
  const model = conv?.model ?? subagent.model ?? null;
  const messages = conv?.messages ?? [];
  const hasUserPrompt = messages.some((m) => m.role === "user" && m.text.trim().length > 0);
  const lastAssistantText = [...messages].reverse().find((m) => m.role === "assistant" && m.text)?.text ?? "";
  const showFallbackResult =
    Boolean(subagent.result?.trim()) &&
    (!lastAssistantText || !lastAssistantText.includes(subagent.result!.trim().slice(0, 60)));

  return createPortal(
    <div
      className="subagent-conv-scrim"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="subagent-conv-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`${subagent.description || "Sub-agent"} conversation`}
      >
        <header className="subagent-conv-head">
          <div className="subagent-conv-title-row">
            <span className={`agent-card-sub-icon agent-card-sub-${subagent.status}`}>
              <AgentIcon id={brandIdFor(agent)} size={15} />
              <span className="agent-card-sub-dot" aria-hidden="true" />
            </span>
            <div className="subagent-conv-titles">
              <h3>{subagent.description || "(no description)"}</h3>
              <div className="subagent-conv-meta">
                <span className={`subagent-conv-status is-${subagent.status}`}>
                  {subagent.status === "running"
                    ? "Running"
                    : subagent.status === "done"
                      ? "Completed"
                      : subagent.status === "failed"
                        ? "Failed"
                        : "Stopped"}
                </span>
                {model && <span>{model}</span>}
                {subagent.kind && subagent.kind !== "general-purpose" && (
                  <span>{subagent.kind}</span>
                )}
                {span != null && <span>{fmtSpan(span)}</span>}
                {subagent.tokens != null && <span>{fmtTokens(subagent.tokens)} tokens</span>}
                {subagent.tool_uses != null && (
                  <span>
                    {subagent.tool_uses} tool call{subagent.tool_uses === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="agent-card-icon"
            title="Close conversation"
            aria-label="Close conversation"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="subagent-conv-body" ref={bodyRef}>
          {conv?.truncated && (
            <div className="subagent-conv-note">
              Showing the most recent {messages.length} turns from this sub-agent's transcript.
            </div>
          )}

          {!hasUserPrompt && subagent.prompt && (
            <div className="subagent-conv-msg is-user">
              <div className="subagent-conv-role">Task prompt</div>
              <div className="subagent-conv-text">{subagent.prompt}</div>
            </div>
          )}

          {loading && messages.length === 0 && (
            <div className="subagent-conv-note">Loading sub-agent conversation…</div>
          )}

          {messages.map((m, idx) => (
            <div key={idx} className={`subagent-conv-msg is-${m.role}`}>
              <div className="subagent-conv-role">
                {m.role === "user"
                  ? idx === 0
                    ? "Task prompt"
                    : "Parent message"
                  : m.role === "tool_error"
                    ? "Tool error"
                    : "Sub-agent"}
              </div>
              {m.text && <div className="subagent-conv-text">{m.text}</div>}
              {m.tools.length > 0 && (
                <ul className="subagent-conv-tools">
                  {m.tools.map((tool, ti) => (
                    <li key={ti}>
                      <span className="subagent-conv-tool-name">{tool.name}</span>
                      {tool.summary && (
                        <span className="subagent-conv-tool-summary">{tool.summary}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}

          {showFallbackResult && (
            <div className="subagent-conv-msg is-assistant">
              <div className="subagent-conv-role">Final summary</div>
              <div className="subagent-conv-text">{subagent.result}</div>
            </div>
          )}

          {!loading && messages.length === 0 && !subagent.prompt && !showFallbackResult && (
            <div className="subagent-conv-note">
              {subagent.status === "running"
                ? "Sub-agent is starting — waiting for its first turn…"
                : "No text was returned."}
            </div>
          )}

          {subagent.status === "running" && (messages.length > 0 || Boolean(subagent.prompt)) && (
            <div className="subagent-conv-live">
              <span className="agent-card-sub-dot" aria-hidden="true" />
              <span>Working — updating live…</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The agent's sub-agents and spawned child threads, as T3 Code's "Lineage":
 *  live spawned threads (clickable to switch directly between parent and child
 *  threads) and running CLI sub-agents on top, with finished ones collapsed
 *  under "Previous agents". Every row displays the CLI's real icon + status,
 *  and clicking an in-CLI subagent opens its live conversation transcript. */
function Lineage({
  agent,
  activityKey,
  subagents,
  threads = [],
  onSelectThread,
}: {
  agent: string;
  activityKey: ActivityKey | null;
  subagents: readonly ipc.SubagentRun[];
  threads?: readonly LineageThread[];
  onSelectThread?: (tabId: string) => void;
}) {
  const [showPrevious, setShowPrevious] = useState(false);
  const running = subagents.filter((s) => s.status === "running");
  const previous = subagents.filter((s) => s.status !== "running");
  const liveThreads = threads.filter(
    (t) =>
      t.isRoot ||
      t.status === "running" ||
      t.status === "waiting" ||
      t.status === "idle",
  );
  const previousThreads = threads.filter(
    (t) => !t.isRoot && (t.status === "done" || t.status === "failed"),
  );
  const runningThreadCount = threads.filter(
    (t) => !t.isRoot && t.status === "running",
  ).length;
  const waitingThreadCount = threads.filter(
    (t) => !t.isRoot && t.status === "waiting",
  ).length;
  const totalRunning = running.length + runningThreadCount;
  const totalPrevious = previous.length + previousThreads.length;
  const failed =
    previous.filter((s) => s.status === "failed").length +
    previousThreads.filter((t) => t.status === "failed").length;
  const now = useNow(totalRunning > 0);
  const [openSubagentId, setOpenSubagentId] = useState<string | null>(null);
  const openSubagent = openSubagentId
    ? subagents.find((s) => s.id === openSubagentId) ?? null
    : null;

  const threadRow = (t: LineageThread) => {
    const elapsedMs =
      !t.isRoot && t.status === "running"
        ? threadElapsedMs(t.startedAt, now)
        : null;
    const label = t.subtitle ? `${t.title} · ${t.subtitle}` : t.title;
    const rowAgent = brandIdFor(t.agent ?? (t.isRoot ? agent : inferAgentId(t.subtitle) ?? agent));
    return (
      <li
        key={`thread:${t.tabId}`}
        className={`agent-card-sub agent-card-sub-${t.status}${t.active ? " agent-card-sub-active" : ""}`}
        style={
          t.depth > 0
            ? { paddingLeft: `${8 + Math.min(t.depth, 3) * 12}px` }
            : undefined
        }
      >
        <button
          type="button"
          className="agent-card-sub-btn"
          title={label}
          aria-current={t.active ? "true" : undefined}
          onClick={() => onSelectThread?.(t.tabId)}
        >
          <span className="agent-card-sub-icon" data-agent={rowAgent} aria-hidden="true">
            <AgentIcon id={rowAgent} size={13} />
            <span className="agent-card-sub-dot" />
          </span>
          <span className="agent-card-sub-name">{t.title}</span>
          {t.isRoot ? (
            <span className="agent-card-dim agent-card-sub-meta">Parent</span>
          ) : t.subtitle ? (
            <span className="agent-card-dim agent-card-sub-meta">
              {t.subtitle}
            </span>
          ) : null}
          {elapsedMs != null ? (
            <span className="agent-card-dim agent-card-sub-age">
              {fmtSpan(elapsedMs)}
            </span>
          ) : !t.isRoot && t.status === "waiting" ? (
            <span className="agent-card-dim agent-card-sub-age">Waiting</span>
          ) : null}
        </button>
      </li>
    );
  };
  const row = (s: ipc.SubagentRun) => {
    const span = subagentSpan(s, now);
    const open = openSubagentId === s.id;
    const rowAgent = brandIdFor(agent);
    return (
      <li
        key={s.id}
        className={`agent-card-sub agent-card-sub-${s.status}${open ? " agent-card-sub-active" : ""}`}
      >
        <button
          type="button"
          className="agent-card-sub-btn"
          title={`View conversation: ${s.description || "(no description)"}`}
          aria-expanded={open}
          onClick={() => setOpenSubagentId(open ? null : s.id)}
        >
          <span className="agent-card-sub-icon" data-agent={rowAgent} aria-hidden="true">
            <AgentIcon id={rowAgent} size={13} />
            <span className="agent-card-sub-dot" />
          </span>
          <span className="agent-card-sub-name">
            {s.description || "(no description)"}
          </span>
          {span != null && (
            <span className="agent-card-dim agent-card-sub-age">
              {fmtSpan(span)}
            </span>
          )}
        </button>
      </li>
    );
  };
  return (
    <div className="agent-card-lineage">
      <div className="agent-card-lineage-head">
        <span>
          Lineage{totalRunning > 0 ? ` · ${totalRunning} running` : ""}
          {waitingThreadCount > 0 ? ` · ${waitingThreadCount} waiting` : ""}
        </span>
      </div>
      {(liveThreads.length > 0 || running.length > 0) && (
        <ul className="agent-card-subs">
          {liveThreads.map(threadRow)}
          {running.map(row)}
        </ul>
      )}
      {totalPrevious > 0 && (
        <button
          type="button"
          className="agent-card-row agent-card-btn"
          aria-expanded={showPrevious}
          onClick={() => setShowPrevious((v) => !v)}
        >
          <span>Previous agents</span>
          <span className="agent-card-grow" />
          {failed > 0 && (
            <span className="agent-card-del">{failed} failed</span>
          )}
          <span className="agent-card-dim">{totalPrevious}</span>
          <span aria-hidden="true">{showPrevious ? "▾" : "▸"}</span>
        </button>
      )}
      {showPrevious && (
        <ul className="agent-card-subs">
          {previousThreads.map(threadRow)}
          {previous.slice(0, MAX_PREVIOUS).map(row)}
        </ul>
      )}
      {openSubagent && (
        <SubagentConversationDialog
          subagent={openSubagent}
          agent={agent}
          activityKey={activityKey}
          now={now}
          onClose={() => setOpenSubagentId(null)}
        />
      )}
    </div>
  );
}

interface AgentDetailsCardProps {
  agent: string;
  /** The repository the agent works in, or null when its cwd is in none. */
  repo: string | null;
  cwd: string;
  digest?: ipc.SessionDigest;
  /** TCP ports the agent's terminal is serving; each is a preview in Assets. */
  ports?: number[];
  /** Stops whatever is listening on these ports. Absent where the process
   *  behind a port is not known (an older core, another machine). */
  onStopServer?: { ports: readonly number[]; stop: (port: number) => Promise<void> };
  /** The verdict from shared/agentLife for this agent's terminal, which is what
   *  decides whether a message is safe to send. The raw digest state is not
   *  compared here: it can be stale or unproven. */
  life?: Life;
  onOpenWorkspace: () => void;
  /** Told whether the card is docked beside the terminal (taking its own column)
   *  rather than floating over it, so the terminal can make room. */
  onDockChange?: (docked: boolean) => void;
  /** Open an asset the agent made. Default: in a tab of its own. `system` when
   *  a modifier was held: the person's own app for that file. */
  onOpenAsset?: (path: string, opts: { system: boolean }) => void;
  /** Send this project to another workspace without switching to it. Only offered
   *  while this Mac is the live machine. */
  onSendToWorkspace?: () => void;
  /** The machine this agent runs on, when it is not this window's own: its
   *  branch and changes are read there, and a pull request is not looked up from
   *  this Mac's checkout. */
  machine?: { env: string; name: string };
  /** Settle: retire this agent's tab; it stays restorable under Agents. */
  onSettle?: () => void;
  /** Type a message to this agent (its terminal), as the person would. Resolves
   *  with whether it was delivered and, when not, why. */
  onSendToAgent: (
    text: string,
  ) => Promise<{ delivered: boolean; note: string }> | void;
  /** Say why a send failed. */
  onNotice?: (message: string) => void;
  /** Spawned parent/child agent threads in this thread's lineage. */
  lineageThreads?: readonly LineageThread[];
  /** Switch the main terminal view to another thread in this lineage. */
  onSelectLineageThread?: (tabId: string) => void;
}

/** Ports are read every ten seconds or so; a stopped server's row can outlive
 *  it by that long. After this, a row still there is a server again. */
const STOP_SETTLE_MS = 15_000;

/** The port of a server asset's `http://localhost:<port>` address. */
const portOf = (path: string): number => Number(path.slice(path.lastIndexOf(":") + 1));

export function AgentDetailsCard({
  agent,
  repo,
  cwd,
  digest,
  ports,
  onStopServer,
  life,
  onOpenWorkspace,
  onDockChange,
  onOpenAsset,
  onSendToWorkspace,
  onSettle,
  onSendToAgent,
  onNotice,
  machine: remoteMachine,
  lineageThreads,
  onSelectLineageThread,
}: AgentDetailsCardProps) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [docked, setDocked] = useState(readDocked);
  const [tasksOpen, setTasksOpenState] = useState(readTasksOpen);
  const setTasksOpen = (next: boolean) => {
    setTasksOpenState(next);
    try {
      localStorage.setItem(TASKS_OPEN_KEY, next ? "1" : "0");
    } catch {
      /* A remembered state is a convenience. */
    }
  };
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [hovered, setHovered] = useState<{
    asset: Asset;
    anchor: DOMRect;
  } | null>(null);
  const [branch, setBranch] = useState<string | null>(digest?.branch ?? null);
  /** Where git is read and committed: the worktree the agent is editing. */
  const checkout = useWorkingCheckout(remoteMachine ? null : repo, cwd, digest?.files);
  const [changed, setChanged] = useState<number | null>(null);
  const [pr, setPr] = useState<ipc.PrInfo | null>(null);
  /** Every PR this agent raised, newest first; shown on hover. */
  const [agentPrs, setAgentPrs] = useState<ipc.PrInfo[]>([]);
  const [prListOpen, setPrListOpen] = useState(false);
  /** The merge action awaiting its confirm click, and whether one is running. */
  const [pending, setPending] = useState<
    null | "squash" | "merge" | "rebase" | "close"
  >(null);
  const [merging, setMerging] = useState(false);
  /** A merge GitHub refused for its branch policy: offered as "merge when checks pass". */
  const [autoOffer, setAutoOffer] = useState<null | {
    repo: string;
    number: number;
    method: "squash" | "merge" | "rebase";
  }>(null);
  const [mergeMenu, setMergeMenu] = useState(false);
  const [method, setMethod] = useState<"squash" | "merge" | "rebase">(
    readMergeMethod,
  );
  /** The "Commit & raise PR" form, and bumped to re-read the branch's PR after one is raised. */
  const [raising, setRaising] = useState<null | {
    title: string;
    busy: boolean;
    /** "push": the branch already has a PR, so this only commits and pushes,
     *  and the field is the commit message. */
    mode: "raise" | "push";
  }>(null);
  /** The brain's draft for the open form. Replies for a closed form are dropped. */
  const draftRef = useRef<{
    ctl: AbortController;
    seed: string;
    /** The checkout and branch it was started for. */
    key: string;
    draft: BrainPrDraft | null;
    /** Settles with the draft, or null; the submit waits on it briefly. */
    pending: Promise<BrainPrDraft | null>;
  } | null>(null);
  const closeRaise = () => {
    draftRef.current?.ctl.abort();
    draftRef.current = null;
    setRaising(null);
  };
  // A draft belongs to the checkout and branch it was started for. Compared by
  // key rather than dropped from a cleanup: a cleanup left over from the
  // previous branch can run after the form has just been opened on the new
  // one, and it used to throw that new draft away (the submit then went ahead
  // without waiting for it).
  const draftKey = `${checkout ?? ""}\n${repo ?? ""}\n${branch ?? ""}`;
  useEffect(() => {
    const slot = draftRef.current;
    if (slot && slot.key !== draftKey) {
      slot.ctl.abort();
      draftRef.current = null;
    }
  }, [draftKey]);
  useEffect(
    () => () => {
      draftRef.current?.ctl.abort();
      draftRef.current = null;
    },
    [],
  );
  const [prEpoch, setPrEpoch] = useState(0);
  // The session raised a PR (or any edge changed): drop the minute cache so the
  // new PR is in the list, and read again.
  useEffect(() => {
    const onChange = () => {
      prCache.clear();
      setPrEpoch((n) => n + 1);
    };
    window.addEventListener(PROVENANCE_WRITTEN_EVENT, onChange);
    return () => window.removeEventListener(PROVENANCE_WRITTEN_EVENT, onChange);
  }, []);
  /** Commits on this branch beyond its base, when nothing is left uncommitted. */
  const [ahead, setAhead] = useState(0);

  const dockedNow = docked && !collapsed;
  useEffect(() => {
    onDockChange?.(dockedNow);
    return () => onDockChange?.(false);
  }, [dockedNow, onDockChange]);
  const toggleDock = () => {
    const next = !docked;
    setDocked(next);
    try {
      localStorage.setItem(DOCKED_KEY, next ? "1" : "0");
    } catch {
      /* A remembered state is a convenience. */
    }
  };

  const toggle = (value: boolean) => {
    setCollapsed(value);
    try {
      localStorage.setItem(COLLAPSED_KEY, value ? "1" : "0");
    } catch {
      /* A remembered state is a convenience. */
    }
  };

  // Branch and uncommitted changes, from the checkout the agent is changing.
  useEffect(() => {
    if (collapsed || !checkout) return;
    let stale = false;
    const status = remoteMachine
      ? (liveEnvironments
          .get(remoteMachine.env)
          ?.host.invoke<ipc.GitStatusResult>("git_status", { path: checkout }) ??
        Promise.reject(new Error("not connected")))
      : ipc.gitStatus(checkout);
    status
      .then((s) => {
        if (stale) return;
        setBranch(s.branch ?? digest?.branch ?? null);
        setChanged(s.is_repo ? s.entries.length : null);
      })
      .catch(() => {
        if (!stale) setBranch(digest?.branch ?? null);
      });
    return () => {
      stale = true;
    };
  }, [collapsed, checkout, digest?.branch, digest?.updated, remoteMachine?.env]);

  // The PR for that branch, when `gh` knows one.
  useEffect(() => {
    setPr(null);
    setAgentPrs([]);
    if (collapsed || !repo || !branch || remoteMachine) return;
    let stale = false;
    prsFor(repo)
      .then(async (prs) => {
        // The PRs this session is on record as having produced, plus the one
        // on its current branch.
        let edges: ipc.ProvenanceEdge[] = [];
        try {
          if (digest?.session_id)
            edges = await ipc.provenanceForSession(digest.session_id);
        } catch {
          /* No record: the branch's own PR still shows. */
        }
        if (stale) return;
        // By URL: the ledger keys a repo by its main checkout and a card may
        // sit in a worktree, and a bare number is ambiguous across repos.
        const isRaised = (url: string) =>
          edges.some(
            (e) =>
              e.pr_url === url ||
              (prIdentity(e.pr_url) !== null &&
                prIdentity(e.pr_url) === prIdentity(url)),
          );
        const mine = prs
          .filter((p) => p.branch === branch || isRaised(p.url))
          .sort((a, b) => b.number - a.number);
        setAgentPrs(mine);
        setPr(prs.find((p) => p.branch === branch) ?? mine[0] ?? null);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [collapsed, repo, branch, remoteMachine, digest?.session_id, prEpoch]);

  // A branch with everything committed can still have work with no PR.
  useEffect(() => {
    setAhead(0);
    if (
      collapsed ||
      pr ||
      !checkout ||
      !branch ||
      remoteMachine ||
      DEFAULT_BRANCHES.has(branch) ||
      changed !== 0
    )
      return;
    let stale = false;
    ipc
      .gitPrContext(checkout, "")
      .then((ctx) => {
        if (!stale) setAhead(ctx.commit_count);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [collapsed, pr, checkout, branch, changed, remoteMachine, prEpoch]);

  // The sub-agents, read from the session's transcript, polled faster while the
  // agent is working.
  const activityKey: ActivityKey | null =
    digest?.session_id && !collapsed
      ? {
          agent,
          sessionId: digest.session_id,
          cwd,
          profile: digest.profile ?? null,
          ...(remoteMachine ? { env: remoteMachine.env } : {}),
        }
      : null;
  const activity = useSessionActivity(activityKey, {
    fast: life?.state === "working",
  });
  const subagents = activity?.subagents ?? [];
  // Servers the terminal is running get their own section with a link; the
  // Assets list keeps only the files the agent made.
  const servers = previewAssets(ports);
  /** Servers asked to stop; the row goes when the port stops being reported. */
  const [stopping, setStopping] = useState<string[]>([]);
  // Gone from the list: forget it, so a server started there later can be stopped.
  const portsKey = (ports ?? []).join(",");
  useEffect(() => {
    setStopping((cur) => {
      const next = cur.filter((path) => (ports ?? []).includes(portOf(path)));
      return next.length === cur.length ? cur : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portsKey]);
  const assets = collectAssets(digest?.files, cwd);
  const requests = useSyncExternalStore(subscribeRequestTasks, () =>
    requestTasksFor(digest?.session_id ?? ""),
  );
  // Tasks the person removed from this card (kept per session, on this
  // computer only; the agent's own list is not touched).
  const hideKey = `canopy.hiddenTasks.${digest?.session_id ?? ""}`;
  const [hiddenTasks, setHiddenTasks] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(hideKey) ?? "[]");
      return Array.isArray(raw) ? raw.filter((t) => typeof t === "string") : [];
    } catch {
      return [];
    }
  });
  const hideTask = (text: string) => {
    const next = [...hiddenTasks, text];
    setHiddenTasks(next);
    try {
      localStorage.setItem(hideKey, JSON.stringify(next.slice(-200)));
    } catch {
      /* storage may be unavailable */
    }
  };
  const tasks = withRequests(normalizeTasks(digest?.tasks), requests).filter(
    (t) => !hiddenTasks.includes(t.text),
  );
  const summary = summarizeTasks(tasks);
  // Questions the agent asked that are still unanswered (waitingOnYou.ts).
  const waiting = useSyncExternalStore(subscribeAsks, () => openAsksFor(digest?.session_id ?? "")).length;
  const cli = agentCliFor(agent);
  const ws = activeWorkspace();
  const machine = remoteMachine
    ? remoteMachine.name
    : ws
      ? ws.connection.workspaceName
      : "This Mac";
  const helpers = digest?.subagents ?? 0;
  const blocked =
    !!pr &&
    (pr.draft || pr.checks === "FAIL" || pr.mergeable === "CONFLICTING");
  const blockedWhy = !pr
    ? undefined
    : pr.draft
      ? "Mark the PR ready first"
      : pr.checks === "FAIL"
        ? "Checks are failing"
        : pr.mergeable === "CONFLICTING"
          ? "Resolve the conflicts first"
          : undefined;
  const onOwnBranch =
    !!repo && !remoteMachine && !!branch && !DEFAULT_BRANCHES.has(branch);
  // A PR merged or closed from this card is finished: new uncommitted work on
  // the branch starts the next one. (Only uncommitted work: after a squash
  // merge the branch stays "ahead" forever, which is not a reason to raise.)
  const prDone = !!pr && pr.state.toUpperCase() !== "OPEN";
  const canRaise =
    onOwnBranch && (!pr ? (changed ?? 0) > 0 || ahead > 0 : prDone && pr.branch === branch && (changed ?? 0) > 0);
  // Uncommitted work on a branch that already has its PR: commit and push
  // adds it to that PR. Only when the PR is this branch's own — a PR shown
  // because the session raised it from elsewhere is not where a push here goes.
  const canPush =
    !!pr && onOwnBranch && pr.branch === branch && pr.state.toUpperCase() === "OPEN" && (changed ?? 0) > 0;

  if (collapsed) {
    return (
      <button
        type="button"
        className="agent-card-pill"
        onClick={() => toggle(false)}
        aria-label="Show agent details"
        title={
          waiting
            ? `Waiting on you: ${waiting} unanswered`
            : summary.total
              ? `Tasks ${summary.done}/${summary.total}`
              : "Agent details"
        }
      >
        <AgentIcon id={agent} size={14} />
        {waiting > 0 && (
          <span className="agent-card-pill-waiting" aria-label={`${waiting} waiting on you`}>
            {waiting}
          </span>
        )}
        {summary.total > 0 && (
          <span className="agent-card-pill-count">
            {summary.done}/{summary.total}
          </span>
        )}
      </button>
    );
  }

  // Typing into an agent that is waiting on a permission or choice menu would
  // answer it, and an ended session would be restarted by the send. So the
  // actions are offered only while the agent is working or idle, per the hook.
  const canAct = life?.state === "working" || life?.state === "idle";
  const actHint = canAct
    ? undefined
    : life?.state === "waiting"
      ? "The agent is waiting for your answer. Answer it first."
      : "The agent isn't running.";
  const act = (task: AgentTask, make: (t: AgentTask) => string) => {
    void Promise.resolve(onSendToAgent(make(task))).then((result) => {
      if (result && !result.delivered)
        onNotice?.(result.note || "The agent did not receive that.");
    });
  };

  return (
    <aside
      className={`agent-card${docked ? " agent-card--docked" : ""}`}
      aria-label="Agent details"
    >
      <header className="agent-card-head">
        <span className="agent-card-title">
          <AgentIcon id={agent} size={15} />
          <span>{cli?.name ?? agent}</span>
        </span>
        <span className="agent-card-machine" title="Where this agent runs">
          {machine}
        </span>
        <button
          type="button"
          className="agent-card-icon-btn"
          onClick={toggleDock}
          aria-label={
            docked
              ? "Float agent details over the terminal"
              : "Dock agent details beside the terminal"
          }
          aria-pressed={docked}
          title={
            docked ? "Float over the terminal" : "Dock beside the terminal"
          }
        >
          ◧
        </button>
        <button
          type="button"
          className="agent-card-icon-btn"
          onClick={() => toggle(true)}
          aria-label="Hide agent details"
          title="Hide"
        >
          ×
        </button>
      </header>

      {servers.length > 0 && (
        <section className="agent-card-servers" aria-label="Running servers">
          <div className="agent-card-label">
            Running <span className="agent-card-dim">{servers.length}</span>
          </div>
          {servers.map((server) => (
            <div key={server.path} className="agent-card-server">
              <span className="agent-card-live" aria-hidden="true" />
              <span className="agent-card-grow agent-card-ellipsis">
                {server.name}
              </span>
              <button
                type="button"
                className="agent-card-server-open"
                title={`Open ${server.path} in the preview (⌘-click: your browser)`}
                aria-label={`Open ${server.name}`}
                onClick={(e) =>
                  onOpenAsset?.(server.path, { system: e.metaKey || e.ctrlKey })
                }
              >
                Open ↗
              </button>
              {onStopServer?.ports.includes(portOf(server.path)) && (
                <button
                  type="button"
                  className="agent-card-server-stop"
                  title={`Stop the server on ${server.name}`}
                  aria-label={`Stop ${server.name}`}
                  disabled={stopping.includes(server.path)}
                  onClick={() => {
                    setStopping((cur) => [...cur, server.path]);
                    void onStopServer
                      .stop(portOf(server.path))
                      .then(() => {
                        onNotice?.(`Stopped ${server.name}.`);
                        // Still listed after a while (something restarted it):
                        // let the person try again.
                        setTimeout(
                          () => setStopping((cur) => cur.filter((p) => p !== server.path)),
                          STOP_SETTLE_MS,
                        );
                      })
                      .catch((err) => {
                        onNotice?.(`Could not stop ${server.name}: ${String(err instanceof Error ? err.message : err)}`);
                        setStopping((cur) => cur.filter((p) => p !== server.path));
                      });
                  }}
                >
                  <span aria-hidden="true" />
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      <div className="agent-card-section">
      {branch && (
        <div className="agent-card-row" title={checkout === cwd ? branch : `${branch} · ${checkout}`}>
          <GitBranchIcon size={14} />
          <span className="agent-card-grow agent-card-ellipsis">{branch}</span>
          {checkout !== cwd && (
            <span className="agent-card-dim agent-card-ellipsis">{checkout.slice(checkout.lastIndexOf("/") + 1)}</span>
          )}
        </div>
      )}

      {pr && (
        <div
          className="agent-card-row agent-card-pr-row"
          title={agentPrs.length > 1 ? undefined : pr.title}
          tabIndex={agentPrs.length > 1 ? 0 : undefined}
          onMouseEnter={() => setPrListOpen(true)}
          onMouseLeave={() => setPrListOpen(false)}
          onFocus={() => setPrListOpen(true)}
          onBlur={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              setPrListOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setPrListOpen(false);
          }}
        >
          {prListOpen && agentPrs.length > 1 && (
            <ul
              className="agent-card-prlist"
              aria-label="Pull requests from this agent"
            >
              {agentPrs.map((p) => (
                <li key={p.number}>
                  <button
                    type="button"
                    className="agent-card-prlist-row"
                    onClick={() => openInOsBrowser(p.url)}
                    title={p.title}
                  >
                    <span className="agent-card-pr-num">#{p.number}</span>
                    <span className="agent-card-grow agent-card-ellipsis">
                      {p.title}
                    </span>
                    <span
                      className={`agent-card-chip agent-card-chip-${prStatusLabel(p).toLowerCase().replace(/\s+/g, "-")}`}
                    >
                      {prStatusLabel(p)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            className="agent-card-pr-num agent-card-pr-link"
            title={`Open #${pr.number} on GitHub`}
            aria-label={`Open pull request #${pr.number} on GitHub`}
            onClick={() => openInOsBrowser(pr.url)}
          >
            #{pr.number}
          </button>
          <span className="agent-card-grow agent-card-ellipsis">
            {pr.title}
          </span>
          {pr.checks && <ChecksBadge pr={pr} />}
          {/* The checks dot already says failing or running; the chip is
              only for what it cannot say. */}
          {prStatusLabel(pr) !== "Checks failing" &&
            !(prStatusLabel(pr) === "Ready" && pr.checks === "PENDING") && (
              <span
                className={`agent-card-chip agent-card-chip-${prStatusLabel(pr).toLowerCase().replace(/\s+/g, "-")}`}
              >
                {prStatusLabel(pr)}
              </span>
            )}
        </div>
      )}

      {pr && repo && !remoteMachine && pr.state.toUpperCase() === "OPEN" && (
        <div
          className="agent-card-row agent-card-merge"
          role="group"
          aria-label={`Merge pull request #${pr.number}`}
        >
          {autoOffer &&
          autoOffer.repo === repo &&
          autoOffer.number === pr.number &&
          !pending ? (
            <>
              <span className="agent-card-grow agent-card-ellipsis">
                Merge not allowed yet
              </span>
              <button
                type="button"
                className="agent-card-fix"
                disabled={merging}
                autoFocus
                onClick={() => {
                  const offer = autoOffer;
                  setMerging(true);
                  void ipc
                    .ghPrAutoMerge(offer.repo, offer.number, offer.method, true)
                    .then((message) => {
                      prCache.delete(repo);
                      setPrEpoch((n) => n + 1);
                      onNotice?.(message);
                    })
                    .catch((err) => onNotice?.(String(err)))
                    .finally(() => {
                      setMerging(false);
                      setAutoOffer(null);
                    });
                }}
              >
                {merging ? "Working…" : "Merge when checks pass"}
              </button>
              <button
                type="button"
                className="agent-card-fix agent-card-fix-quiet"
                disabled={merging}
                onClick={() => setAutoOffer(null)}
              >
                Dismiss
              </button>
            </>
          ) : pending ? (
            <>
              <span className="agent-card-grow agent-card-ellipsis">
                {pending === "close"
                  ? "Close PR"
                  : pending === "squash"
                    ? "Squash and merge"
                    : pending === "merge"
                      ? "Merge"
                      : "Rebase and merge"}{" "}
                #{pr.number}?
              </span>
              <button
                type="button"
                className="agent-card-fix"
                disabled={merging}
                autoFocus
                onClick={() => {
                  const method = pending;
                  setMerging(true);
                  const run =
                    method === "close"
                      ? ipc.ghPrClose(repo, pr.number, false)
                      : ipc.ghPrMerge(repo, pr.number, method);
                  void Promise.resolve(run)
                    .then((result) => {
                      prCache.delete(repo);
                      const done = method === "close" ? "CLOSED" : "MERGED";
                      const pendingBg =
                        typeof result === "object" && result?.pending;
                      if (!pendingBg) {
                        setPr((p) => (p ? { ...p, state: done } : p));
                        setAgentPrs((list) =>
                          list.map((x) =>
                            x.number === pr.number ? { ...x, state: done } : x,
                          ),
                        );
                      }
                      onNotice?.(
                        typeof result === "object" && result?.message
                          ? result.message
                          : `#${pr.number} ${method === "close" ? "closed" : "merged"}.`,
                      );
                    })
                    .catch((err) => {
                      if (method !== "close" && offersAutoMerge(err))
                        setAutoOffer({ repo, number: pr.number, method });
                      onNotice?.(String(err));
                    })
                    .finally(() => {
                      setMerging(false);
                      setPending(null);
                    });
                }}
              >
                {merging ? "Working…" : "Confirm"}
              </button>
              <button
                type="button"
                className="agent-card-fix agent-card-fix-quiet"
                disabled={merging}
                onClick={() => setPending(null)}
              >
                Cancel
              </button>
            </>
          ) : pr.checks === "FAIL" || pr.mergeable === "CONFLICTING" ? (
            <>
              <button
            type="button"
            className="agent-card-fix"
            disabled={!canAct}
            title={
              actHint ??
              (pr.checks === "FAIL"
                ? "Ask this agent to fix the failing checks"
                : "Ask this agent to resolve the conflicts")
            }
            onClick={() =>
              void Promise.resolve(
                onSendToAgent(
                  pr.checks === "FAIL"
                    ? prFixChecksContext(pr)
                    : prConflictContext(pr),
                ),
              ).then((result) => {
                if (result && !result.delivered)
                  onNotice?.(
                    result.note || "The agent did not receive that.",
                  );
              })
            }
          >
            {pr.checks === "FAIL" ? "Fix it" : "Resolve"}
          </button>
              <span className="agent-card-grow" />
              <button
                type="button"
                className="agent-card-fix agent-card-fix-quiet agent-card-close"
                onClick={() => setPending("close")}
                title={`Close #${pr.number} without merging`}
              >
                Close PR
              </button>
            </>
          ) : (
            <>
              <span className="agent-card-split">
                <button
                  type="button"
                  className="agent-card-fix agent-card-split-main"
                  disabled={blocked}
                  title={blockedWhy ?? METHOD_LABEL[method]}
                  onClick={() => setPending(method)}
                >
                  {METHOD_LABEL[method]}
                </button>
                <button
                  type="button"
                  className="agent-card-fix agent-card-split-chev"
                  disabled={blocked}
                  aria-label="Choose how to merge"
                  aria-expanded={mergeMenu}
                  onClick={() => setMergeMenu((open) => !open)}
                >
                  ▾
                </button>
                {mergeMenu && (
                  <ul
                    className="agent-card-mergemenu"
                    role="menu"
                    onKeyDown={(e) => e.key === "Escape" && setMergeMenu(false)}
                  >
                    {(["squash", "merge", "rebase"] as const).map((m) => (
                      <li key={m}>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={m === method}
                          autoFocus={m === method}
                          onClick={() => {
                            setMethod(m);
                            try {
                              localStorage.setItem(METHOD_KEY, m);
                            } catch {
                              /* remembered only as a convenience */
                            }
                            setMergeMenu(false);
                            setPending(m);
                          }}
                        >
                          <span>{m === method ? "✓" : ""}</span>
                          {METHOD_LABEL[m]}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </span>
              <span className="agent-card-grow" />
              <button
                type="button"
                className="agent-card-fix agent-card-fix-quiet agent-card-close"
                onClick={() => setPending("close")}
                title={`Close #${pr.number} without merging`}
              >
                Close PR
              </button>
            </>
          )}
        </div>
      )}

      {(canRaise || canPush) && (
        <div
          className="agent-card-row agent-card-merge"
          role="group"
          aria-label={canPush ? "Commit and push" : "Raise a pull request"}
        >
          {raising ? (
            <>
              <input
                className="agent-card-title-input agent-card-grow"
                aria-label={raising.mode === "push" ? "Commit message" : "Pull request title"}
                value={raising.title}
                autoFocus
                disabled={raising.busy}
                onChange={(e) =>
                  setRaising({ ...raising, title: e.target.value })
                }
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeRaise();
                }}
              />
              <button
                type="button"
                className="agent-card-fix"
                disabled={raising.busy || !raising.title.trim()}
                onClick={() => {
                  const typed = raising.title.trim();
                  const slot = draftRef.current;
                  setRaising({ ...raising, busy: true });
                  // "Working…" waits briefly for a draft still being written,
                  // then goes ahead with the offline text.
                  const settled: Promise<BrainPrDraft | null> =
                    !slot || slot.draft
                      ? Promise.resolve(slot?.draft ?? null)
                      : Promise.race([
                          slot.pending,
                          new Promise<null>((r) => setTimeout(r, DRAFT_WAIT_MS, null)),
                        ]);
                  void settled
                    .then((draft) => {
                      slot?.ctl.abort();
                      // A title still at the branch-name seed takes the draft's;
                      // one the person changed wins.
                      const title =
                        draft && typed === slot!.seed ? draft.title : typed;
                      if (raising.mode === "push")
                        return runCommitPushPr({
                          repo: checkout || repo!,
                          // Untouched (the seed, or the draft's own first
                          // line): send the draft's whole message.
                          message:
                            draft && (typed === slot!.seed || typed === draft.message.split("\n")[0])
                              ? draft.message
                              : typed,
                          commit: true,
                          openPr: false,
                        });
                      return runCommitPushPr({
                        repo: checkout || repo!,
                        message:
                          draft && title === draft.title ? draft.message : title,
                        title,
                        ...(draft ? { body: draft.body } : {}),
                        commit: (changed ?? 0) > 0,
                      });
                    })
                    .then((result) => {
                      if (result.skipped.length > 0)
                        onNotice?.(
                          `Left out because they look like secrets: ${result.skipped.join(", ")}`,
                        );
                      onNotice?.(
                        result.prUrl
                          ? `Opened ${result.prUrl}`
                          : raising.mode === "push" && pr
                            ? `Committed and pushed to #${pr.number}.`
                            : result.prExisted
                              ? "A pull request already exists for this branch."
                              : "Committed and pushed.",
                      );
                      setChanged(result.skipped.length);
                      prCache.delete(repo!);
                      setPrEpoch((n) => n + 1);
                      closeRaise();
                    })
                    .catch((err) => {
                      onNotice?.(
                        String(err instanceof Error ? err.message : err),
                      );
                      setRaising((r) => (r ? { ...r, busy: false } : r));
                    });
                }}
              >
                {raising.busy ? "Working…" : raising.mode === "push" ? "Commit & push" : "Raise PR"}
              </button>
              <button
                type="button"
                className="agent-card-fix agent-card-fix-quiet"
                disabled={raising.busy}
                onClick={closeRaise}
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="agent-card-fix"
              onClick={() => {
                const mode = canPush ? ("push" as const) : ("raise" as const);
                const seed =
                  mode === "push" ? `Update ${titleFromBranch(branch!).toLowerCase()}` : titleFromBranch(branch!);
                const ctl = new AbortController();
                const slot = {
                  ctl,
                  seed,
                  key: draftKey,
                  draft: null as BrainPrDraft | null,
                  pending: undefined as unknown as Promise<BrainPrDraft | null>,
                };
                draftRef.current = slot;
                setRaising({ title: seed, busy: false, mode });
                // The form is usable now; the brain's title fills in if it
                // answers before the person has typed their own.
                slot.pending = draftPrWithBrain({
                  repo: checkout || repo!,
                  signal: ctl.signal,
                }).then((d) => {
                  if (!d || draftRef.current !== slot || ctl.signal.aborted)
                    return null;
                  slot.draft = d;
                  // Shown as one line; the submit sends the draft's whole message.
                  const line = mode === "push" ? d.message.split("\n")[0] : d.title;
                  setRaising((r) => (r && r.title === seed ? { ...r, title: line } : r));
                  return d;
                });
              }}
            >
              {canPush ? "Commit & push" : (changed ?? 0) > 0 ? "Commit & raise PR" : "Raise PR"}
            </button>
          )}
        </div>
      )}

      {(pr || changed !== null) && (
        <div className="agent-card-row">
          <span>Changes</span>
          <span className="agent-card-grow" />
          {pr && (changed ?? 0) > 0 && (
            <span className="agent-card-dim">{changed} uncommitted</span>
          )}
          {pr ? (
            <span className="agent-card-diffstat">
              <span className="agent-card-add">+{pr.additions}</span>{" "}
              <span className="agent-card-del">−{pr.deletions}</span>
            </span>
          ) : (
            <span>{changed} uncommitted</span>
          )}
        </div>
      )}
      </div>

      <div className="agent-card-section">
      {subagents.length > 0 || (lineageThreads && lineageThreads.length > 0) ? (
        <Lineage
          agent={agent}
          activityKey={activityKey}
          subagents={subagents}
          threads={lineageThreads}
          onSelectThread={onSelectLineageThread}
        />
      ) : (
        helpers > 0 && (
          <div className="agent-card-row">
            <span>Subagents</span>
            <span className="agent-card-grow" />
            <span>{helpers} finished this turn</span>
          </div>
        )
      )}
      </div>

      <WaitingOnYou
        sessionId={digest?.session_id ?? ""}
        canAct={canAct}
        actHint={actHint}
        onSend={onSendToAgent}
        onNotice={onNotice}
      />

      <div className="agent-card-section">
      <button
        type="button"
        className="agent-card-row agent-card-btn"
        aria-expanded={tasksOpen}
        onClick={() => setTasksOpen(!tasksOpen)}
        disabled={summary.total === 0}
      >
        <TasksIcon size={14} />
        <span>Tasks</span>
        <span className="agent-card-grow" />
        {summary.total > 0 ? (
          <span
            className="agent-card-tasks-legend"
            title={taskHeadline(summary)}
            aria-label={taskHeadline(summary)}
          >
            <span><i className="agent-card-dot agent-card-dot-passed" />{summary.done}</span>
            <span><i className="agent-card-dot agent-card-dot-running" />{summary.running}</span>
            <span><i className="agent-card-dot agent-card-dot-pending" />{summary.pending}</span>
          </span>
        ) : (
          <span className="agent-card-dim">{taskHeadline(summary)}</span>
        )}
        {summary.total > 0 && (
          <span aria-hidden="true">{tasksOpen ? "▾" : "▸"}</span>
        )}
      </button>

      {summary.total > 0 && (
        <div
          className="agent-card-progress"
          role="progressbar"
          aria-label="Tasks done"
          aria-valuemin={0}
          aria-valuemax={summary.total}
          aria-valuenow={summary.done}
        >
          <i
            className="agent-card-progress-done"
            style={{ width: `${(summary.done / summary.total) * 100}%` }}
          />
          <i
            className="agent-card-progress-run"
            style={{ width: `${(summary.running / summary.total) * 100}%` }}
          />
        </div>
      )}

      {tasksOpen && (
        <ul className="agent-card-tasks">
          {tasks.map((task, i) => (
            <li
              key={`${i}:${task.text}`}
              className={`agent-card-task agent-card-task-${task.status}`}
            >
              <span className="agent-card-task-mark" aria-hidden="true">
                <span
                  className={`agent-card-dot agent-card-dot-${
                    task.status === "completed"
                      ? "passed"
                      : task.status === "running"
                        ? "running"
                        : "pending"
                  }`}
                />
              </span>
              <button
                type="button"
                className="agent-card-task-x"
                title="Remove from list"
                aria-label={`Remove ${task.text}`}
                onClick={() => hideTask(task.text)}
              >
                ×
              </button>
              <span className="agent-card-task-text">
                {task.text}
                {task.fromUser && (
                  <span className="agent-card-task-you">You asked</span>
                )}
              </span>
              {task.status !== "completed" && (
                <span className="agent-card-task-actions">
                  <button
                    type="button"
                    disabled={!canAct}
                    onClick={() => act(task, focusPrompt)}
                    title={actHint ?? "Ask the agent to work on this next"}
                    aria-label={`Focus on ${task.text}`}
                  >
                    Focus
                  </button>
                  <button
                    type="button"
                    disabled={!canAct}
                    onClick={() => act(task, completePrompt)}
                    title={actHint ?? "Ask the agent to finish this now"}
                    aria-label={`Complete ${task.text}`}
                  >
                    Complete
                  </button>
                  <button
                    type="button"
                    disabled={!canAct}
                    onClick={() => act(task, subAgentPrompt)}
                    title={
                      actHint ?? "Ask the agent to run this as a sub agent"
                    }
                    aria-label={`Run ${task.text} as a sub agent`}
                  >
                    Sub agent
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      </div>

      {assets.length > 0 && (
        <div className="agent-card-section">
          <button
            type="button"
            className="agent-card-row agent-card-btn"
            aria-expanded={assetsOpen}
            onClick={() => {
              setAssetsOpen((v) => !v);
              setHovered(null);
            }}
          >
            <span>Assets</span>
            <span className="agent-card-grow" />
            <span className="agent-card-dim">{assets.length} made</span>
            <span aria-hidden="true">{assetsOpen ? "▾" : "▸"}</span>
          </button>
          {assetsOpen && (
            <ul
              className="agent-card-assets"
              onMouseLeave={() => setHovered(null)}
            >
              {assets.map((asset) => (
                <li key={asset.path}>
                  <button
                    type="button"
                    className="agent-card-asset"
                    title={asset.path}
                    onMouseEnter={(e) =>
                      setHovered({
                        asset,
                        anchor: e.currentTarget.getBoundingClientRect(),
                      })
                    }
                    onFocus={(e) =>
                      setHovered({
                        asset,
                        anchor: e.currentTarget.getBoundingClientRect(),
                      })
                    }
                    onBlur={() => setHovered(null)}
                    onClick={(e) => {
                      setHovered(null);
                      // Click: a tab of its own. With a modifier: the person's own app.
                      // A file on another machine opens read-only through that machine; a
                      // running server (a URL) still goes to the preview.
                      if (remoteMachine && !/^https?:\/\//i.test(asset.path)) {
                        openRemoteFile({
                          env: remoteMachine.env,
                          machine: remoteMachine.name,
                          path: asset.path,
                        });
                        return;
                      }
                      onOpenAsset?.(asset.path, {
                        system: e.metaKey || e.ctrlKey,
                      });
                    }}
                  >
                    <span className="agent-card-asset-kind">{asset.kind}</span>
                    <span className="agent-card-asset-name">{asset.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hovered && assetsOpen && (
            <AssetPreview asset={hovered.asset} anchor={hovered.anchor} />
          )}
        </div>
      )}

      <div className="agent-card-section">

      {onSettle && (
        <button
          type="button"
          className="agent-card-row agent-card-btn"
          onClick={() => onSettle()}
        >
          <span className="agent-card-label-text">Settle</span>
          <span className="agent-card-grow" />
          <span className="agent-card-dim agent-card-ellipsis">
            Close, keep under Agents
          </span>
        </button>
      )}

      {onSendToWorkspace && (
        <button
          type="button"
          className="agent-card-row agent-card-btn"
          onClick={onSendToWorkspace}
        >
          <span className="agent-card-label-text">To a workspace</span>
          <span className="agent-card-grow" />
          <span className="agent-card-dim agent-card-ellipsis">Send this project</span>
          <span aria-hidden="true">›</span>
        </button>
      )}

      <button
        type="button"
        className="agent-card-row agent-card-btn agent-card-workspace"
        onClick={onOpenWorkspace}
      >
        <span className="agent-card-label-text">Workspace</span>
        <span className="agent-card-grow" />
        <span className="agent-card-dim agent-card-ellipsis">Files, diffs, commits</span>
        <span aria-hidden="true">›</span>
      </button>
      </div>
    </aside>
  );
}
