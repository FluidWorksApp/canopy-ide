// @vitest-environment jsdom
// The real callbacks from ProjectView/index.tsx, lifted out of the source and run
// against fakes (the same approach as terminalRecovery.integration.test.ts), so the
// wiring of the squash-merge reap is exercised as written rather than re-implemented here.
import { readFileSync } from "node:fs";
import { transformWithOxc } from "vite";
import { describe, expect, it, vi } from "vitest";
import { agentWorkspaceRoot, prLanded, reapDecision } from "../../agentWorkspaceLifecycle";
import { isMergedState } from "../../prMerged";

const source = readFileSync("src/components/ProjectView/index.tsx", "utf8");

async function lift(code: string, returns: string, context: Record<string, unknown>) {
  const result = await transformWithOxc(`${code}\nreturn ${returns};`, "lifted.ts", { lang: "ts" });
  return new Function(...Object.keys(context), result.code)(...Object.values(context));
}

function callback(name: string, end: string, context: Record<string, unknown>) {
  const start = source.indexOf(`  const ${name} = useCallback(`);
  expect(start, `${name} not found in ProjectView`).toBeGreaterThan(0);
  const stop = source.indexOf(end, start);
  expect(stop, `end marker for ${name}`).toBeGreaterThan(start);
  const useCallback = (fn: unknown) => fn;
  return lift(source.slice(start, stop), name, { useCallback, ...context });
}

// ---------------------------------------------------------------- squash-merge reap

async function reap(over: { pr: string | Error; dirty?: number; head?: string }) {
  const head = over.head ?? "a".repeat(40);
  const worktree = { path: "/w/repo-wt-x", branch: "agent/claude-1", head, is_main: false, locked: null, dirty: over.dirty ?? 0 };
  const work = { branch: "agent/claude-1", dirty: over.dirty ?? 0, ahead: 2, merged: false, upstream: "origin/agent/claude-1", protected: false };
  const ipc = {
    gitWorktrees: vi.fn(async () => [worktree]),
    gitWorkAudit: vi.fn(async () => ({ items: [work] })),
    gitWorktreeRemove: vi.fn(async () => undefined),
    gitBranchDelete: vi.fn(async () => undefined),
    ghPrBranchState: vi.fn(async () => {
      if (over.pr instanceof Error) throw over.pr;
      return over.pr;
    }),
  };
  const ask = vi.fn(async () => "cancel");
  const onNotice = vi.fn();
  const fn = await callback("maybeReapAgentWorkspace", "  const maybeReapAgentWorkspaceRef", {
    agentWorkspaceRoot,
    reapDecision,
    prLanded,
    isMergedState,
    ipc,
    ask,
    onNotice,
    repoPaths: ["/w/repo"],
    tabsRef: { current: [] },
    basename: (p: string) => p.split("/").pop(),
    askDialog: (d: unknown) => d,
    runCommitPushPr: vi.fn(),
  });
  await fn("/w/repo-wt-x/app", "closed-tab");
  return { ipc, ask };
}

describe("closing an agent whose PR was squash-merged", () => {
  it("removes the workspace and branch without asking when the merged head is the local tip", async () => {
    const head = "b".repeat(40);
    const { ipc, ask } = await reap({ pr: `MERGED ${head}`, head });
    expect(ask).not.toHaveBeenCalled();
    expect(ipc.gitWorktreeRemove).toHaveBeenCalledWith("/w/repo", "/w/repo-wt-x", 0);
    expect(ipc.gitBranchDelete).toHaveBeenCalledWith("/w/repo", "agent/claude-1");
  });

  it("still asks when commits were added after the merged head", async () => {
    const { ipc, ask } = await reap({ pr: `MERGED ${"c".repeat(40)}`, head: "d".repeat(40) });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ipc.gitWorktreeRemove).not.toHaveBeenCalled();
  });

  it("still asks when the PR is open, or the state cannot be read", async () => {
    const head = "e".repeat(40);
    for (const pr of [`OPEN ${head}`, new Error("gh missing")]) {
      const { ipc, ask } = await reap({ pr, head });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ipc.gitWorktreeRemove).not.toHaveBeenCalled();
    }
  });

  it("never skips the question when there are uncommitted files", async () => {
    const head = "f".repeat(40);
    const { ipc, ask } = await reap({ pr: `MERGED ${head}`, head, dirty: 2 });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ipc.ghPrBranchState).not.toHaveBeenCalled();
    expect(ipc.gitWorktreeRemove).not.toHaveBeenCalled();
  });
});
