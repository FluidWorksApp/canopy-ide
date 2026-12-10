// What was open in a project's terminals last time, so closing the app (or a
// project) doesn't erase the shape of the work.
//
// Agent *sessions* restore with their conversation (see restorable.ts); this
// is the other half — the plain shells, the dev servers, the run commands —
// which have no transcript to resume, only a directory and a command line.
// Kept in localStorage rather than the workspace file: it is a convenience
// record, not part of the project's definition, and a corrupt one should cost
// nothing.
import { rememberedGroupNames } from "./terminalRecovery";
import type { TerminalGroup } from "./terminalGroups";
import type { Restorable } from "./restorable";
import { resumeSessionId } from "./projects";
import { agentIdForCommand } from "./agentIdentity";
import { withoutConversationNames } from "./tabName";
import { isAliasPty } from "./environments/ptyRoute";

export interface RememberedTerminal {
  cwd: string;
  command?: string;
  title: string;
  icon?: string;
  /** It lived in the RUNS rail rather than the terminal strip. */
  run?: boolean;
  componentId?: string;
  runCommandId?: string;
  /** Runtime identity used to reconnect this terminal to a remembered split. */
  tabId?: string;
  /** Exact running terminal identity, scoped to the backend instance. */
  ptyId?: number;
  sessionGeneration?: number;
  instance?: string;
  paneGroup?: string;
  /** The name the user chose, which restore re-asserts on the new session.
   *  `renamed` is the pre-tabName spelling of the same fact and is still read
   *  from stores written before that module existed. */
  userName?: string;
  renamed?: boolean;
  /** The agent's own name and the opening prompt: without them a rebuilt
   *  tab's prompt slot is empty and the next message becomes its name. */
  agentName?: string;
  /** The brain's title for the opening prompt (see tabName.ts). */
  brainName?: string;
  promptName?: string;
  /** Exact conversation identity. Optional so pre-session memory remains valid. */
  sessionId?: string;
  /** Account that owns the session store. */
  profile?: string;
  /** Pinned to the front of the strip. A pin is the person's standing choice,
   *  so it comes back with the tab after a restart, whether the session is
   *  still running (reattached) or is reopened from the Resume list. */
  pinned?: boolean;
}

export interface TerminalResumeLeaf {
  key: string;
  remembered?: RememberedTerminal;
  restorable?: Restorable;
}

export interface TerminalResumeCard {
  key: string;
  group?: TerminalGroup;
  leaves: TerminalResumeLeaf[];
}

export interface RememberedTerminalState {
  terminals: RememberedTerminal[];
  terminalGroups: Record<string, TerminalGroup>;
  /** Tab that was in front when this snapshot was recorded, so a remount or
   *  workspace switch lands back on the same tab instead of jumping to tab 0. */
  activeTabId?: string;
}

const KEY = "canopy.terminals";

type StoredProject = RememberedTerminal[] | RememberedTerminalState;
type Store = Record<string, StoredProject>;
const storageKey = (projectId: string, scope: string) =>
  scope === "local" ? projectId : JSON.stringify([scope, projectId]);

function read(): Store {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Store;
  } catch {
    return {};
  }
}

export function rememberTerminals(
  projectId: string,
  terminals: RememberedTerminal[],
  terminalGroups: Record<string, TerminalGroup> = {},
  scope = "local",
  activeTabId?: string | null,
) {
  // Never record an empty set. Closing the last tab is exactly when this
  // memory becomes valuable — overwriting it at that moment would erase the
  // thing the user wants back.
  if (terminals.length === 0) return;
  const store = read();
  const key = storageKey(projectId, scope);
  const existing = store[key];
  const existingActive =
    !Array.isArray(existing) && existing ? existing.activeTabId : undefined;
  const nextActive =
    activeTabId === undefined ? existingActive : (activeTabId ?? undefined);
  store[key] = {
    terminals,
    terminalGroups,
    ...(nextActive ? { activeTabId: nextActive } : {}),
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // Storage full or unavailable — a lost convenience record is not worth
    // interrupting anyone over.
  }
}

/** Persist the active tab id immediately on explicit user selection, even if
 *  terminal recovery has not finished committing a full snapshot yet. */
export function rememberActiveTab(
  projectId: string,
  activeTabId: string | null,
  scope = "local",
) {
  if (!activeTabId) return;
  const store = read();
  const key = storageKey(projectId, scope);
  const existing = store[key];
  if (Array.isArray(existing)) {
    store[key] = { terminals: existing, terminalGroups: {}, activeTabId };
  } else if (existing) {
    if (existing.activeTabId === activeTabId) return;
    store[key] = { ...existing, activeTabId };
  } else {
    store[key] = { terminals: [], terminalGroups: {}, activeTabId };
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // ignore
  }
}

export function rememberedTerminals(
  projectId: string,
  scope = "local",
): RememberedTerminal[] {
  return rememberedTerminalState(projectId, scope).terminals;
}

export function rememberedTerminalState(
  projectId: string,
  scope = "local",
): RememberedTerminalState {
  const store = read();
  const legacy = store[projectId];
  const legacyRows = Array.isArray(legacy) ? legacy : legacy?.terminals;
  // A newly scoped local record belongs to local execution. Only pre-scope
  // snapshots may migrate into a remote workspace.
  const fallback =
    scope === "local" || legacyRows?.every((t) => !t.instance)
      ? legacy
      : undefined;
  const stored = store[storageKey(projectId, scope)] ?? fallback;
  if (Array.isArray(stored)) return { terminals: ownTerminals(stored), terminalGroups: {} };
  if (!stored) return { terminals: [], terminalGroups: {} };
  return { ...stored, terminals: ownTerminals(stored.terminals) };
}

/** A terminal that was running on another machine reached this window through
 *  an alias id (ptyRoute.ts: far above any id a host hands out). Rows written
 *  before such tabs were kept out of the snapshot still hold one; they would
 *  reopen as a shell in a folder that is on the other machine, so they are
 *  never offered. Rows that never attached have no id and are not caught. */
const ownTerminals = (rows: RememberedTerminal[]): RememberedTerminal[] =>
  rows.filter((t) => t.ptyId == null || !isAliasPty(t.ptyId));

export function forgetTerminals(projectId: string, scope = "local") {
  const store = read();
  if (scope === "local") delete store[storageKey(projectId, scope)];
  else
    store[storageKey(projectId, scope)] = { terminals: [], terminalGroups: {} };
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // ignore
  }
}

/** One empty-state choice per multiplex, with exact session-to-pane matching.
 * Old memory remains readable: resume commands already carry their session id;
 * bare legacy agent commands reopen fresh rather than guessing by cwd + agent. */
export function terminalResumeCards(
  terminals: RememberedTerminal[],
  groups: Record<string, TerminalGroup>,
  restorables: Restorable[],
): TerminalResumeCard[] {
  const available = new Map(restorables.map((r) => [r.digest.session_id, r]));
  const leaves: TerminalResumeLeaf[] = [];

  for (const terminal of terminals) {
    const agentId = agentIdForCommand(terminal.command);
    const sessionId =
      terminal.sessionId ?? resumeSessionId(terminal.command) ?? undefined;
    // By id first; then by the terminal's own pty in its own launch, which
    // also catches a record holding an id the CLI has since moved off.
    const restorable =
      (sessionId ? available.get(sessionId) : undefined) ??
      restorableOnSurface(terminal, available.values());
    if (restorable) available.delete(restorable.digest.session_id);

    // A remembered, identified conversation that is absent from Restorable may
    // be live, user-closed, or unresumable. Never replay it as a fresh agent.
    if (agentId && sessionId && !restorable) continue;
    leaves.push({
      key: terminal.tabId
        ? `terminal:${terminal.tabId}`
        : `terminal:${leaves.length}`,
      // Without its conversation the row reopens a shell (or a fresh agent):
      // it must not wear that conversation's prompt or title, nor hand them to
      // the new tab, whose next snapshot would carry the lie forward.
      remembered: restorable ? terminal : withoutConversationNames(terminal),
      restorable,
    });
  }

  for (const restorable of available.values()) {
    leaves.push({
      key: `session:${restorable.digest.session_id}`,
      restorable,
    });
  }

  const byOldId = new Map(
    leaves
      .filter((leaf) => leaf.remembered?.tabId)
      .map((leaf) => [leaf.remembered!.tabId!, leaf]),
  );
  const claimed = new Set<TerminalResumeLeaf>();
  const cards: TerminalResumeCard[] = [];
  for (const group of Object.values(groups)) {
    const members = leafIdsSafe(group.root)
      .map((id) => byOldId.get(id))
      .filter((leaf): leaf is TerminalResumeLeaf => Boolean(leaf))
      .filter((leaf) => leaf.remembered?.paneGroup === group.id);
    if (members.length < 2) continue;
    members.forEach((leaf) => claimed.add(leaf));
    cards.push({ key: `group:${group.id}`, group: rememberedGroupNames(group, terminals), leaves: members });
  }
  for (const leaf of leaves) {
    if (!claimed.has(leaf)) cards.push({ key: leaf.key, leaves: [leaf] });
  }
  return cards;
}

/** The conversation a remembered terminal with no recorded session id was
 *  running, by exact terminal identity: the digest's last writer was this
 *  PTY (`surface`) in this same app launch (`instance`). That pair is unique
 *  per terminal lifetime, unlike a pty number alone (which every launch
 *  restarts at 1) or a cwd. A record without an instance proves nothing. */
export function restorableOnSurface(
  terminal: Pick<RememberedTerminal, "instance" | "ptyId" | "run">,
  restorables: Iterable<Restorable>,
): Restorable | undefined {
  if (terminal.run || !terminal.instance || terminal.ptyId == null) return undefined;
  let found: Restorable | undefined;
  for (const r of restorables) {
    if (r.digest.instance !== terminal.instance) continue;
    if (r.digest.surface !== String(terminal.ptyId)) continue;
    if (!found || (r.digest.updated ?? 0) > (found.digest.updated ?? 0)) found = r;
  }
  return found;
}

function leafIdsSafe(node: TerminalGroup["root"]): string[] {
  return node.type === "leaf"
    ? [node.tabId]
    : [...leafIdsSafe(node.first), ...leafIdsSafe(node.second)];
}
