import { describe, expect, it } from "vitest";
import {
  buildAgentHierarchy,
  buildLineageThreads,
  flattenAgents,
  hiddenChildRootTabId,
  hiddenLineageDescendants,
  isHiddenLineageTab,
  lineageStatusForLife,
  stripTabMembers,
  treeForTab,
  visualTabIdFor,
} from "./agentHierarchy";
import type { TermSubTab } from "./components/ProjectView/helpers";

const tab = (id: string, ptyId: number, over: Partial<TermSubTab> = {}): TermSubTab =>
  ({ id, type: "terminal", cwd: "/repo", ptyId, command: "claude", launchTitle: id, ...over }) as TermSubTab;
const child = (id: string, ptyId: number, parentPtyId: number, depth = 1) =>
  tab(id, ptyId, { spawnedTask: { runId: "r", attemptId: id, parentPtyId, depth } });

describe("buildAgentHierarchy", () => {
  it("nests children under their parent", () => {
    const roots = buildAgentHierarchy([tab("a", 1), child("b", 2, 1), child("c", 3, 2, 2)]);
    expect(roots).toHaveLength(1);
    expect(roots[0].children[0].tabId).toBe("b");
    expect(roots[0].children[0].children[0]).toMatchObject({ tabId: "c", depth: 2, parentTabId: "b" });
  });

  it("makes an orphan a root", () => {
    const roots = buildAgentHierarchy([child("b", 2, 99)]);
    expect(roots.map((r) => r.tabId)).toEqual(["b"]);
    expect(roots[0].parentTabId).toBeNull();
  });

  it("survives a cycle", () => {
    const roots = buildAgentHierarchy([child("a", 1, 2), child("b", 2, 1)]);
    expect(flattenAgents(roots)).toHaveLength(2);
  });

  it("skips run and micro tabs and plain shells", () => {
    const roots = buildAgentHierarchy([tab("a", 1), tab("r", 2, { run: true }), tab("s", 3, { command: undefined })]);
    expect(roots.map((r) => r.tabId)).toEqual(["a"]);
  });

  it("finds the tree and parent for a child", () => {
    const roots = buildAgentHierarchy([tab("a", 1), child("b", 2, 1), tab("z", 9)]);
    const t = treeForTab(roots, "b");
    expect(t?.tabId).toBe("a");
    expect(flattenAgents([t!]).find((n) => n.tabId === "b")?.parentTabId).toBe("a");
  });

  it("includes one-shot delegated children that carry both micro and spawnedTask", () => {
    const oneShot = tab("b", 2, {
      micro: { taskId: "agent-delegation", runId: "r", attemptId: "a1" },
      spawnedTask: { runId: "r", attemptId: "a1", parentPtyId: 1, depth: 1, hidden: true },
    });
    const roots = buildAgentHierarchy([tab("a", 1), oneShot]);
    expect(roots).toHaveLength(1);
    expect(roots[0].children.map((c) => c.tabId)).toEqual(["b"]);
  });
});

describe("hidden Lineage helpers", () => {
  const hiddenChild = (
    id: string,
    ptyId: number,
    parentPtyId: number,
    depth = 1,
    extra: Partial<NonNullable<TermSubTab["spawnedTask"]>> = {},
  ) =>
    tab(id, ptyId, {
      spawnedTask: {
        runId: `run-${id}`,
        attemptId: `att-${id}`,
        parentPtyId,
        depth,
        hidden: true,
        title: `Task ${id}`,
        subtitle: "Claude Code · haiku",
        startedAt: 1000,
        ...extra,
      },
    });

  it("hides delegated children from the top bar while their parent is open, and promotes orphans", () => {
    const parent = tab("parent", 10);
    const c1 = hiddenChild("c1", 11, 10, 1);
    const c2 = hiddenChild("c2", 12, 11, 2);
    const tabs = [parent, c1, c2];

    expect(isHiddenLineageTab(tabs, parent)).toBe(false);
    expect(isHiddenLineageTab(tabs, c1)).toBe(true);
    expect(isHiddenLineageTab(tabs, c2)).toBe(true);
    expect(hiddenChildRootTabId(tabs, "c1")).toBe("parent");
    expect(hiddenChildRootTabId(tabs, "c2")).toBe("parent");

    // If the parent closes, c1 becomes a visible top-level tab while c2 stays under c1.
    const orphaned = [c1, c2];
    expect(isHiddenLineageTab(orphaned, c1)).toBe(false);
    expect(hiddenChildRootTabId(orphaned, "c1")).toBeNull();
    expect(isHiddenLineageTab(orphaned, c2)).toBe(true);
    expect(hiddenChildRootTabId(orphaned, "c2")).toBe("c1");
  });

  it("builds clickable Lineage threads for parent and child views, and stays empty for standalone agents", () => {
    const parent = tab("parent", 10);
    const c1 = hiddenChild("c1", 11, 10, 1);
    const solo = tab("solo", 20);
    const tabs = [parent, c1, solo];

    expect(buildLineageThreads(tabs, "solo", () => "idle")).toEqual([]);

    const fromParent = buildLineageThreads(tabs, "parent", (t) =>
      t.id === "c1" ? "running" : "idle",
    );
    expect(fromParent).toEqual([
      expect.objectContaining({ tabId: "parent", isRoot: true, active: true, depth: 0, status: "idle" }),
      expect.objectContaining({
        tabId: "c1",
        isRoot: false,
        active: false,
        depth: 1,
        title: "Task c1",
        subtitle: "Claude Code · haiku",
        status: "running",
      }),
    ]);

    const fromChild = buildLineageThreads(tabs, "c1", (t) =>
      t.id === "c1" ? "running" : "idle",
    );
    expect(fromChild.map((t) => ({ tabId: t.tabId, active: t.active }))).toEqual([
      { tabId: "parent", active: false },
      { tabId: "c1", active: true },
    ]);
  });

  it("collects non-exited hidden Lineage descendants so the parent tab reflects active child work", () => {
    const parent = tab("parent", 10);
    const runningChild = hiddenChild("c1", 11, 10, 1);
    const grandChild = hiddenChild("c2", 12, 11, 2);
    const exitedChild = tab("c3", 13, {
      exited: true,
      spawnedTask: { runId: "r3", attemptId: "a3", parentPtyId: 10, depth: 1, hidden: true },
    });
    const unrelated = tab("other", 20);
    const tabs = [parent, runningChild, grandChild, exitedChild, unrelated];

    expect(
      hiddenLineageDescendants(tabs, new Set(["parent"])).map((t) => t.id),
    ).toEqual(["c1", "c2"]);
    expect(hiddenLineageDescendants(tabs, new Set(["other"]))).toEqual([]);
  });

  it("resolves stripTabMembers and visualTabIdFor across split paneGroups and hidden Lineage children", () => {
    const p1 = tab("p1", 10, { paneGroup: "grp-1" });
    const p2 = tab("p2", 11, { paneGroup: "grp-1", command: undefined }); // plain shell in split
    const c1 = hiddenChild("c1", 12, 10, 1);
    const tabs = [p1, p2, c1];
    const stripTabs = [p1];

    // Agent-only membership skips plain shell p2 but keeps hidden child c1.
    expect(
      stripTabMembers(tabs, p1, { agentOnly: (t) => Boolean(t.command || t.spawnedTask) }).map((t) => t.id),
    ).toEqual(["p1", "c1"]);
    // Full membership includes split shell p2 and hidden child c1.
    expect(stripTabMembers(tabs, p1).map((t) => t.id)).toEqual(["p1", "p2", "c1"]);
    // Both p2 and hidden child c1 map visually to strip tab p1.
    expect(visualTabIdFor(tabs, stripTabs, "c1")).toBe("p1");
    expect(visualTabIdFor(tabs, stripTabs, "p2")).toBe("p1");
  });

  it("maps LifeState consistently to LineageThreadStatus", () => {
    expect(lineageStatusForLife("working")).toBe("running");
    expect(lineageStatusForLife("starting")).toBe("running");
    expect(lineageStatusForLife("waiting")).toBe("waiting");
    expect(lineageStatusForLife("idle")).toBe("idle");
    expect(lineageStatusForLife("ended", false, 0)).toBe("done");
    expect(lineageStatusForLife("working", true, 1)).toBe("failed");
  });
});
