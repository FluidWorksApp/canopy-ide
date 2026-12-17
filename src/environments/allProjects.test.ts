import { describe, expect, it } from "vitest";
import { isVisitingId, planAllWorkspaces, type MachineRead, type StoreProject } from "./allProjects";
import { repoIdFromOrigin, type RepoId } from "../machines/repoIdentity";

// The window is on a workspace ("box"); the desktop ("laptop") is another
// machine. Names and paths are made up.
const repo = (slug: string): RepoId => ({ host: "github.com", slug });
const REPOS: Record<string, RepoId> = {
  "/w/side/alpha": repo("acme/alpha"),
  "/w/side/beta": repo("acme/Beta"),
  "/w/apps": repo("acme/apps"),
  "/w/main-b": repo("acme/main"),
  "/w/main-a": repo("acme/main"),
  "/w/tool": repo("acme/tool"),
  "/u/dev/alpha": repo("acme/alpha"),
  "/u/dev/beta": repo("acme/beta"),
  "/u/dev/apps": repo("acme/apps"),
  "/u/dev/main": repo("acme/main"),
  "/u/dev/tool": repo("acme/tool"),
  "/u/dev/solo": repo("acme/solo"),
};
const reposOf = async (_env: string, p: StoreProject) =>
  p.components.flatMap((c) => (REPOS[c.path] ? [REPOS[c.path]] : []));

const box: StoreProject[] = [
  { id: "b-ws", name: "Scratch", components: [{ id: "c", label: "c", path: "/w/apps" }] },
  { id: "b-main-1", name: "Main", components: [{ id: "c", label: "c", path: "/w/main-a" }] },
  // A copy of the laptop's "Side" with two of its four folders.
  { id: "b-side", name: "Side", components: [{ id: "c", label: "c", path: "/w/side/alpha" }, { id: "c", label: "c", path: "/w/side/beta" }], mirroredFrom: "l-side" },
  // A second "Main" on the same machine, copied from the laptop's.
  { id: "b-main-2", name: "Main", components: [{ id: "c", label: "c", path: "/w/main-b" }], mirroredFrom: "l-main" },
  { id: "b-tool", name: "Tool", components: [{ id: "c", label: "c", path: "/w/tool" }] },
];

const laptop: MachineRead = {
  env: "local",
  name: "This Mac",
  openIds: ["l-side", "l-main", "l-tool", "l-solo"],
  projects: [
    // A plain folder holding checkouts: the folder itself is no repository.
    { id: "l-side", name: "Side", components: [{ id: "c", label: "c", path: "/u/dev/alpha" }, { id: "c", label: "c", path: "/u/dev/beta" }, { id: "c", label: "c", path: "/u/dev/apps" }] },
    { id: "l-main", name: "Main", components: [{ id: "c", label: "c", path: "/u/dev/main" }] },
    { id: "l-tool", name: "Tool", components: [{ id: "c", label: "c", path: "/u/dev/tool" }] },
    { id: "l-solo", name: "Solo", components: [{ id: "c", label: "c", path: "/u/dev/solo" }] },
    { id: "l-closed", name: "Closed", components: [{ id: "c", label: "c", path: "/u/dev/closed" }] },
  ],
  sessions: [
    { id: 1, cwd: "/u/dev/apps", title: "agent in apps" },
    { id: 2, cwd: "/u/dev/main/src", title: "agent in main" },
    { id: 3, cwd: "/u/dev/tool-wt-fix", title: "worktree agent" },
    { id: 4, cwd: "/u/dev/solo", title: "solo agent" },
    { id: 5, cwd: "/tmp", title: "loose shell" },
    { id: 6, cwd: "/u/dev/closed", title: "closed project agent" },
  ],
};

const ids = (list: { session: { id: number } }[] | undefined) => (list ?? []).map((s) => s.session.id).sort((a, b) => a - b);

describe("planAllWorkspaces", () => {
  it("routes each component by Git even when its project has a mirror", async () => {
    const plan = await planAllWorkspaces(box, [laptop], reposOf);
    expect(ids(plan.joins.get("b-ws"))).toEqual([1]);
    expect(plan.joins.get("b-side")).toBeUndefined();
  });

  it("uses the copy to break a tie between two projects with the same origin", async () => {
    const plan = await planAllWorkspaces(box, [laptop], reposOf);
    expect(ids(plan.joins.get("b-main-2"))).toEqual([2]);
    expect(plan.joins.get("b-main-1")).toBeUndefined();
  });

  it("falls back to shared repositories, and folds a worktree onto its checkout", async () => {
    const plan = await planAllWorkspaces(box, [laptop], reposOf);
    expect(ids(plan.joins.get("b-tool"))).toEqual([3]);
  });

  it("shows a project only the other machine has as its own, live or merely open", async () => {
    const plan = await planAllWorkspaces(box, [laptop], reposOf);
    const solo = plan.visiting.find((v) => v.name === "Solo");
    expect(solo && isVisitingId(solo.id)).toBe(true);
    expect(ids(solo?.sessions)).toEqual([4]);
    expect(solo?.machines).toEqual(["This Mac"]);
    // Closed on the laptop but running something: still shown.
    expect(ids(plan.visiting.find((v) => v.name === "Closed")?.sessions)).toEqual([6]);
  });

  it("places every terminal in at most one project, and drops ones in no project", async () => {
    const plan = await planAllWorkspaces(box, [laptop], reposOf);
    const all = [...[...plan.joins.values()].flat(), ...plan.visiting.flatMap((v) => v.sessions)].map((s) => s.session.id);
    expect(all.sort()).toEqual([1, 2, 3, 4, 6]);
  });

  it("shows the same project from two other machines once", async () => {
    const other: MachineRead = {
      env: "remote:w2",
      name: "w2",
      openIds: ["w2-solo"],
      projects: [{ id: "w2-solo", name: "Solo copy", components: [{ id: "c", label: "c", path: "/x/solo" }], mirroredFrom: "l-solo" }],
      sessions: [{ id: 9, cwd: "/x/solo/a" }],
    };
    const plan = await planAllWorkspaces(box, [laptop, other], reposOf);
    const solos = plan.visiting.filter((v) => v.id === "all:l-solo");
    expect(solos).toHaveLength(1);
    expect(ids(solos[0].sessions)).toEqual([4, 9]);
    expect(solos[0].machines).toEqual(["This Mac", "w2"]);
  });

  it("remembers a visiting project's id on this Mac, and only this Mac's", async () => {
    const other: MachineRead = {
      env: "remote:w2",
      name: "w2",
      openIds: ["w2-only"],
      projects: [{ id: "w2-only", name: "Only there", components: [{ id: "c", label: "c", path: "/x/only" }] }],
      sessions: [],
    };
    const plan = await planAllWorkspaces(box, [other, laptop], reposOf);
    expect(plan.visiting.find((v) => v.id === "all:l-solo")?.thisMacId).toBe("l-solo");
    expect(plan.visiting.find((v) => v.name === "Only there")?.thisMacId).toBeUndefined();
  });

  it("keeps a mirrored open project together when no origin is available", async () => {
    const asked: string[] = [];
    const plan = await planAllWorkspaces(
      [{ id: "p", name: "P", components: [{ id: "c", label: "c", path: "/a" }] }],
      [{ env: "remote:x", name: "x", openIds: ["c"], projects: [{ id: "c", name: "P", components: [{ id: "c", label: "c", path: "/b" }], mirroredFrom: "p" }], sessions: [] }],
      async (env, p) => {
        asked.push(`${env}:${p.id}`);
        return [];
      },
    );
    expect(asked).toEqual(["remote:x:c"]);
    expect(plan.visiting).toEqual([]);
    expect(plan.joinMachines.get("p")?.[0].env).toBe("remote:x");
  });

  it("merges git worktrees and branches outside saved project folders into the matching primary project", async () => {
    const dirRepos: Record<string, RepoId> = {
      "/Users/dev/.claude/worktrees/fix-scroll": repo("acme/tool"),
      "/home/ubuntu/.codex/worktrees/feat-x": repo("acme/tool"),
      "/tmp/scratch": null as never,
    };
    const remote: MachineRead = {
      env: "remote:linux-1",
      name: "linux-1",
      openIds: [],
      projects: [],
      sessions: [
        { id: 10, cwd: "/Users/dev/.claude/worktrees/fix-scroll", title: "claude wt" },
        { id: 11, cwd: "/home/ubuntu/.codex/worktrees/feat-x", title: "codex wt" },
        { id: 12, cwd: "/tmp/scratch", title: "non-git shell" },
      ],
    };
    const plan = await planAllWorkspaces(
      box,
      [remote],
      reposOf,
      "primary",
      async (_env, dir) => dirRepos[dir] ?? null,
    );
    expect(ids(plan.joins.get("b-tool"))).toEqual([10, 11]);
    expect(plan.joinMachines.get("b-tool")?.map((b) => b.env)).toEqual(["remote:linux-1"]);
    expect(plan.visiting).toEqual([]);
  });

  it("merges two other machines sharing a parent git repo into one visiting project without mirroredFrom", async () => {
    const macMini: MachineRead = {
      env: "remote:mac-mini",
      name: "Mac mini",
      openIds: ["m-solo"],
      projects: [{ id: "m-solo", name: "Solo on mini", components: [{ id: "c", label: "c", path: "/mini/solo" }] }],
      sessions: [{ id: 21, cwd: "/mini/solo", title: "mini agent" }],
    };
    const extendedReposOf = async (_env: string, p: StoreProject) =>
      p.components.flatMap((c) => {
        if (c.path === "/mini/solo") return [repo("acme/solo")];
        return REPOS[c.path] ? [REPOS[c.path]] : [];
      });
    const plan = await planAllWorkspaces(box, [laptop, macMini], extendedReposOf);
    const solos = plan.visiting.filter((v) => v.name === "Solo" || v.name === "Solo on mini");
    expect(solos).toHaveLength(1);
    expect(ids(solos[0].sessions)).toEqual([4, 21]);
    expect(solos[0].machines).toEqual(["This Mac", "Mac mini"]);
    expect(solos[0].machineBadges?.map((b) => b.env)).toEqual(["local", "remote:mac-mini"]);
    expect(solos[0].machineBadges?.[0].color).not.toBe(solos[0].machineBadges?.[1].color);
  });

  it("routes terminals inside a non-git parent wrapper folder to their matching repo projects", async () => {
    const linux: MachineRead = {
      env: "remote:aws",
      name: "aws",
      openIds: ["aws-ws"],
      projects: [{ id: "aws-ws", name: "Workspace", components: [{ id: "c", label: "c", path: "/home/ubuntu/workspace" }] }],
      sessions: [
        { id: 31, cwd: "/home/ubuntu/workspace/tool-branch", title: "tool work" },
        { id: 32, cwd: "/home/ubuntu/workspace/new-repo", title: "new repo work" },
      ],
    };
    const dirRepos: Record<string, RepoId> = {
      "/home/ubuntu/workspace/tool-branch": repo("acme/tool"),
      "/home/ubuntu/workspace/new-repo": repo("acme/brand-new"),
    };
    const plan = await planAllWorkspaces(
      box,
      [linux],
      reposOf,
      "primary",
      async (_env, dir) => dirRepos[dir] ?? null,
    );
    expect(ids(plan.joins.get("b-tool"))).toEqual([31]);
    const brandNew = plan.visiting.find((v) => v.name === "Workspace");
    expect(brandNew?.machines).toEqual(["aws"]);
    const matched = await planAllWorkspaces(box, [{ ...linux, sessions: linux.sessions.slice(0, 1) }],
      reposOf, "primary", async (_env, dir) => dirRepos[dir] ?? null);
    expect(matched.visiting).toEqual([]);
    expect(ids(brandNew?.sessions)).toEqual([32]);
  });

  it.each([["local", "remote:mini"], ["remote:mini", "local"]])(
    "splits incoming agents across the open projects on %s and badges only the unmatched group",
    async (active, env) => {
      const incoming: MachineRead = {
        env, name: "Source", projects: [laptop.projects[0]], openIds: ["l-side"],
        sessions: [{ id: 1, cwd: "/u/dev/apps" }, { id: 2, cwd: "/u/dev/alpha" },
          { id: 3, cwd: "/u/dev/beta" }],
      };
      const plan = await planAllWorkspaces(box, [incoming], reposOf, active, async (machine, dir) => {
        expect(machine).toBe(env);
        return repoIdFromOrigin(dir.endsWith("apps") ? "git@github.com:acme/apps.git" :
          dir.endsWith("alpha") ? "https://github.com/acme/Alpha.git" : "https://github.com/other/beta");
      });
      expect(ids(plan.joins.get("b-ws"))).toEqual([1]);
      expect(ids(plan.joins.get("b-side"))).toEqual([2]);
      expect(plan.visiting).toMatchObject([{ name: "Side", machineBadges: [{ env }],
        sessions: [{ env, session: { id: 3 } }] }]);
    },
  );

  it("joins only the shared repo across visitors and keeps identical session IDs on different machines", async () => {
    const other: MachineRead = {
      env: "remote:mini", name: "Mini", openIds: ["mixed"],
      projects: [{ id: "mixed", name: "Mixed", components: [
        { id: "api", label: "api", path: "/mini/api" },
        { id: "extra", label: "extra", path: "/mini/extra" },
      ] }],
      sessions: [{ id: 4, cwd: "/mini/api" }, { id: 5, cwd: "/mini/extra" }],
    };
    const plan = await planAllWorkspaces(box, [laptop, other], reposOf, "primary",
      async (env, dir) => env === other.env ? repo(dir.endsWith("api") ? "acme/solo" : "acme/extra") : null);
    expect(plan.visiting.find((v) => v.name === "Solo")?.sessions.map((s) => [s.env, s.session.id]))
      .toEqual([["local", 4], ["remote:mini", 4]]);
    expect(ids(plan.visiting.find((v) => v.name === "Mixed")?.sessions)).toEqual([5]);
  });
});
