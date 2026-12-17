// Reads every reachable machine for "All workspaces" and plans where each of
// their projects and terminals goes (allProjects.ts). One poller for the
// window, running all machine reads in parallel with incremental publishing so
// an offline or sleeping host never blocks the rest of the strip.
//
// Running machines only: reading one never wakes or resumes a cloud VM.
import { useEffect, useRef, useState } from "react";
import { invoke as hostInvoke, isRemoteHost, isWorkspaceHost } from "../host";
import { nativeHost } from "../host/native";
import { activeWorkspace } from "../remoteExecution/workspace";
import { peekMachines, savedMachines } from "../machines/inventory";
import { repoResolver, type RepoMachine } from "../machines/repoIdentity";
import { connectMachine, joinThisMac, leaveThisMac } from "./live";
import { machineBadge, parseMachineSessions, THIS_MAC_ENV, workspacesToJoin } from "./allWorkspaceTabs";
import { planAllWorkspaces, type AllPlan, type MachineRead, type StoreProject } from "./allProjects";

const POLL_MS = 15_000;
const READ_TIMEOUT_MS = 8_000;
// Connecting includes reading the saved credential and opening the runner.
// Allow each step a read budget while other machines publish independently.
const CONNECT_TIMEOUT_MS = 2 * READ_TIMEOUT_MS;
/** Back off after consecutive failures. */
const UNREACHABLE_MS = 60_000;

export const EMPTY_PLAN: AllPlan = { joins: new Map(), joinMachines: new Map(), visiting: [] };

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export function withTimeout<T>(run: Promise<T>, ms = READ_TIMEOUT_MS, stage = "request"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    run,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${stage} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function parseStorePayload(text: unknown): { projects: StoreProject[]; openIds: string[] } {
  try {
    const store = (typeof text === "string" ? JSON.parse(text) : text) as {
      projects?: StoreProject[];
      openIds?: string[];
    } | null;
    return {
      projects: Array.isArray(store?.projects) ? store.projects : [],
      openIds: Array.isArray(store?.openIds) ? store.openIds : [],
    };
  } catch {
    return { projects: [], openIds: [] };
  }
}

/** A machine's store and live terminals. Tolerates partial failure (e.g. a
 *  missing store while live terminals exist) and throws only when neither
 *  command can be read. */
export async function readMachine(env: string, name: string, invoke: Invoke, timeoutMs = READ_TIMEOUT_MS, previous?: MachineRead): Promise<MachineRead> {
  const [storeResult, statsResult] = await Promise.allSettled([
    withTimeout(invoke<string>("store_load"), timeoutMs, "store_load"),
    withTimeout(invoke<unknown>("pty_stats"), timeoutMs, "pty_stats"),
  ]);
  if (storeResult.status === "rejected" && statsResult.status === "rejected") {
    throw new Error(`store_load: ${storeResult.reason}, pty_stats: ${statsResult.reason}`);
  }
  const { projects, openIds } =
    storeResult.status === "fulfilled" ? parseStorePayload(storeResult.value) : previous ?? { projects: [], openIds: [] };
  const sessions = statsResult.status === "fulfilled" ? parseMachineSessions(statsResult.value) : previous?.sessions ?? [];
  return {
    env,
    name: machineBadge(name),
    projects,
    openIds,
    sessions,
  };
}

/** Reads of machines, kept: a machine that misses one pass (a slow answer, a
 *  dropped connection) keeps what it showed last time, so its projects do not
 *  vanish from the strip and come back. Retry on the next poll after one miss, then back off for
 *  `UNREACHABLE_MS`; one that is no longer running is simply not asked. */
export class MachineReads<M> {
  private readonly last = new Map<string, { read: MachineRead; machine: M }>();
  private readonly retryAt = new Map<string, number>();
  private readonly now: () => number;
  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  peek(key: string) {
    return this.last.get(key);
  }

  async get(key: string, run: () => Promise<{ read: MachineRead; machine: M }>): Promise<{ read: MachineRead; machine: M } | undefined> {
    if ((this.retryAt.get(key) ?? 0) > this.now()) return this.last.get(key);
    try {
      const fresh = await run();
      this.last.set(key, fresh);
      this.retryAt.delete(key);
      return fresh;
    } catch (error) {
      const delay = this.retryAt.has(key) ? UNREACHABLE_MS : POLL_MS / 2;
      this.retryAt.set(key, this.now() + delay);
      console.warn(`[all-workspaces] could not read ${key}: ${String((error as Error)?.message ?? error)}`);
      return this.last.get(key);
    }
  }
}

export interface MachineTarget<M> {
  key: string;
  env: string;
  load: () => Promise<{ read: MachineRead; machine: M }>;
}

/** Run every machine read in parallel, invoking `onProgress` as each machine
 *  resolves in stable target order so fast machines show immediately even when
 *  another machine is offline or timing out. */
export async function readTargetsInParallel<M>(
  targets: readonly MachineTarget<M>[],
  memory: MachineReads<M>,
  onProgress: (reads: MachineRead[], machines: Map<string, M>) => void,
): Promise<{ reads: MachineRead[]; machines: Map<string, M> }> {
  const results = new Map<string, { read: MachineRead; machine: M }>();
  const snapshot = () => {
    const reads: MachineRead[] = [];
    const machines = new Map<string, M>();
    for (const target of targets) {
      const got = results.get(target.env) ?? memory.peek(target.key);
      if (!got) continue;
      reads.push(got.read);
      machines.set(target.env, got.machine);
    }
    return { reads, machines };
  };

  await Promise.allSettled(
    targets.map(async (target) => {
      const got = await memory.get(target.key, target.load);
      if (!got) return;
      results.set(target.env, got);
      const current = snapshot();
      onProgress(current.reads, current.machines);
    }),
  );

  return snapshot();
}

/** Same plan? Compared by what the strip shows, so an unchanged pass does not re-render. */
function planKey(plan: AllPlan): string {
  const joins = [...plan.joins].map(([id, list]) => `${id}=${list.map((s) => `${s.env}:${s.session.id}:${s.session.cwd ?? ""}:${s.session.title ?? ""}`).join(",")}`);
  const joinMachines = [...plan.joinMachines].map(([id, list]) => `${id}:${list.map((b) => `${b.env}:${b.name}:${b.color}`).join(",")}`);
  const visiting = plan.visiting.map(
    (v) =>
      `${v.id}|${v.name}|${v.machines.join(",")}|${(v.machineBadges ?? []).map((b) => `${b.env}:${b.color}`).join(",")}|${v.sessions.map((s) => `${s.env}:${s.session.id}:${s.session.cwd ?? ""}:${s.session.title ?? ""}`).join(",")}`,
  );
  return [...joins.sort(), "@", ...joinMachines.sort(), "#", ...visiting].join("\n");
}

export function useAllWorkspacesPlan(on: boolean, primary: readonly StoreProject[]): AllPlan {
  const [plan, setPlan] = useState<AllPlan>(EMPTY_PLAN);
  const primaryRef = useRef(primary);
  primaryRef.current = primary;
  const replanRef = useRef<(() => void) | null>(null);
  const primarySig = primary
    .map((p) => `${p.id}:${p.name}:${p.components.map((c) => c.path).join(",")}`)
    .join("|");

  useEffect(() => {
    if (!on) {
      leaveThisMac();
      replanRef.current = null;
      setPlan(EMPTY_PLAN);
      return;
    }
    let live = true;
    let running = false;
    let lastKey = "";
    let latestReads: MachineRead[] = [];
    let latestMachines = new Map<string, RepoMachine>();
    let buildSeq = 0;
    const memory = new MachineReads<RepoMachine>();
    const here = (): RepoMachine => ({
      env: isRemoteHost() ? `remote:${activeWorkspace()?.connection.workspaceId ?? "active"}` : THIS_MAC_ENV,
      invoke: hostInvoke,
      desktop: !isRemoteHost(),
    });

    const rebuild = async (reads: MachineRead[], machines: Map<string, RepoMachine>) => {
      latestReads = reads;
      latestMachines = machines;
      const seq = ++buildSeq;
      const primaryMachine = here();
      const next = await planAllWorkspaces(
        primaryRef.current,
        reads,
        async (env, project) => {
          const machine = env === "primary" ? primaryMachine : machines.get(env);
          if (!machine) return [];
          const found = await Promise.all(project.components.map((c) => repoResolver.repoOf(machine, c.path)));
          return found.filter((repo): repo is NonNullable<typeof repo> => !!repo);
        },
        "primary",
        async (env, dir) => {
          const machine = env === "primary" ? primaryMachine : machines.get(env);
          if (!machine) return null;
          return repoResolver.repoOf(machine, dir);
        },
      );
      if (!live || seq !== buildSeq) return;
      const key = planKey(next);
      if (key === lastKey) return;
      lastKey = key;
      setPlan(next);
    };

    replanRef.current = () => {
      void rebuild(latestReads, latestMachines);
    };

    const pass = async () => {
      const targets: MachineTarget<RepoMachine>[] = [];
      // While a workspace is the window's own machine, this Mac is one of the others.
      if (isWorkspaceHost()) {
        joinThisMac();
        targets.push({
          key: THIS_MAC_ENV,
          env: THIS_MAC_ENV,
          load: async () => {
            const invoke: Invoke = (command, args) => nativeHost.invoke(command, args);
            return {
              read: await readMachine(THIS_MAC_ENV, "This Mac", invoke, READ_TIMEOUT_MS, memory.peek(THIS_MAC_ENV)?.read),
              machine: { env: THIS_MAC_ENV, invoke, desktop: true },
            };
          },
        });
      }
      await savedMachines();
      if (!live) return;
      for (const workspace of workspacesToJoin(peekMachines(), isWorkspaceHost() ? activeWorkspace()?.connection.workspaceId : undefined)) {
        const env = `remote:${workspace.id}`;
        targets.push({
          key: workspace.id,
          env,
          load: async () => {
            // Bound BOTH connect and read so a sleeping/offline machine never hangs the strip.
            const machine = await withTimeout(connectMachine(workspace.id), CONNECT_TIMEOUT_MS, "connect");
            return {
              read: await readMachine(env, machine.name, machine.invoke, READ_TIMEOUT_MS, memory.peek(workspace.id)?.read),
              machine: { env, invoke: machine.invoke },
            };
          },
        });
      }

      const finalSnapshot = await readTargetsInParallel(targets, memory, (reads, machines) => {
        if (!live) return;
        void rebuild(reads, machines);
      });
      if (!live) return;
      await rebuild(finalSnapshot.reads, finalSnapshot.machines);
    };

    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await pass();
      } catch (error) {
        console.warn(`[all-workspaces] pass failed: ${String((error as Error)?.message ?? error)}`);
      } finally {
        running = false;
      }
    };
    const onMachinesChanged = () => void tick();
    if (typeof window !== "undefined") {
      window.addEventListener("canopy:machines-changed", onMachinesChanged);
    }
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      replanRef.current = null;
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("canopy:machines-changed", onMachinesChanged);
      }
    };
  }, [on]);

  useEffect(() => {
    if (!on) return;
    replanRef.current?.();
  }, [on, primarySig]);

  return plan;
}
