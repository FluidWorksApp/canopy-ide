// "All workspaces": every running machine's projects and terminals in one strip.
//
// The window has one machine of its own (the primary): its open projects are
// the strip's own. Every other reachable machine is read (its project store
// and its live terminals) and merged by git repository so worktrees, branches,
// and independent checkouts of the same parent repository all land in one
// single project rail:
//
//   1. Explicit project identity (a mirrored/linked copy from placement/
//      identity.ts) wins immediately without querying git remotes.
//   2. Otherwise, projects and live terminals match by their parent git
//      repository (`sameRepoId`), regardless of folder name, branch, or
//      worktree path (`.claude/worktrees`, `~/.codex/worktrees`, `-wt-`, etc.).
//   3. A project or repo-backed terminal with no match on the primary becomes
//      a visiting project in the strip, deduplicated across all other machines
//      by identity OR shared parent git repository.
//
// Nothing here is saved: the plan is rebuilt from the machines every pass.
import { canonicalProjectId, counterpartOf } from "../placement/identity";
import { projectForTerminalCwd } from "../terminalAttachmentQueue";
import { sameRepoId, type RepoId } from "../machines/repoIdentity";
import { THIS_MAC_ENV, type MachineSession } from "./allWorkspaceTabs";
import { workspaceColor } from "./workspaceColors";

export interface StoreProject {
  id: string;
  name: string;
  components: { id: string; label: string; path: string }[];
  mirroredFrom?: string;
  mirrorIncomplete?: boolean;
  linkedTo?: { env: string; id: string }[];
}

/** One other machine as read this pass. */
export interface MachineRead {
  /** "local" (this Mac, while the window is on a workspace) or "remote:<id>". */
  env: string;
  /** Short label for its tabs. */
  name: string;
  projects: StoreProject[];
  /** The projects open on that machine. */
  openIds: string[];
  sessions: MachineSession[];
}

/** A live terminal on another machine, and where it comes from. */
export interface ForeignSession {
  env: string;
  machineName: string;
  session: MachineSession;
}

/** Visual identity for a machine contributing to a project tab. */
export interface MachineBadgeInfo {
  env: string;
  name: string;
  color: string;
}

/** A project only other machines have. */
export interface VisitingProject {
  /** Stable across passes: "all:" + the project's or repo's identity. */
  id: string;
  name: string;
  /** The machines it is on, by label, in the order read. */
  machines: string[];
  /** Per-machine color identity, parallel to `machines`. */
  machineBadges?: MachineBadgeInfo[];
  sessions: ForeignSession[];
  /** Its id in this Mac's own project list, when this Mac has it. The window
   *  can open it there in full instead of showing it as a visitor. */
  thisMacId?: string;
}

export interface AllPlan {
  /** Primary project id → the other machines' terminals that belong to it. */
  joins: Map<string, ForeignSession[]>;
  /** Primary project id → other machines that match or run work in it. */
  joinMachines: Map<string, MachineBadgeInfo[]>;
  visiting: VisitingProject[];
}

export const VISITING_PREFIX = "all:";
export const isVisitingId = (id: string | null | undefined): boolean => !!id && id.startsWith(VISITING_PREFIX);

/** The repositories of one project on one machine (any order, no duplicates needed). */
export type ReposOf = (env: string, project: StoreProject) => Promise<RepoId[]>;

/** The parent git repository of a directory on one machine (handles worktrees,
 *  subdirectories, and ad-hoc checkouts). */
export type RepoOfDir = (env: string, dir: string) => Promise<RepoId | null>;

const usable = (p: StoreProject) => !p.mirrorIncomplete && Array.isArray(p.components);

function overlap(a: readonly RepoId[], b: readonly RepoId[]): number {
  let n = 0;
  for (const repo of a) if (b.some((other) => sameRepoId(repo, other))) n++;
  return n;
}

function repoDisplayName(repo: RepoId): string {
  const clean = repo.slug.replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return (slash >= 0 ? clean.slice(slash + 1) : clean) || repo.slug;
}

function addUniqueBadge(list: MachineBadgeInfo[], machine: Pick<MachineRead, "env" | "name">): void {
  if (list.some((b) => b.env === machine.env)) return;
  list.push({ env: machine.env, name: machine.name, color: workspaceColor(machine.env) });
}

function mergeRepos(target: RepoId[], incoming: readonly RepoId[]): void {
  for (const repo of incoming) {
    if (!target.some((existing) => sameRepoId(existing, repo))) target.push(repo);
  }
}

interface InternalVisiting extends VisitingProject {
  machineBadges: MachineBadgeInfo[];
  sources: StoreProject[];
  repos: RepoId[];
}

interface OrphanSession {
  machine: MachineRead;
  foreign: ForeignSession;
  fallbackProject?: StoreProject;
  resolvedRepo?: RepoId | null;
}

/** Build the plan. `primary` is the window's open project list; `reposOf`
 *  answers project repositories and is only asked when identity found nothing;
 *  `repoOfDir` resolves any terminal cwd (worktrees, branches, ad-hoc clones)
 *  to its parent git repository. */
export async function planAllWorkspaces(
  primary: readonly StoreProject[],
  others: readonly MachineRead[],
  reposOf: ReposOf,
  primaryEnv = "primary",
  repoOfDir?: RepoOfDir,
): Promise<AllPlan> {
  const joins = new Map<string, ForeignSession[]>();
  const joinMachines = new Map<string, MachineBadgeInfo[]>();
  const visiting: InternalVisiting[] = [];
  const primaryProjects = primary.filter(usable);
  const placedSessions = new Set<string>();
  const orphans: OrphanSession[] = [];

  const sessionKey = (env: string, id: number) => `${env}:${id}`;
  const markPlaced = (foreign: ForeignSession): boolean => {
    const key = sessionKey(foreign.env, foreign.session.id);
    if (placedSessions.has(key)) return false;
    placedSessions.add(key);
    return true;
  };

  const addJoinMachine = (projectId: string, machine: Pick<MachineRead, "env" | "name">) => {
    const list = joinMachines.get(projectId) ?? [];
    addUniqueBadge(list, machine);
    joinMachines.set(projectId, list);
  };

  const addJoinSessions = (
    projectId: string,
    machine: Pick<MachineRead, "env" | "name">,
    sessions: readonly ForeignSession[],
  ) => {
    addJoinMachine(projectId, machine);
    const fresh = sessions.filter(markPlaced);
    if (!fresh.length) return;
    joins.set(projectId, [...(joins.get(projectId) ?? []), ...fresh]);
  };

  let primaryRepos: Map<string, RepoId[]> | null = null;
  const reposOfPrimary = async () => {
    if (primaryRepos) return primaryRepos;
    const entries = await Promise.all(
      primaryProjects.map(async (p) => [p.id, await reposOf(primaryEnv, p).catch(() => [])] as const),
    );
    primaryRepos = new Map(entries);
    return primaryRepos;
  };

  const primaryByRepo = async (repo: RepoId): Promise<StoreProject | undefined> => {
    const repos = await reposOfPrimary();
    for (const candidate of primaryProjects) {
      if ((repos.get(candidate.id) ?? []).some((r) => sameRepoId(r, repo))) return candidate;
    }
    return undefined;
  };

  const dirRepoCache = new Map<string, Promise<RepoId | null>>();
  const resolveDirRepo = (env: string, cwd: string | undefined): Promise<RepoId | null> => {
    if (!repoOfDir || !cwd) return Promise.resolve(null);
    const key = `${env}\0${cwd}`;
    let pending = dirRepoCache.get(key);
    if (!pending) {
      pending = repoOfDir(env, cwd).catch(() => null);
      dirRepoCache.set(key, pending);
    }
    return pending;
  };

  const mergeVisitingProject = (
    project: StoreProject,
    machine: MachineRead,
    mineRepos: readonly RepoId[],
    sessions: readonly ForeignSession[],
  ): InternalVisiting => {
    const fresh = sessions.filter(markPlaced);
    const existing =
      visiting.find((v) => v.sources.some((s) => s === project || counterpartOf(project, [s]) === s)) ??
      (mineRepos.length > 0 ? visiting.find((v) => overlap(mineRepos, v.repos) > 0) : undefined);
    const thisMac = machine.env === THIS_MAC_ENV ? project.id : undefined;
    if (existing) {
      if (!existing.machines.includes(machine.name)) existing.machines.push(machine.name);
      addUniqueBadge(existing.machineBadges, machine);
      existing.sessions.push(...fresh);
      if (!existing.sources.includes(project)) existing.sources.push(project);
      mergeRepos(existing.repos, mineRepos);
      existing.thisMacId ??= thisMac;
      return existing;
    }
    const entry: InternalVisiting = {
      id: `${VISITING_PREFIX}${canonicalProjectId(project)}`,
      name: project.name,
      machines: [machine.name],
      machineBadges: [{ env: machine.env, name: machine.name, color: workspaceColor(machine.env) }],
      sessions: [...fresh],
      sources: [project],
      repos: [...mineRepos],
      ...(thisMac ? { thisMacId: thisMac } : {}),
    };
    visiting.push(entry);
    return entry;
  };

  // Pass 1: classify each machine's saved projects (and the sessions inside them).
  for (const machine of others) {
    const projects = machine.projects.filter(usable);
    const byProject = new Map<string, ForeignSession[]>();
    for (const session of machine.sessions) {
      if (!session.cwd) continue;
      const foreign: ForeignSession = { env: machine.env, machineName: machine.name, session };
      const id = projectForTerminalCwd(projects, session.cwd);
      if (!id) {
        if (repoOfDir) orphans.push({ machine, foreign });
        continue;
      }
      const list = byProject.get(id) ?? [];
      list.push(foreign);
      byProject.set(id, list);
    }
    // Open projects show even with nothing running; live ones show even when closed.
    const open = new Set(machine.openIds);
    const shown = projects.filter((p) => open.has(p.id) || byProject.has(p.id));
    for (const project of shown) {
      const sessions = byProject.get(project.id) ?? [];
      // 1. Explicit identity (mirrored/linked copy) wins immediately without querying git.
      const byIdentity = counterpartOf(project, primaryProjects);
      if (byIdentity) {
        addJoinSessions(byIdentity.id, machine, sessions);
        continue;
      }
      // 2. Match by shared parent git repositories.
      const mine = await reposOf(machine.env, project).catch(() => []);
      let target: StoreProject | undefined;
      if (mine.length) {
        const repos = await reposOfPrimary();
        let best = 0;
        for (const candidate of primaryProjects) {
          const n = overlap(mine, repos.get(candidate.id) ?? []);
          if (n > best) {
            best = n;
            target = candidate;
          }
        }
      }
      // When a terminal lives inside an unmirrored folder (e.g. a parent
      // `/workspace` folder holding multiple clones, or a nested checkout),
      // let its own parent git repository route it directly to the matching
      // project rail rather than trapping it under the wrapper folder.
      const remaining: ForeignSession[] = [];
      if (repoOfDir && sessions.length > 0) {
        for (const foreign of sessions) {
          const sRepo = await resolveDirRepo(machine.env, foreign.session.cwd);
          if (sRepo) {
            const direct = await primaryByRepo(sRepo);
            if (direct) {
              addJoinSessions(direct.id, machine, [foreign]);
              continue;
            }
            if (!target && (mine.length === 0 || !mine.some((r) => sameRepoId(r, sRepo)))) {
              orphans.push({ machine, foreign, fallbackProject: project, resolvedRepo: sRepo });
              continue;
            }
          }
          remaining.push(foreign);
        }
      } else {
        remaining.push(...sessions);
      }

      if (target) {
        addJoinSessions(target.id, machine, remaining);
        continue;
      }
      // Only create/keep a visiting tab if the project is open on that machine
      // or still has sessions that were not routed directly to another repo.
      if (open.has(project.id) || remaining.length > 0) {
        mergeVisitingProject(project, machine, mine, remaining);
      }
    }
  }

  // Pass 2: route worktrees, branches, and ad-hoc git checkouts outside any
  // saved project folder by their parent git repository.
  if (repoOfDir && orphans.length > 0) {
    for (const orphan of orphans) {
      const { machine, foreign, fallbackProject } = orphan;
      if (placedSessions.has(sessionKey(foreign.env, foreign.session.id))) continue;
      const sRepo =
        orphan.resolvedRepo !== undefined
          ? orphan.resolvedRepo
          : await resolveDirRepo(machine.env, foreign.session.cwd);
      if (sRepo) {
        const direct = await primaryByRepo(sRepo);
        if (direct) {
          addJoinSessions(direct.id, machine, [foreign]);
          continue;
        }
        const existing = visiting.find((v) => v.repos.some((r) => sameRepoId(r, sRepo)));
        if (existing) {
          if (markPlaced(foreign)) {
            if (!existing.machines.includes(machine.name)) existing.machines.push(machine.name);
            addUniqueBadge(existing.machineBadges, machine);
            existing.sessions.push(foreign);
          }
          continue;
        }
        if (markPlaced(foreign)) {
          visiting.push({
            id: `${VISITING_PREFIX}repo:${sRepo.host.toLowerCase()}/${sRepo.slug.toLowerCase()}`,
            name: repoDisplayName(sRepo),
            machines: [machine.name],
            machineBadges: [{ env: machine.env, name: machine.name, color: workspaceColor(machine.env) }],
            sessions: [foreign],
            sources: [],
            repos: [sRepo],
          });
        }
        continue;
      }
      if (fallbackProject) {
        mergeVisitingProject(fallbackProject, machine, [], [foreign]);
      }
    }
  }

  return {
    joins,
    joinMachines,
    visiting: visiting.map(({ sources: _sources, repos: _repos, ...rest }) => rest),
  };
}
