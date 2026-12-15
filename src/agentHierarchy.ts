// The agent hierarchy over terminal tabs. A child an agent delegated is an
// ordinary terminal tab whose spawnedTask.parentPtyId names the parent's PTY.
// This links them into a forest; the CLI itself is untouched.
import { agentIdForCommand } from "./agentIdentity";
import { tabName } from "./tabName";
import type { SubTab, TermSubTab } from "./components/ProjectView/helpers";

export interface AgentNode {
  tabId: string;
  ptyId: number | null;
  title: string;
  depth: number;
  parentTabId: string | null;
  children: AgentNode[];
  exited: boolean;
}

export const isAgentTab = (t: TermSubTab): boolean =>
  !t.run && (!!t.spawnedTask || (!t.micro && !!agentIdForCommand(t.command)));

/** Tabs linked by parentPtyId. Orphans (parent closed) become roots; a cycle
 *  is cut where it closes. `depth` is the nesting level in the forest. */
export function buildAgentHierarchy(tabs: readonly TermSubTab[]): AgentNode[] {
  const agents = tabs.filter(isAgentTab);
  const byPty = new Map<number, TermSubTab>();
  for (const t of agents) if (t.ptyId != null) byPty.set(t.ptyId, t);
  const parentOf = (t: TermSubTab): TermSubTab | null => {
    const p = t.spawnedTask ? byPty.get(t.spawnedTask.parentPtyId) : undefined;
    return p && p.id !== t.id ? p : null;
  };
  // Cut cycles: a tab whose ancestor chain returns to itself becomes a root.
  const parent = new Map<string, TermSubTab | null>();
  for (const t of agents) {
    const seen = new Set([t.id]);
    let p = parentOf(t);
    let cyclic = false;
    while (p) {
      if (seen.has(p.id)) {
        cyclic = true;
        break;
      }
      seen.add(p.id);
      p = parentOf(p);
    }
    parent.set(t.id, cyclic ? null : parentOf(t));
  }
  const nodes = new Map<string, AgentNode>();
  for (const t of agents) {
    nodes.set(t.id, {
      tabId: t.id,
      ptyId: t.ptyId,
      title: tabName(t, { agent: true }),
      depth: 0,
      parentTabId: parent.get(t.id)?.id ?? null,
      children: [],
      exited: !!t.exited,
    });
  }
  const roots: AgentNode[] = [];
  for (const t of agents) {
    const n = nodes.get(t.id)!;
    const p = n.parentTabId ? nodes.get(n.parentTabId) : undefined;
    if (p) p.children.push(n);
    else roots.push(n);
  }
  const setDepth = (n: AgentNode, d: number) => {
    n.depth = d;
    for (const c of n.children) setDepth(c, d + 1);
  };
  for (const r of roots) setDepth(r, 0);
  return roots;
}

export function flattenAgents(roots: readonly AgentNode[]): AgentNode[] {
  return roots.flatMap((r) => [r, ...flattenAgents(r.children)]);
}

/** The tree containing `tabId`, or null when it is not an agent tab. */
export function treeForTab(roots: readonly AgentNode[], tabId: string): AgentNode | null {
  return roots.find((r) => flattenAgents([r]).some((n) => n.tabId === tabId)) ?? null;
}

/** For a hidden spawned child tab, resolve the topmost still-open ancestor tab
 *  id that owns its Lineage. Returns null if the tab is not a hidden child or
 *  if its parent chain has closed (promoting the orphan to a normal tab so the
 *  user can never lose access to a live running agent). */
export function hiddenChildRootTabId(
  tabs: readonly SubTab[],
  tabId: string,
): string | null {
  const byId = new Map<string, TermSubTab>();
  const byPty = new Map<number, TermSubTab>();
  for (const t of tabs) {
    if (t.type !== "terminal") continue;
    byId.set(t.id, t);
    if (t.ptyId != null) byPty.set(t.ptyId, t);
  }
  const start = byId.get(tabId);
  if (!start?.spawnedTask?.hidden) return null;

  const seen = new Set<string>([start.id]);
  let cur: TermSubTab = start;
  let ancestor: TermSubTab | null = null;
  while (cur.spawnedTask) {
    const parent = byPty.get(cur.spawnedTask.parentPtyId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    ancestor = parent;
    cur = parent;
  }
  return ancestor ? ancestor.id : null;
}

/** True when `tab` is a hidden Lineage child whose owning parent is still open
 *  (so it belongs in the right-hand Lineage panel rather than the top strip). */
export function isHiddenLineageTab(
  tabs: readonly SubTab[],
  tab: SubTab,
): boolean {
  return (
    tab.type === "terminal" &&
    Boolean(tab.spawnedTask?.hidden) &&
    hiddenChildRootTabId(tabs, tab.id) !== null
  );
}

/** Non-exited hidden Lineage descendants owned by any root tab in `rootTabIds`.
 *  Used so a parent tab in the top strip stays in WORKING / WAITING while one
 *  of its hidden delegated children is still working or waiting on the user. */
export function hiddenLineageDescendants(
  tabs: readonly SubTab[],
  rootTabIds: ReadonlySet<string>,
): TermSubTab[] {
  if (rootTabIds.size === 0) return [];
  const out: TermSubTab[] = [];
  for (const tab of tabs) {
    if (tab.type !== "terminal" || tab.exited || !tab.spawnedTask?.hidden) continue;
    const rootId = hiddenChildRootTabId(tabs, tab.id);
    if (rootId && rootTabIds.has(rootId)) out.push(tab);
  }
  return out;
}

export type LineageThreadStatus = "running" | "waiting" | "idle" | "done" | "failed";

export interface LineageThread {
  readonly tabId: string;
  readonly ptyId: number | null;
  readonly title: string;
  readonly subtitle?: string;
  /** Agent CLI id running this thread (e.g. "claude", "agy", "codex"). */
  readonly agent?: string;
  readonly depth: number;
  readonly isRoot: boolean;
  readonly active: boolean;
  readonly status: LineageThreadStatus;
  readonly startedAt?: number;
}

/** Build the ordered thread list for the right-hand Lineage section whenever
 *  the active agent participates in a spawned parent→child hierarchy. Returns
 *  an empty list for standalone agents with no spawned children. */
export function buildLineageThreads(
  tabs: readonly TermSubTab[],
  activeTabId: string | null,
  statusFor: (tab: TermSubTab) => LineageThreadStatus,
): LineageThread[] {
  if (!activeTabId) return [];
  const roots = buildAgentHierarchy(tabs);
  const tree = treeForTab(roots, activeTabId);
  if (!tree || tree.children.length === 0) return [];
  const byId = new Map(tabs.map((t) => [t.id, t]));
  return flattenAgents([tree]).map((node) => {
    const tab = byId.get(node.tabId);
    return {
      tabId: node.tabId,
      ptyId: node.ptyId,
      title: tab?.spawnedTask?.title || node.title,
      subtitle: tab?.spawnedTask?.subtitle,
      agent: tab ? (agentIdForCommand(tab.command) ?? undefined) : undefined,
      depth: node.depth,
      isRoot: node.depth === 0,
      active: node.tabId === activeTabId,
      status: tab ? statusFor(tab) : node.exited ? "done" : "running",
      startedAt: tab?.spawnedTask?.startedAt ?? tab?.launchedAt,
    };
  });
}
