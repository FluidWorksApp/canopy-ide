// "All workspaces": every running machine's projects and terminals in one strip.
//
// The window has one machine of its own (the primary): its open projects are
// the strip's own. Every other reachable machine is read (its project store
// and its live terminals) and merged by git repository so worktrees, branches,
// and independent checkouts of the same parent repository all land in one
// single project rail:
//
// Each agent follows its own Git origin. A linked copy breaks ties or
// supplies a fallback when Git is unavailable. Only unmatched agents
// need a visiting project, labelled with their source machine.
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
}

/** Build the plan. `primary` is the window's open project list; `reposOf`
 *  answers project or individual component repositories;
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

  const primaryByRepo = async (repo: RepoId, preferred?: StoreProject): Promise<StoreProject | undefined> => {
    const repos = await reposOfPrimary();
    if (preferred && repos.get(preferred.id)?.some((r) => sameRepoId(r, repo))) return preferred;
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
    const existing = visiting.find((v) => overlap(mineRepos, v.repos) > 0) ??
      visiting.find((v) => (!mineRepos.length || !v.repos.length) &&
        v.sources.some((s) => counterpartOf(project, [s]) === s));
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
    const id = `${VISITING_PREFIX}${canonicalProjectId(project)}`;
    const entry: InternalVisiting = {
      id: visiting.some((v) => v.id === id) ? `${id}:${machine.env}:${project.id}` : id,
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
      const copy = counterpartOf(project, primaryProjects);
      if (!sessions.length) {
        const repos = await reposOf(machine.env, project).catch(() => []);
        let matched = false;
        for (const repo of repos) {
          const target = await primaryByRepo(repo, copy);
          if (target) {
            addJoinMachine(target.id, machine);
            matched = true;
          }
        }
        if (!repos.length && copy) addJoinMachine(copy.id, machine);
        else if (!matched) mergeVisitingProject(project, machine, repos, []);
        continue;
      }

      // A terminal can be in a nested checkout. If its cwd lookup fails,
      // consult only its deepest owning component, never a sibling's origin.
      const roots = project.components.map((c) => ({ id: c.path, components: [c] }));
      const origins = await Promise.all(sessions.map(async ({ session }) => {
        const repo = await resolveDirRepo(machine.env, session.cwd);
        if (repo || !session.cwd) return repo;
        const path = projectForTerminalCwd(roots, session.cwd);
        const root = roots.find((r) => r.id === path);
        if (!root) return null;
        const found = await reposOf(machine.env, { ...project, components: root.components }).catch(() => []);
        return found[0] ?? null;
      }));
      const remaining: ForeignSession[] = [];
      const unmatched: RepoId[] = [];
      for (const [index, foreign] of sessions.entries()) {
        const repo = origins[index];
        const target = repo ? await primaryByRepo(repo, copy) : copy;
        if (target) {
          addJoinSessions(target.id, machine, [foreign]);
        } else if (repo && visiting.some((v) => v.repos.some((r) => sameRepoId(r, repo)))) {
          // A shared checkout can join an earlier visitor without taking
          // unrelated agents from this machine along with it.
          mergeVisitingProject(project, machine, [repo], [foreign]);
        } else {
          remaining.push(foreign);
          if (repo) mergeRepos(unmatched, [repo]);
        }
      }
      if (remaining.length) mergeVisitingProject(project, machine, unmatched, remaining);
    }
  }

  // Pass 2: route worktrees, branches, and ad-hoc git checkouts outside any
  // saved project folder by their parent git repository.
  if (repoOfDir && orphans.length > 0) {
    for (const orphan of orphans) {
      const { machine, foreign } = orphan;
      if (placedSessions.has(sessionKey(foreign.env, foreign.session.id))) continue;
      const sRepo = await resolveDirRepo(machine.env, foreign.session.cwd);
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
    }
  }

  return {
    joins,
    joinMachines,
    visiting: visiting.map(({ sources: _sources, repos: _repos, ...rest }) => rest),
  };
}
