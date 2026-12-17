// Typed feature API shared by IDE clients. Host adapters carry commands,
// events and channels; native work (PTYs, LSP, files) remains in the Rust core.
import { createChannel, invoke, invokeDesktop } from "./host";
import { startRendererHeartbeat } from "./rendererHeartbeat";
import { peekTeamIdentity } from "./teamIdentity";
import type { MachineUsage, SessionUsage } from "./resourceAttribution";
import { settleLocalBrowserOp } from "./browserLocalOps";
import { isRemoteHost, isWorkspaceHost, listen as hostListen, type UnlistenFn } from "./host";
import type { HostEvent } from "./host/contract";
import type { ShortcutProfile } from "./shortcuts";
import type {
  TaskAttempt,
  TaskAttemptReserveInput,
  TaskAttemptSettlement,
  TaskEnvelopeDetail,
  TaskEnvelopeSummary,
  TaskEvent,
  TaskEventInput,
  TaskReservation,
  TaskReserveInput,
} from "./taskEnvelope";
import type { TaskTranscriptEntry, TaskTranscriptKind } from "./taskTranscript";
import type {
  WorkflowRunAdvanceInput,
  WorkflowRunCreateInput,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowStepRecordInput,
} from "./workflowRun";
import { rendererIoBudget } from "./ioBudget";
import { aliasOf, aliasPty, routeOf } from "./environments/ptyRoute";
import { remoteStats } from "./environments/remoteStats";

type AsyncUnlisten = () => void | Promise<void>;
const activeTauriListeners = new Set<AsyncUnlisten>();
const pendingTauriListeners = new Set<Promise<UnlistenFn>>();
let rendererReplacementPreparing = false;

const listen = <T>(
  event: string,
  handler: (event: HostEvent<T>) => void,
): Promise<UnlistenFn> => {
  const registration = hostListen<T>(event, handler).then(async (nativeUnlisten) => {
    let active = true;
    const release = async () => {
      if (!active) return;
      active = false;
      activeTauriListeners.delete(release);
      await (nativeUnlisten as AsyncUnlisten)();
    };
    if (rendererReplacementPreparing) {
      await release();
      return () => {};
    }
    activeTauriListeners.add(release);
    return () => void release();
  });
  pendingTauriListeners.add(registration);
  void registration.then(
    () => pendingTauriListeners.delete(registration),
    () => pendingTauriListeners.delete(registration),
  );
  return registration;
};

const releaseRendererListeners = () => {
  rendererReplacementPreparing = true;
  // The native reload must already be scheduled before these commands cross
  // the event bridge. An event emit can hold Tauri's listener lock while its
  // WebKit evaluation is stalled; cleanup is best-effort and must never gate
  // renderer recovery on that lock.
  for (const release of [...activeTauriListeners]) {
    void release();
  }
};

// ---------- App shell ----------


/** Rebuild the native menu so its accelerators match the live webview profile. */
export const setShortcutProfile = (profile: ShortcutProfile) =>
  invoke<void>("set_shortcut_profile", { profile });

export interface ProcessCaptureMetrics {
  active_children: number;
  active_pipes: number;
  active_captures: number;
  queued_captures: number;
  active_capture_bytes: number;
  capture_bytes_high_water: number;
  capture_high_water: number;
  queue_high_water: number;
  rejected_captures: number;
  queue_wait_ms_total: number;
  child_high_water: number;
  pipe_high_water: number;
  completed_children: number;
  retained_bytes_current: number;
  retained_bytes_high_water: number;
  retained_bytes_total: number;
  truncated_streams: number;
}

export const processCaptureMetrics = () =>
  invoke<ProcessCaptureMetrics>("process_capture_metrics");

export interface RemoteSocketMetrics {
  active: number;
  high_water: number;
  accepted_total: number;
  rejected_total: number;
}

export const remoteSocketMetrics = () =>
  invoke<RemoteSocketMetrics>("remote_socket_metrics");

// ---------- PTY ----------

/** The size a pty agreed to. It is the authority, not the webview — see ptyResize. */
export interface PtyGeometry {
  cols: number;
  rows: number;
}

export interface SpawnResult extends PtyGeometry {
  id: number;
  /** Rust-owned lifetime identity; independent of renderer/stream generations. */
  session_generation: number;
  pid: number | null;
  /** Canopy-owned display name. It never replaces the PTY credential. */
  name?: string;
  /** Native output-stream generation. Null for detached/headless sessions. */
  generation: number | null;
}

export type PtySessionKind = "desktop" | "remote" | "detached";

export interface ExecutionContext {
  environmentId: string;
  projectId: string;
  componentId?: string | null;
  workspaceId: string;
  workspacePath: string;
  runId?: string | null;
  attemptId?: string | null;
}

export const environmentIdentity = () =>
  invoke<string>("environment_identity");

export interface PtySummary extends PtyGeometry {
  id: number;
  session_generation: number;
  pid: number | null;
  cwd: string;
  name?: string;
  title: string;
  kind: PtySessionKind;
  /** Stable owner for desktop sessions; null for remote/detached sessions. */
  project_id?: string | null;
  execution_context?: ExecutionContext | null;
  run?: boolean;
  command?: string | null;
  run_command_id?: string | null;
  /** A remote host resumed this agent after a restart; the terminal it replaces. */
  resumed_from?: number | null;
  replay_start: number;
  replay_end: number;
}

export interface RendererRegistration {
  generation: number;
  sessions: PtySummary[];
  /** Answered with the handshake by a remote workspace; local asks `instanceId`. */
  instance?: string;
}

export interface PtyChunk {
  reset?: boolean;
  cols?: number;
  rows?: number;
  bytes: Uint8Array;
  /** Absolute byte range in the native session output stream. */
  start: number;
  end: number;
  /** True when bytes before `start` fell out of the bounded replay ring. */
  gap: boolean;
}

const PTY_HEADER = 16;
export const decodePtyChunk = (payload: ArrayBuffer | number[]): PtyChunk => {
  const framed = payload instanceof ArrayBuffer
    ? new Uint8Array(payload)
    : Uint8Array.from(payload);
  if(framed.length>=32 && framed[0]===0x43 && framed[1]===0x50 && framed[2]===0x54 && framed[3]===0x32){
    const view=new DataView(framed.buffer,framed.byteOffset,framed.byteLength);
    return {bytes:framed.subarray(32),start:Number(view.getBigUint64(8,true)),end:Number(view.getBigUint64(16,true)),gap:(framed[4]&1)!==0,reset:(framed[4]&2)!==0,cols:view.getUint16(6,true),rows:view.getUint16(24,true)};
  }
  if (
    framed.length < PTY_HEADER ||
    framed[0] !== 0x43 || framed[1] !== 0x50 ||
    framed[2] !== 0x54 || framed[3] !== 0x59
  ) {
    // Compatibility with a native core from before cursor envelopes. It cannot
    // be resumed incrementally, so mark it as a gap from offset zero.
    return { bytes: framed, start: 0, end: framed.length, gap: true };
  }
  const start = Number(new DataView(
    framed.buffer,
    framed.byteOffset + 8,
    8,
  ).getBigUint64(0, true));
  const bytes = framed.subarray(PTY_HEADER);
  return { bytes, start, end: start + bytes.length, gap: (framed[4] & 1) !== 0 };
};

let renderer: RendererRegistration | null = null;
let rendererRegistrationRequest = 0;
let selftestPtyListenerFailuresRemaining = 0;

/** Bootstrap-only fault injection for the isolated full-app selftest. */
export const configureSelftestPtyListenerFailures = (count: number) => {
  selftestPtyListenerFailuresRemaining = Math.max(0, Math.floor(count));
};

/** Make this page authoritative before mounting anything that can spawn a PTY.
 * Rust detaches predecessor channels and returns the children that survived it. */
export async function ptyRendererRegister(): Promise<RendererRegistration> {
  const request = ++rendererRegistrationRequest;
  const registration = await invoke<RendererRegistration>("pty_renderer_register");
  if (request !== rendererRegistrationRequest) {
    throw new Error("renderer registration was superseded");
  }
  renderer = registration;
  return registration;
}

/** Snapshot returned by the boot handshake, consumed idempotently by App. */
export const rendererPtySessions = (): PtySummary[] => renderer?.sessions ?? [];
export const rendererInstanceId = (): string | null => renderer?.instance ?? null;

/** Current native sessions, read only after pty:spawned has a listener. The
 * listener + snapshot order makes a spawn racing renderer hydration appear in
 * at least one path (and harmlessly in both at the boundary). */
export async function rendererPtySessionsLive(): Promise<PtySummary[]> {
  return invoke<PtySummary[]>("pty_renderer_sessions", {
    rendererGeneration: rendererGeneration(),
  });
}

const rendererGeneration = (): number => {
  if (renderer == null) throw new Error("terminal renderer is not registered");
  return renderer.generation;
};

/** Browser cleanup can be requested while the renderer is still booting or
 * already tearing down. Keep those calls promise-shaped so callers can safely
 * catch them; Rust treats generation 0 as stale and performs no mutation. PTY
 * creation remains strict through rendererGeneration() above. */
const browserRendererGeneration = (): number => renderer?.generation ?? 0;

/** For renderer-synthesized PtyExit events (spawn refusals): the live session
 * generation, so a stale-generation filter never drops the synthetic exit. */
export const rendererSessionGeneration = (): number => renderer?.generation ?? 0;

/** The machine a terminal is started on, when it is not the primary one. */
export interface PtyMachine {
  id: string;
  host: import("./host/contract").Host;
  readOnly: boolean;
}

// Exits of terminals on other machines. The primary host's exits arrive through
// the poller / the host listener below; these arrive from each machine's own
// `pty:exit`, are renamed to the terminal's alias, and are handed to everyone who
// asked for exits.
const machineExitSubscribers = new Set<(event: PtyExit) => void>();
const machinesListening = new Map<string, { host: PtyMachine["host"]; off: Promise<UnlistenFn> }>();
export const stopListeningToMachine = (machineId: string) => {
  for (const watched of [machinesListening, machinesWatchedForAgents]) {
    const pending = watched.get(machineId);
    watched.delete(machineId);
    void pending?.off.then((off) => off()).catch(() => {});
  }
};
// Agent hook events from a machine, for the terminals started on it from here
// only: `canopy_pty` is renamed to the terminal's alias so attention, status and
// lineage find the right tab. Lines from anyone else's terminals on that machine
// (or with no terminal stamp) are dropped.
const machineAgentEventSubscribers = new Set<(lines: string[]) => void>();
const machinesWatchedForAgents = new Map<string, { host: PtyMachine["host"]; off: Promise<UnlistenFn> }>();
export const renameAgentEventLines = (machineId: string, lines: string[]): string[] => {
  const out: string[] = [];
  for (const raw of lines) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.canopy_pty !== "number") continue;
      const alias = aliasOf(machineId, parsed.canopy_pty);
      if (alias === undefined) continue;
      out.push(JSON.stringify({ ...parsed, canopy_pty: alias }));
    } catch {
      /* A line that is not JSON is not an agent event. */
    }
  }
  return out;
};
function listenToMachineAgentEvents(machine: PtyMachine) {
  const known = machinesWatchedForAgents.get(machine.id);
  // A reconnected machine is a new host under the same id: listen to that one.
  if (known?.host === machine.host) return;
  void known?.off.then((off) => off()).catch(() => {});
  machinesWatchedForAgents.set(machine.id, {
    host: machine.host,
    off: machine.host.listen<string[]>("agent:events", (event) => {
      const lines = renameAgentEventLines(machine.id, event.payload);
      if (lines.length) for (const subscriber of [...machineAgentEventSubscribers]) subscriber(lines);
    }),
  });
}
function listenToMachineExits(machine: PtyMachine) {
  const known = machinesListening.get(machine.id);
  if (known?.host === machine.host) return;
  void known?.off.then((off) => off()).catch(() => {});
  machinesListening.set(machine.id, {
    host: machine.host,
    off: machine.host.listen<PtyExit>("pty:exit", (event) => {
      const alias = aliasOf(machine.id, event.payload.id);
      if (alias === undefined) return; // someone else's terminal on that machine
      const renamed = { ...event.payload, id: alias, session_generation: rendererSessionGeneration() };
      for (const subscriber of [...machineExitSubscribers]) subscriber(renamed);
    }),
  });
}

/** Start a terminal on another machine (a shell, or `argv` with no shell) and
 *  stream it to `onData`. The result's id is the terminal's alias, so everything
 *  that takes a PTY id keeps working; the machine's own id never leaves here.
 *  The window's renderer generation is reused, never re-registered: registering
 *  on a second host would detach the first one's streams
 *  (docs/multi-host-design.md, P2 follow-up). */
export async function ptySpawnOnMachine(
  machine: PtyMachine,
  opts: Parameters<typeof ptySpawn>[0] & { argv?: string[] },
  onData: (chunk: PtyChunk) => void,
): Promise<SpawnResult> {
  if (machine.readOnly) throw new Error(`${machine.id} is view-only`);
  const channel = machine.host.channel<ArrayBuffer | number[]>();
  channel.onmessage = (data) => onData(decodePtyChunk(data));
  // Subscribe before spawning so a command that exits at once is not missed.
  listenToMachineExits(machine);
  listenToMachineAgentEvents(machine);
  const result = await machine.host.invoke<SpawnResult>(opts.argv?.length ? "pty_spawn_attached_argv" : "pty_spawn", {
    ...withMember(opts),
    rendererGeneration: rendererGeneration(),
    onData: channel,
  });
  return { ...result, id: aliasPty(machine.id, result.id, machine.host, machine.readOnly) };
}

/** Take over a terminal that is already running on another machine (one this
 *  window started before it slept): listen for its exit and agent events and
 *  give it an alias, exactly as a fresh spawn would. Nothing is started. */
export function adoptMachineTerminal(machine: PtyMachine, realId: number): number {
  listenToMachineExits(machine);
  listenToMachineAgentEvents(machine);
  return aliasPty(machine.id, realId, machine.host, machine.readOnly);
}

/** Every terminal says which signed-in team member started it
 *  (`CANOPY_MEMBER`), so a gate that exempts a layer's owner (lensGates.ts)
 *  can tell the owner's own agents from everyone else's. Nothing is added
 *  while signed out, or when the launch already says. */
function withMember<T extends { env?: [string, string][] }>(opts: T): T {
  const member = peekTeamIdentity()?.id;
  if (!member || opts.env?.some(([k]) => k === "CANOPY_MEMBER")) return opts;
  return { ...opts, env: [...(opts.env ?? []), ["CANOPY_MEMBER", member]] };
}

export async function ptySpawn(
  opts: {
    cols: number;
    rows: number;
    cwd?: string;
    shell?: string;
    highWater?: number;
    /** A run tab: the shell runs this one command and exits with its status,
     *  passed as shell args (correct on cmd.exe / PowerShell / POSIX) rather
     *  than typed with a Bourne-only `; exit $?`. */
    runCommand?: string;
    /** Stamped onto the child. A run inside a workspace carries that
     *  workspace's port lease here, so two checkouts can serve at once. */
    env?: [string, string][];
    /** Reserved together by taskReserve. Rust refuses a partial or unknown
     * binding before starting the child. */
    runId?: string;
    attemptId?: string;
    /** Native recovery identity for the ProjectView that owns this tab. */
    projectId?: string;
    componentId?: string;
    runCommandId?: string;
    workspacePath?: string;
  },
  onData: (chunk: PtyChunk) => void,
): Promise<SpawnResult> {
  const channel = createChannel<ArrayBuffer | number[]>();
  // Raw channel payloads arrive as ArrayBuffer for large chunks but as plain
  // number[] below Tauri's internal direct-execute threshold — handle both.
  channel.onmessage = (data) => onData(decodePtyChunk(data));
  return invoke("pty_spawn", {
    ...withMember(opts),
    rendererGeneration: rendererGeneration(),
    onData: channel,
  });
}

// Write/ack/kill/set-title can always lose a race with the session's own exit:
// the Rust reaper removes the session and emits pty:exit while a final ack or
// write is still in flight, and that call then rejects with "no pty session N".
// Every caller is fire-and-forget — a session that is already gone needs
// nothing — so the rejection is swallowed here rather than at a dozen call
// sites, where one missed `void` becomes an unhandled rejection in the log.
// ptyResize is not in this set: it resolves with data its caller uses.
const gone = (p: Promise<void>) => p.catch(() => {});
/** A PTY command for terminal `id`: on the primary host as always, or, when `id`
 *  is the alias of a terminal on another machine, on that machine's host with
 *  the id it knows (environments/ptyRoute.ts). */
const ptyCall = <T>(id: number, command: string, args: Record<string, unknown> = {}): Promise<T> => {
  const route = routeOf(id);
  return route ? route.host.invoke<T>(command, { ...args, id: route.id }) : invoke<T>(command, { ...args, id });
};
/** xterm legacy mouse reports are byte strings, not UTF-8 text. */
export const ptyWriteBinary = (id: number, data: string) =>
  gone(ptyCall<void>(id, "pty_write_binary", { data }));
export const ptyWrite = (id: number, data: string) =>
  gone(ptyCall<void>(id, "pty_write", { data }));
export const ptyAck = (id: number, generation: number, bytes: number) =>
  gone(ptyCall<void>(id, "pty_ack", {
    rendererGeneration: rendererGeneration(),
    generation,
    bytes,
  }));
/** Resize the pty; resolves with the size it actually took (clamped to >= 1). */
export const ptyResize = (id: number, cols: number, rows: number) =>
  ptyCall<PtyGeometry>(id, "pty_resize", { cols, rows });
export const ptyKill = (id: number) => gone(ptyCall<void>(id, "pty_kill"));
export const ptySetTitle = (id: number, title: string) =>
  gone(ptyCall<void>(id, "pty_set_title", { title }));
export const ptySetName = (id: number, name: string) =>
  ptyCall<string>(id, "pty_set_name", { name });
export const ptySetNameTheme = (theme: string) =>
  invoke<void>("pty_set_name_theme", { theme });
/** The variables that switch self-updating CLIs' background updaters off
 *  (empty = leave them alone), for every agent process the desktop starts.
 *  Always the desktop: a remote workspace keeps its image's pinned CLIs. */
export const cliSetNativeUpdateEnv = (env: [string, string][]) =>
  invokeDesktop<void>("cli_set_native_update_env", { env });

/** Spawn a detached PTY from an argv array, with no shell anywhere in the path.
 *  `argv[0]` is the program; every later element stays exactly one argument,
 *  whatever characters it contains. Used by the managed abstractions, whose
 *  plans are built from names and versions Canopy did not author.
 *
 *  Contrast `ptySpawnDetached` below, which hands its command to the user's
 *  shell. Never reach for that one to run a planned argv. */
export const ptySpawnArgv = (opts: {
  cwd?: string;
  argv: string[];
  env?: [string, string][];
  runId?: string;
  attemptId?: string;
  projectId?: string;
  componentId?: string;
  workspacePath?: string;
}) => invoke<SpawnResult>("pty_spawn_argv", withMember(opts));

/** An argv-native process whose output is streamed into a visible terminal. */
export async function ptySpawnAttachedArgv(
  opts: {
    cols: number;
    rows: number;
    cwd?: string;
    highWater?: number;
    argv: string[];
    env?: [string, string][];
    runId?: string;
    attemptId?: string;
    projectId?: string;
    componentId?: string;
    runCommandId?: string;
    workspacePath?: string;
  },
  onData: (chunk: PtyChunk) => void,
): Promise<SpawnResult> {
  const channel = createChannel<ArrayBuffer | number[]>();
  channel.onmessage = (data) => onData(decodePtyChunk(data));
  return invoke<SpawnResult>("pty_spawn_attached_argv", {
    ...withMember(opts),
    rendererGeneration: rendererGeneration(),
    onData: channel,
  });
}

/** Spawn a PTY with no tab attached to it: a micro-task's agent, which runs its
 *  one job and reports through canopy_job_done. Nothing is announced, so no tab
 *  opens; the Tasks panel watches it by pty id, and `ptyAttachDesktop` is how
 *  the user looks at it if they want to. `command` runs as the shell's argument, so the
 *  PTY exits when the agent does. */
export const ptySpawnDetached = (opts: {
  cwd?: string;
  command: string;
  env?: [string, string][];
  runId?: string;
  attemptId?: string;
  projectId?: string;
  componentId?: string;
  workspacePath?: string;
}) => invoke<SpawnResult>("pty_spawn_detached", withMember(opts));

/** The tail of a PTY's raw output, escape sequences and all — the transcript of
 *  a run with no xterm buffer to read. Feed it through renderPtyText (ptyText.ts)
 *  to get something a human can read. */
export const ptyOutput = (id: number, max?: number) =>
  ptyCall<string | null>(id, "pty_output", { max }).catch(() => null);

/** Attach this page to an existing PTY, including one that survived renderer loss.
 * The returned generation must accompany every ack; stale pages are ignored. */
export async function ptyAttachDesktop(
  id: number,
  after: number | null,
  onData: (chunk: PtyChunk) => void,
): Promise<PtyGeometry & {
  generation: number;
  replay_start: number;
  replay_end: number;
}> {
  const rendererGenerationAtAttach = rendererGeneration();
  const attached = await ptyCall<PtyGeometry & {
    generation: number;
    replay_start: number;
    replay_end: number;
  }>(id, "pty_attach_desktop", {
    rendererGeneration: rendererGenerationAtAttach,
    after,
  });
  type DesktopRead = { start:number;end?:number;gap:boolean;bytes:number[];reset?:boolean;cols?:number;rows?:number };
  const pull = async (): Promise<void> => {
    try {
      const chunk = await ptyCall<DesktopRead | null>(id, "pty_read_desktop", {
        rendererGeneration: rendererGenerationAtAttach,
        generation: attached.generation,
      });
      if (chunk) {
        const bytes = Uint8Array.from(chunk.bytes);
        onData({
          bytes,
          start: chunk.start,
          end: chunk.end ?? chunk.start + bytes.length,
          gap: chunk.gap,reset:chunk.reset,cols:chunk.cols,rows:chunk.rows,
        });
      }
      // One in-flight renderer-owned read per attachment. A destroyed page
      // cancels its own timer; native generation checks end stale loops.
      setTimeout(() => void pull(), chunk ? 0 : 10);
    } catch {
      // Detach, PTY exit and renderer replacement all end this pull loop.
    }
  };
  setTimeout(() => void pull(), 0);
  return attached;
}

export const ptyDetachDesktop = (id: number, generation: number) =>
  gone(ptyCall<void>(id, "pty_detach_desktop", {
    rendererGeneration: rendererGeneration(),
    generation,
  }));

export interface PtyExit {
  id: number;
  session_generation: number;
  exit_code: number | null;
  /** True when Canopy requested shutdown; false for a process that died itself. */
  requested: boolean;
  /** Present only on events synthesized in the renderer when the spawn itself
   *  was refused (no process ever existed); the Rust event never carries it. */
  spawnError?: string;
}

// One short-lived native pull loop per renderer, with ordinary JavaScript
// fan-out. Tauri's event-plugin listener registration can remain unresolved
// while WebKit replaces a page and serialize the next renderer's invokes
// behind it. The bounded Rust lifecycle queues make every request finite and
// let a replacement page resume from cursor zero without losing an event.
const ptyExitSubscribers = new Set<(event: PtyExit) => void>();
const ptySpawnSubscribers = new Set<(event: PtySpawned) => void>();
let ptyEventPolling = false;
let ptyEventPollTimer: number | undefined;
let ptyExitNativeCursor = 0;
let ptySpawnNativeCursor = 0;
let ptyExitSequence = 0;
let ptySpawnSequence = 0;
const ptyExitHistory: Array<{ sequence: number; event: PtyExit }> = [];
const ptySpawnHistory: Array<{ sequence: number; event: PtySpawned }> = [];
const PTY_EXIT_HISTORY_LIMIT = 512;
const PTY_EVENT_POLL_MS = 250;

interface PtyEventBatch {
  exit_cursor: number;
  exits: PtyExit[];
  spawn_cursor: number;
  spawns: PtySpawned[];
}

const pollPtyEvents = async () => {
  if (!ptyEventPolling) return;
  try {
    const batch = await invoke<PtyEventBatch>("pty_renderer_events", {
      rendererGeneration: rendererGeneration(),
      exitAfter: ptyExitNativeCursor,
      spawnAfter: ptySpawnNativeCursor,
    });
    ptyExitNativeCursor = batch.exit_cursor;
    ptySpawnNativeCursor = batch.spawn_cursor;
    for (const event of batch.exits) {
      const sequence = ++ptyExitSequence;
      ptyExitHistory.push({ sequence, event });
      if (ptyExitHistory.length > PTY_EXIT_HISTORY_LIMIT) ptyExitHistory.shift();
      for (const subscriber of [...ptyExitSubscribers]) subscriber(event);
    }
    for (const event of batch.spawns) {
      const sequence = ++ptySpawnSequence;
      ptySpawnHistory.push({ sequence, event });
      if (ptySpawnHistory.length > PTY_EXIT_HISTORY_LIMIT) ptySpawnHistory.shift();
      for (const subscriber of [...ptySpawnSubscribers]) subscriber(event);
    }
  } catch {
    // Renderer replacement invalidates this page's generation. A live page
    // retries; a destroyed page loses its timer with the rest of its JS heap.
  }
  if (ptyEventPolling) {
    ptyEventPollTimer = window.setTimeout(() => void pollPtyEvents(), PTY_EVENT_POLL_MS);
  }
};

const ensurePtyEventPolling = () => {
  if (ptyEventPolling) return;
  ptyEventPolling = true;
  void pollPtyEvents();
};

const stopPtyEventPollingIfIdle = () => {
  if (ptyExitSubscribers.size > 0 || ptySpawnSubscribers.size > 0) return;
  ptyEventPolling = false;
  window.clearTimeout(ptyEventPollTimer);
  ptyEventPollTimer = undefined;
};

export const onPtyExit = async (cb: (e: PtyExit) => void): Promise<UnlistenFn> => {
  // Terminals on other machines report through their own host (see above).
  machineExitSubscribers.add(cb);
  const off = await onPrimaryPtyExit(cb);
  return () => {
    machineExitSubscribers.delete(cb);
    off();
  };
};

const onPrimaryPtyExit = async (cb: (e: PtyExit) => void): Promise<UnlistenFn> => {
  // A socket host has no renderer generation to pull against; it forwards the
  // native lifecycle event instead (portal FORWARDED_EVENTS).
  if (isRemoteHost()) return listen<PtyExit>("pty:exit", (event) => cb(event.payload));
  // Subscribe before starting the puller so live events cannot land in a gap.
  // Replay only the history that predates this subscriber; anything newer was
  // already delivered by the fan-out above.
  const replayThrough = ptyExitSequence;
  ptyExitSubscribers.add(cb);
  ensurePtyEventPolling();
  for (const entry of ptyExitHistory) {
    if (entry.sequence <= replayThrough) cb(entry.event);
  }
  let listening = true;
  return () => {
    if (!listening) return;
    listening = false;
    ptyExitSubscribers.delete(cb);
    stopPtyEventPollingIfIdle();
  };
};

/** A PTY opened headlessly from the remote portal, announced so the desktop can
 *  open a tab attached to it (via ptyAttach) in the matching project. */
export interface PtySpawned {
  id: number;
  session_generation: number;
  cwd: string;
  name?: string;
  title: string;
  cols: number;
  rows: number;
  project_id?: string | null;
  execution_context?: ExecutionContext | null;
  run?: boolean;
  command?: string | null;
  run_command_id?: string | null;
  resumed_from?: number | null;
}
export const onPtySpawned = (
  cb: (e: PtySpawned) => void,
): Promise<UnlistenFn> => {
  if (selftestPtyListenerFailuresRemaining > 0) {
    selftestPtyListenerFailuresRemaining -= 1;
    return Promise.reject(new Error("selftest injected pty:spawned listener failure"));
  }
  if (isRemoteHost()) return listen<PtySpawned>("pty:spawned", (event) => cb(event.payload));
  const replayThrough = ptySpawnSequence;
  ptySpawnSubscribers.add(cb);
  ensurePtyEventPolling();
  for (const entry of ptySpawnHistory) {
    if (entry.sequence <= replayThrough) cb(entry.event);
  }
  let listening = true;
  return Promise.resolve(() => {
    if (!listening) return;
    listening = false;
    ptySpawnSubscribers.delete(cb);
    stopPtyEventPollingIfIdle();
  });
};

/** An action an agent requested through the MCP context bridge (start a run
 *  command, open a preview). `route` is a path used to pick the target project;
 *  the rest is action-specific. Handled the same way as pty:spawned — App
 *  routes it to a project and hands it to that ProjectView. */
export interface AgentAction {
  kind:
    | "start_server"
    | "open_preview"
    | "restart_server"
    | "open_file"
    | "show_diff"
    | "notify"
    | "job_done"
    | "task_named"
    | "close_session"
    | "spawn_agent"
    | "message_agent"
    | "mcp_task_update"
    | "mcp_task_cancel"
    /** Internal second phase: the bridge has authorized the resolved PR's
     *  mesh scope and asks the owning ProjectView to create the cold task. */
    | "message_agent_start";
  route: string;
  dir?: string;
  /** Where the calling agent was standing. Sent on every action by the sidecar
   *  (canopy_hook.rs), and the fallback for a run whose hook wrote no digest. */
  cwd?: string;
  name?: string;
  command?: string;
  componentId?: string;
  runCommandId?: string;
  url?: string;
  /** The terminal the action is keyed to. For close_session it is the calling
   *  agent's own — the tool takes no id, so it can name no other session. */
  ptyId?: number;
  /** Durable task attribution resolved from the PTY's live TaskEnvelope row. */
  runId?: string;
  attemptId?: string;
  /** MCP Tasks: the stable input request and its already-validated opaque
   * response. Execution details never travel on this action. */
  inputKey?: string;
  response?: string;
  path?: string;
  line?: number;
  text?: string;
  level?: "info" | "success" | "warn" | "error";
  /** job_done: how the micro-task ended and its one-line summary. */
  status?: "done" | "blocked";
  summary?: string;
  /** job_done: what the agent understood it was asked for. */
  asked?: string;
  /** message_agent: a PR number or url instead of a ptyId. Rust routes this
   *  form here rather than answering it — only the frontend holds the
   *  pty→session binding and can reopen an ended conversation. */
  pr?: string;
  /** message_agent (`pr` form): the ticket the caller is parked on. Answer it
   *  with `browserResult` — delivered or not, exactly once, on every path.
   *  Without one the agent is told the outcome by a toast it cannot read. */
  opId?: number;
  /** spawn_agent: bridge-owned delegation lineage and launch request. */
  parentPtyId?: number;
  spawnDepth?: number;
  brief?: string;
  agent?: string;
  model?: string;
  effort?: string;
  provider?: string;
  placement?: "tab" | "split" | "hidden";
  relativeToPtyId?: number;
  direction?: "left" | "right" | "top" | "bottom";
  /** spawn_agent: the child is a one-shot task — micro-task harness, pane
   *  closes itself on canopy_job_done. */
  autoClose?: boolean;
  /** job_done / task_named: what the agent calls this run. Straight from the
   *  model and clamped where it is read (taskIdentity.ts) — nothing here has
   *  been checked for length, for being one glyph, or for being a string. */
  title?: string;
  /** task_named: the agent's current one-line description. Unlike title, it may
   *  be updated throughout an ordinary or micro-task session. */
  description?: string;
  /** task_named: the agent's current one-line focus. Unlike title, this may be
   *  updated throughout an ordinary or micro-task session. */
  activity?: string;
  icon?: string;
  tags?: unknown;
}
export const onAgentAction = (
  cb: (a: AgentAction) => void,
): Promise<UnlistenFn> =>
  listen<AgentAction>("agent:action", (event) => cb(event.payload));

// ---------- Native notifications ----------

/** Post an OS notification carrying a deep-link target (see deepLinks.ts).
 *
 *  Not `@tauri-apps/plugin-notification`: that path posts and forgets, so a
 *  click could only ever raise the window. The backend keeps the click and
 *  hands the target back through `onDeepLink`. */
export const notifyNative = (
  title: string,
  body: string,
  target?: string,
): Promise<void> => invoke("notify_native", { title, body, target });

/** A notification the user clicked, or a `canopy://…` forwarded from a second
 *  CLI invocation. The payload is the raw target — parse it with
 *  `parseDeepLink`. */
export const onDeepLink = (cb: (target: string) => void): Promise<UnlistenFn> =>
  listen<string>("deep-link", (event) => cb(event.payload));

/** A browser-control op an agent sent through the MCP bridge (canopy_browser_*).
 *  Request/response: the bridge holds the agent's HTTP request open under `id`
 *  until the answer comes back via `browserResult`. Routed like AgentAction. */
export interface AgentBrowserOp {
  id: number;
  op:
    | "navigate"
    | "resize"
    | "snapshot"
    | "click"
    | "type"
    | "point"
    | "eval"
    | "console"
    | "network"
    | "screenshot";
  route: string;
  /** Agent terminal that initiated this browser session, when there is one. */
  ptyId?: number | null;
  /** Durable Build/repair attempt authenticated by the bridge. Unlike a tab
   * argument, this cannot be chosen by the agent making the tool call. */
  attemptId?: string | null;
  scope?: "browser" | "ide" | null;
  url?: string | null;
  action?: string | null;
  /** resize: CSS viewport dimensions, or reset to fill the preview pane. */
  width?: number | null;
  height?: number | null;
  reset?: boolean | null;
  ref?: number | null;
  selector?: string | null;
  text?: string | null;
  /** point: the caption shown on the cursor while it rests on the element. */
  label?: string | null;
  submit?: boolean | null;
  append?: boolean | null;
  code?: string | null;
  lines?: number | null;
  clear?: boolean | null;
  max?: number | null;
  /** Set only by the workspace's own ops (browserLocalOps.ts): no pip, no
   *  claiming the tab for an agent. */
  quiet?: boolean;
}
export const onAgentBrowser = (
  cb: (op: AgentBrowserOp) => void,
): Promise<UnlistenFn> =>
  listen<AgentBrowserOp>("agent:browser", (event) => cb(event.payload));
/** Answer a browser op: `data` (any JSON value) becomes the tool's result. */
export const browserResult = (id: number, ok: boolean, data: unknown) =>
  // A negative id is the workspace asking its own preview (browserLocalOps.ts),
  // never a bridge request.
  settleLocalBrowserOp(id, ok, data)
    ? Promise.resolve()
    : // Never rejects: a dropped answer would leave the agent's tool call hanging
      // to its timeout with no trace of why, so failures are logged, not thrown.
      invoke<void>("browser_result", {
    id,
    ok,
    data: JSON.stringify(data ?? null),
  }).catch((err) => console.warn("browser_result failed", id, err));

/** Bind a just-created child PTY to its bridge-owned parent/depth before its
 * opening brief is submitted and it can make its own tool call. */
export const agentSpawnReady = (id: number, ptyId: number) =>
  invoke<void>("context_agent_spawn_ready", { id, ptyId });

/** An op only the running UI can answer: a language-server question, the
 *  trackers it holds keys for, a question for the user. Same ticketing as
 *  AgentBrowserOp — answer with `browserResult`. */
export interface AgentUiOp {
  id: number;
  op:
    | "diagnostics"
    | "references"
    | "definition"
    | "hover"
    | "symbols"
    | "tickets"
    | "reviews"
    | "ask"
    | "vault"
    // The companion's cross-project ops. No coding agent can reach these —
    // the sidecar refuses them outside a companion session (canopy_hook.rs).
    | "workspace"
    | "workspace_git"
    | "workspace_agents"
    | "workspace_search"
    | "workspace_prs"
    | "pr_details"
    | "pr_action"
    | "start_session"
    | "open_project"
    | "confirm"
    // Mesh jobs, open to every agent: where a job can go, and sending one.
    | "mesh_targets"
    | "mesh_submit"
    | "mesh_message_cloud"
    // Teams chat, open to every agent: who is on the user's teams, and
    // posting a message there as the user.
    | "team_people"
    | "team_send"
    // The machine channel, open to every agent: run, sync and copy between
    // the user's machines, and the repository's workflows (machines/ops.ts).
    | "machine";
  /** machine: which op (list, run, sync, copy, workflow) and its arguments,
   *  as the agent gave them. Validated in machines/ops.ts. */
  machineOp?: string | null;
  machineArgs?: Record<string, unknown> | null;
  route: string;
  /** Agent terminal that initiated the operation, when there is one. For
   *  mesh_submit and mesh_message_cloud the bridge stamps it from the
   *  caller's credential. */
  ptyId?: number | null;
  /** The app run that terminal belongs to. */
  instance?: string | null;
  /** mesh_submit: the teammate ("me" for this account's other machine) and,
   *  optionally, which of their devices. */
  member?: string | null;
  device?: string | null;
  targetPtyId?: number | null;
  replyTo?: string | null;
  /** mesh_message_cloud / mesh_submit: the send's id, minted by the bridge. A
   *  retry with the same id is answered by the first attempt. */
  requestId?: string | null;
  /** mesh_message_cloud: the sending terminal's name, from the bridge. */
  fromName?: string | null;
  /** mesh_submit: repositories the agent named (`owner/name` or a clone URL),
   *  where it should run first. */
  repos?: string[] | null;
  /** mesh_submit: the submitting terminal's own checkout, read by the bridge
   *  from the credential's directory: origin's URL as git has it, the folder
   *  inside the repo, and the branch. Reduced to host + `owner/name` before
   *  it leaves this machine. */
  senderRepo?: { origin: string; path: string; branch: string } | null;
  path?: string | null;
  line?: number | null;
  column?: number | null;
  symbol?: string | null;
  /** symbols: a name to search the workspace for, instead of a file to outline. */
  query?: string | null;
  question?: string | null;
  options?: string[];
  /** vault: list | fill | read. */
  vaultOp?: string | null;
  /** vault: a specific entry, when the agent already listed them. */
  entryId?: string | null;
  /** diagnostics: how long the caller will hold. A hook firing after every
   *  edit can't sit through a cold server's first index. */
  waitMs?: number | null;
  /** The companion's ops: which project, when scoped to one. */
  project?: string | null;
  /** confirm / ask: what it proposes, the specifics needed to judge it, and
   *  how long the agent will hold its socket open waiting for a person. */
  action?: string | null;
  detail?: string | null;
  timeoutMs?: number | null;
  /** open_project: why the user's window just moved. */
  why?: string | null;
  /** start_session: the component to work in, the brief to hand the agent, what
   *  to call the run, and which CLI to run it on. */
  dir?: string | null;
  prompt?: string | null;
  label?: string | null;
  agent?: string | null;
  limit?: number | null;
  /** Companion PR tools. `repo` is an absolute checkout path returned by
   *  canopy_workspace_prs, never an arbitrary remote name. */
  repo?: string | null;
  number?: number | null;
  includeDiff?: boolean | null;
  includeLogs?: boolean | null;
  body?: string | null;
  review?: "approve" | "comment" | "request-changes" | null;
  reviewers?: string[];
  threadId?: string | null;
  resolved?: boolean | null;
  method?: "squash" | "merge" | "rebase" | null;
  enable?: boolean | null;
  deleteBranch?: boolean | null;
}
export const onAgentUi = (cb: (op: AgentUiOp) => void): Promise<UnlistenFn> =>
  listen<AgentUiOp>("agent:ui", (event) => cb(event.payload));
/** Tell the bridge this page is listening for `agent:ui`: machine ops that
 *  arrived while it was loading are handed to it now, and the bridge knows a
 *  later reload drops what this page took on (context.rs `MachineOps`). */
export const contextUiListening = () =>
  invoke<void>("context_ui_listening").catch((err) => console.warn("context_ui_listening failed", err));

/** Claude Code's IDE protocol (claude_ide.rs): what a Claude agent tab's CLI
 *  needs from the window — a diff answered, diagnostics read off Monaco, its
 *  connection coming and going. One event, discriminated by `kind`. */
export const onClaudeIde = (
  cb: (event: import("./claudeIde").ClaudeIdeEvent) => void,
): Promise<UnlistenFn> =>
  listen<import("./claudeIde").ClaudeIdeEvent>("claude-ide", (event) => cb(event.payload));
/** Accept a Claude diff with the final contents (the user's edit, if any),
 *  or reject it. Rejects when the CLI is no longer waiting — the user
 *  answered in the terminal first. */
export const claudeIdeResolveDiff = (
  ptyId: number,
  tabName: string,
  accept: boolean,
  contents?: string,
) => invoke<void>("claude_ide_resolve_diff", { ptyId, tabName, accept, contents });
/** The terminals whose CLI is attached right now, for a freshly loaded window
 *  that missed their `connection` events. */
export const claudeIdeConnections = () =>
  invoke<{ ptyId: number; root: string }[]>("claude_ide_connections");
export const claudeIdeReply = (requestId: number, data: unknown) =>
  invoke<void>("claude_ide_reply", { requestId, data }).catch(() => {});
/** Resolves with how many Claude sessions received the selection. */
export const claudeIdeSelection = (path: string, params: unknown) =>
  invoke<number>("claude_ide_selection", { path, params });
/** Resolves with the terminal whose prompt got the mention. */
export const claudeIdeAtMention = (opts: {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  prefer?: number;
}) => invoke<number>("claude_ide_at_mention", opts);

/** Report one step of a mesh job to the terminal that submitted it: kept on
 *  the mesh under ref {kind: "job"} and announced in that terminal. Resolves
 *  with the mesh message id. */
export const meshJobUpdate = (ptyId: number, instance: string, jobId: string, text: string) =>
  invoke<string>("context_mesh_job_update", { ptyId, instance, jobId, text });

/** A cloud workspace agent's answer, typed into the terminal that messaged it
 *  and kept on the mesh tagged ref {kind: "relay", id: messageId}. */
export const meshRelayReply = (ptyId: number, instance: string, messageId: string, text: string) =>
  invoke<string>("context_mesh_job_update", { ptyId, instance, jobId: messageId, text, refKind: "relay" });

/** One team's people, with emails, from the account directory. */
export const teamMembers = (teamId: string) =>
  invoke<{ members?: { id: string; name: string; email?: string; role?: string }[] }>(
    "canopy_account_request",
    { route: "/api/teams", body: { action: "detail", teamId } },
  ).then((detail) => detail.members ?? null);

/** Hand an agent something from Teams chat ("Send to agent" on a message):
 *  kept on the mesh as a message from the user under ref {kind: "team-chat",
 *  id: the chat message's id}, so every forward of one message lists
 *  together, and announced in that agent's terminal. The same door as a mesh
 *  job step, so it reaches agents in a cloud workspace too. Resolves with the
 *  mesh message id. */
export const forwardToAgent = (ptyId: number, instance: string, messageId: string, text: string) =>
  invoke<string>("context_mesh_job_update", { ptyId, instance, jobId: messageId, text, refKind: "team-chat" });
/** A teammate's Teams message written for this agent, typed in once it is
 *  idle (teamMessaging/agentInbox.ts). Its notice carries the message id the
 *  agent answers with. */
export const deliverTeamAgentMessage = (ptyId: number, instance: string, messageId: string, text: string) =>
  invoke<string>("context_mesh_job_update", { ptyId, instance, jobId: messageId, text, refKind: "team-agent" });

/** The workspace telling an agent what another agent just changed
 *  (src/awareness): kept on the mesh under ref {kind: "awareness", id} and
 *  typed into that terminal like any mesh message. */
export const meshAwareness = (ptyId: number, instance: string, noteId: string, text: string) =>
  invoke<string>("context_mesh_job_update", { ptyId, instance, jobId: noteId, text, refKind: "awareness" });

/** Take a hotspot claim on an agent's behalf (context.rs). Rejects with the
 *  holder's name when another agent already holds one of the paths. */
export const contextHotspotClaim = (ptyId: number, paths: string[], owner: string, note: string) =>
  invoke<string>("context_hotspot_claim", { ptyId, paths, owner, note });

/** How often each file changed lately (awareness.rs), most-changed first. */
export interface ChurnRow {
  path: string;
  commits: number;
}
export const gitChurn = (repo: string, days?: number) =>
  invoke<ChurnRow[]>("git_churn", { repo, days });

/** Which canopy_* tools are switched off (Settings → Agents), pushed to the
 *  bridge so the sidecar can hide them from the agent entirely. */
export const contextTools = (disabled: string[], agentsMaySpawn: boolean) =>
  invoke<void>("context_tools", { disabled, agentsMaySpawn }).catch(() => {});

/** A claim Canopy turned away because it overlapped one already held. */
export interface AgentClaimRefusal {
  owner: string;
  paths: string[];
  note: string | null;
  at_ms: number;
  attempt_id?: string | null;
}

/** Advisory file claims agents have taken, for the Agents panel. Ended ones
 *  keep their row (see context.rs) — a release records itself rather than
 *  deleting the only evidence the claim ever existed. */
export interface AgentClaim {
  /** Stable for this app run; what a claim's detail tab is opened on. */
  id: string;
  paths: string[];
  owner: string;
  /** The holder's stable identity, derived server-side from (pty, instance)
   *  rather than the cwd string. This — not `owner`, which is display text an
   *  agent that cd'd has already drifted from — is what identifies a holder,
   *  and what a release names. */
  owner_key: string;
  /** The terminal behind the claim, when there is one. Exact where the cwd in
   *  `owner` is a guess; null for a claim taken outside a Canopy terminal. */
  pty_id: number | null;
  /** The app launch that owns `pty_id` — pty ids restart at 1 every run, so a
   *  claim from another launch must not resolve against our terminals. */
  instance: string | null;
  process_id?: number | null;
  process_started_at?: number | null;
  run_id?: string | null;
  attempt_id?: string | null;
  note: string | null;
  at_ms: number;
  /** Null while the claim is still held. */
  released_at_ms: number | null;
  /** "agent" | "canopy" | "superseded" — how it ended. */
  released_by: string | null;
  refusals: AgentClaimRefusal[];
}
/** Only the claims still held — what the panel counts and what collides. */
export const contextClaims = () => invoke<AgentClaim[]>("context_claims");
/** Held and ended together, newest first, for a claim's detail tab. */
export const contextClaimHistory = () =>
  invoke<AgentClaim[]>("context_claim_history");
export const contextClaimHistoryForPath = (path: string) =>
  invoke<AgentClaim[]>("context_claim_history_for_path", { path });
export const contextReleaseClaim = (ownerKey: string) =>
  invoke<void>("context_release_claim", { ownerKey });
export const onAgentClaims = (cb: () => void): Promise<UnlistenFn> =>
  listen("agent:claims", () => cb());

/** One agent typed into another agent's session. */
export interface AgentMessageDelivery {
  id: string;
  toPtyId: number;
  /** Working directory of the destination terminal, used to select its project
   *  before following the PTY deep link. */
  toCwd: string;
  /** False when the terminal died before the return that submits it — the
   *  message is sitting unsent in a composer nobody will press enter on. */
  submitted: boolean;
}

/** A message one agent sent another, once Canopy knows whether it landed.
 *
 *  This arrives in the target's terminal looking exactly like something the
 *  user typed, so without this the user had no way to know another agent had
 *  reached into a session they were watching. */
export const onAgentMessage = (
  cb: (m: AgentMessageDelivery) => void,
): Promise<UnlistenFn> =>
  listen<AgentMessageDelivery>("agent:message", (event) => cb(event.payload));

/** A file shared with a mesh message, by path — the reference, not the bytes. */
export interface MeshItem {
  /** "image" for formats a model can look at directly, else "file". */
  kind: string;
  path: string;
  note?: string;
}

/** One agent-to-agent mesh message (mesh.rs). Kept across app runs. */
export interface MeshMessage {
  id: string;
  /** The terminal it came from; null for the companion. */
  from_pty_id: number | null;
  from_cwd: string | null;
  from_name?: string | null;
  /** Which CLI each end was, and what its run was titled at send time. */
  from_agent?: string | null;
  from_task?: string | null;
  to_pty_id: number;
  to_cwd?: string | null;
  to_name?: string | null;
  to_agent?: string | null;
  to_task?: string | null;
  /** The message as the sender wrote it. For a plain message_agent send this
   *  is the sanitised delivered line; for a mesh send the full body, with the
   *  typed notice in `delivered`. */
  text: string;
  delivered?: string | null;
  items?: MeshItem[];
  /** The message this answers, by id. */
  reply_to?: string | null;
  /** A typed reference ({kind, id}) the history can be queried by. */
  ref?: { kind: string; id: string } | null;
  /** The app run that delivered it — pty ids only mean anything within one. */
  instance?: string | null;
  at_ms: number;
  submitted: boolean;
}

/** Every kept agent-to-agent message, oldest first. */
export const contextMessages = () => invoke<MeshMessage[]>("context_messages");

/** One severed terminal pair (lower pty id first): the user cut this edge in
 *  the agent control panel, and sends between the two are refused until it is
 *  reconnected. Keyed to the app launch whose pty ids these are. */
export interface SeveredPair {
  a: number;
  b: number;
  instance: string;
  at_ms: number;
}

/** Every severed pair the mesh store holds. */
export const meshSevered = () => invoke<SeveredPair[]>("context_mesh_severed");

/** Sever or reconnect one pair; answers with the updated list. */
export const meshSever = (a: number, b: number, severed: boolean) =>
  invoke<SeveredPair[]>("context_mesh_sever", { a, b, severed });

/** PNG (base64) of a rectangle of the app's own webview, via the webview's own
 *  snapshot API — a picture of the preview under the proxy engine, where the
 *  page is an iframe in this window, and of the app's UI anywhere else. Works
 *  with native preview tabs open; child webviews are captured whole by
 *  {@link browserSnapshot} instead. */
export const webviewSnapshot = (
  x: number,
  y: number,
  width: number,
  height: number,
  maxWidth?: number,
) => invoke<string>("webview_snapshot", { x, y, width, height, maxWidth });

/** A line into the app's own log, so a failure in something devtools can't see
 *  — a native child webview — leaves a trace a user can read back. */
export const jsLog = (level: string, message: string) =>
  invoke<void>("js_log", { level, message }).catch(() => {});

/** The scripted browser scenario, when the app was launched to test itself
 *  (`canopy --selftest=browser`). Null on every ordinary launch. */
export interface SelftestConfig {
  scenario: string;
  /** A page the app serves itself, so nothing depends on the network. */
  url: string;
  /** A throwaway directory to open as the project the scenario runs in. */
  projectDir: string;
  /** Every isolated project used by a scenario; projectDir remains the primary
   * fixture for older scenarios. */
  projectDirs: string[];
  reportPath: string;
  /** Reload/recovery cycles requested by the isolated launcher. */
  iterations: number;
  /** Critical renderer handshakes deliberately failed before first mount. */
  registrationFailures: number;
  /** pty:spawned listener registrations failed on each renderer generation. */
  listenerFailures: number;
  /** Recovered desktop stream attachments failed before succeeding. */
  attachFailures: number;
}

export const selftestConfig = () =>
  invoke<SelftestConfig | null>("selftest_config").catch(() => null);

/** Native checkpoint for a selftest that deliberately destroys its renderer. */
export const selftestCheckpoint = <T>() =>
  invoke<T | null>("selftest_checkpoint");

export const selftestCheckpointSave = (checkpoint: unknown) =>
  invoke<void>("selftest_checkpoint_save", { checkpoint });

/** The watchdog's native webview reload primitive, exposed only while an
 * isolated selftest is active. A successful call destroys this JS page. */
export const selftestReloadRenderer = async () => {
  await invoke<void>("selftest_reload_renderer");
  // Native schedules the reload 25ms after acknowledging this call. Give that
  // already-dispatched recovery the event loop before best-effort teardown;
  // the timer disappears with the old renderer when recovery succeeds.
  window.setTimeout(releaseRendererListeners, 100);
};

/** A native-owned, phone-equivalent PTY in the disposable selftest project. */
export const selftestSpawnRemote = (cwd: string) =>
  invoke<PtySummary>("selftest_spawn_remote", { cwd });

/** Hand back the report and end the process — 0 if every step passed. */
export const selftestFinish = (report: unknown) =>
  invoke<void>("selftest_finish", { report }).catch(() => {});

/** Search only the disposable store of a selftest launch. */
export const selftestStoreContains = (needle: string) =>
  invoke<boolean>("selftest_store_contains", { needle });

/** One browser view (base64) — the whole child webview, no cropping, because
 *  it is its own view — with the size in logical points it was taken at. The
 *  size comes back from the view because a background tab's placeholder is
 *  `display: none` and has no rect to ask. PNG unless `format` asks for jpeg;
 *  `mimeType` says which came back.
 *
 *  The page paints this itself (WKWebView's own snapshot API), so it does not
 *  need the view on screen: a preview behind another tab still answers with its
 *  page. */
export interface BrowserShot {
  image: string;
  width: number;
  height: number;
  mimeType: string;
}

/** Constant-size native capture counters for diagnostics and soak tests. */
export interface SnapshotCaptureMetrics {
  attempts: number;
  successes: number;
  failures: number;
  encodedBytes: number;
  active: number;
  activeHighWater: number;
  retainedBytes: number;
  retainedHighWater: number;
  latencyMsAverage: number;
  latencyMsLast: number;
  latencyMsMax: number;
}

export const snapshotCaptureMetrics = () =>
  invoke<SnapshotCaptureMetrics>("snapshot_capture_metrics");

export const browserSnapshot = (
  tabId: string,
  maxWidth?: number,
  format?: "png" | "jpeg",
) => invoke<BrowserShot>("browser_snapshot", { tabId, maxWidth, format });

/** JPEG (base64) of a browser view, for the freeze-frame the pane shows while
 *  the view is hidden behind an overlay. Lossy and half-size on purpose: it is
 *  a still under a dialog, and it travels every time a menu opens. */
export const browserFrame = (tabId: string, maxWidth?: number) =>
  invoke<string>("browser_frame", { tabId, maxWidth });

// ---------- Embedded browser (webview engine) ----------

/** Whether this platform can host a real child webview at all. Everywhere it
 *  can't, preview tabs fall back to the proxy engine. */
export const browserSupported = () =>
  invoke<boolean>("browser_supported").catch(() => false);

/** Create the view for a tab, or point an existing one at `url`. */
export const browserOpen = (
  tabId: string,
  url: string,
  x: number,
  y: number,
  width: number,
  height: number,
  background?: [number, number, number],
  visible = true,
) => invoke<void>("browser_open", {
  tabId, url, x, y, width, height, background, visible,
  rendererGeneration: browserRendererGeneration(),
});

export const browserNavigate = (
  tabId: string,
  url?: string | null,
  action?: string | null,
) => invoke<void>("browser_navigate", {
  tabId, url, action, rendererGeneration: browserRendererGeneration(),
});

export const browserSetBounds = (
  tabId: string,
  x: number,
  y: number,
  width: number,
  height: number,
) => invoke<void>("browser_set_bounds", {
  tabId, x, y, width, height, rendererGeneration: browserRendererGeneration(),
});

export const browserSetVisible = (tabId: string, visible: boolean) =>
  invoke<void>("browser_set_visible", {
    tabId, visible, rendererGeneration: browserRendererGeneration(),
  });

/** Whether the page has ever rendered a frame — which "loaded" does not
 *  imply. A page that loads while its view is hidden never paints, and shows
 *  blank when the view finally appears. */
export const browserPainted = (tabId: string) =>
  invoke<boolean>("browser_painted", {
    tabId, rendererGeneration: browserRendererGeneration(),
  });

export const browserClose = (tabId: string) =>
  invoke<void>("browser_close", {
    tabId, rendererGeneration: browserRendererGeneration(),
  }).catch(() => {});

export interface BrowserCloseMetrics {
  pending: number;
  retryRunning: boolean;
  attempts: number;
  successes: number;
  failures: number;
}

/** Content-free native orphan-close/retry counters. */
export const browserCloseMetrics = () =>
  invoke<BrowserCloseMetrics>("browser_close_metrics");

/** Run one agent browser op against the page. Read-only ops answer here;
 *  anything cursor-led reports `done: false` and lands on `onBrowserEvents`. */
export interface BrowserOpAck {
  done: boolean;
  ok?: boolean;
  data?: unknown;
}
export const browserRunOp = (tabId: string, op: Record<string, unknown>) =>
  invoke<BrowserOpAck | null>("browser_run_op", {
    tabId, op, rendererGeneration: browserRendererGeneration(),
  });

/** A host->page command with no answer: annotate mode, badge sync, navigate. */
export const browserCommand = (tabId: string, message: Record<string, unknown>) =>
  invoke<void>("browser_command", {
    tabId, message, rendererGeneration: browserRendererGeneration(),
  });

/** Where the page thinks it is, for in-page navigations the load hook can't
 *  see. */
export const browserHere = (tabId: string) =>
  invoke<{ url: string; title: string } | null>("browser_here", {
    tabId, rendererGeneration: browserRendererGeneration(),
  });

/** Wipe the shared browser profile — cookies, storage, caches, every site. */
export const browserClearData = () => invoke<void>("browser_clear_data", {
  rendererGeneration: browserRendererGeneration(),
});

/** Messages a page pushed up: agent-op results, annotations, in-page
 *  navigations, the ready announcement after every load. */
export interface BrowserEvents {
  tabId: string;
  events: Record<string, unknown>[];
}
export const onBrowserEvents = (
  cb: (e: BrowserEvents) => void,
): Promise<UnlistenFn> =>
  listen<BrowserEvents>("browser:events", (event) => cb(event.payload));

export interface BrowserNav {
  tabId: string;
  url: string;
  loading: boolean;
}
export const onBrowserNav = (cb: (n: BrowserNav) => void): Promise<UnlistenFn> =>
  listen<BrowserNav>("browser:nav", (event) => cb(event.payload));

/** target=_blank / window.open, which the view refuses to spawn a real window
 *  for — the tab follows the link itself instead. */
export interface BrowserPopup {
  tabId: string;
  url: string;
}
export const onBrowserPopup = (
  cb: (p: BrowserPopup) => void,
): Promise<UnlistenFn> =>
  listen<BrowserPopup>("browser:popup", (event) => cb(event.payload));

// ---------- Workspaces / FS ----------

export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

const statFlights = new Map<
  string,
  Promise<{ is_dir: boolean; size: number; modified_ms: number | null }>
>();
const dirFlights = new Map<string, Promise<DirEntry[]>>();
const statBatchFlights = new Map<string, Promise<FsStatEntry[]>>();
let statFlightHighWater = 0;
let dirFlightHighWater = 0;

function sharedIpc<T>(
  flights: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const active = flights.get(key);
  if (active) return active;
  const next = load().finally(() => {
    if (flights.get(key) === next) flights.delete(key);
  });
  flights.set(key, next);
  statFlightHighWater = Math.max(
    statFlightHighWater,
    statFlights.size + statBatchFlights.size,
  );
  dirFlightHighWater = Math.max(dirFlightHighWater, dirFlights.size);
  return next;
}

/** Scalar-only diagnostics: counts and high-water marks, never paths. */
export const fsMetadataIoSnapshot = () => ({
  statFlights: statFlights.size + statBatchFlights.size,
  dirFlights: dirFlights.size,
  statFlightHighWater,
  dirFlightHighWater,
});

export const workspaceAdd = (path: string) =>
  invoke<string>("workspace_add", { path });
export const workspaceRemove = (path: string) =>
  invoke<void>("workspace_remove", { path });
export const workspaceList = () => invoke<string[]>("workspace_list");
export const fsReadDir = (path: string) =>
  sharedIpc(dirFlights, path, () =>
    rendererIoBudget.run(
      { scope: "fs-metadata", bytes: 2 * 1024 * 1024 },
      () => invoke<DirEntry[]>("fs_read_dir", { path }),
    ),
  );
export interface RemoteUploadProgress {
  id:string; destination:string; name:string; bytes:number; totalBytes:number;
  files:number; totalFiles:number; skipped:number; cancelled:boolean;
}
export const remoteUpload=(destination:string,kind:'files'|'folder',id:string)=>invoke<RemoteUploadProgress>('execution_remote_upload',{destination,kind,id});
export const remoteDownload=(source:string,kind:'file'|'folder',id:string)=>invoke<RemoteUploadProgress>('execution_remote_download',{source,kind,id});
export const onRemoteDownloadProgress=(cb:(progress:RemoteUploadProgress)=>void)=>listen<RemoteUploadProgress>('remote:download-progress',event=>cb(event.payload));
export const remoteUploadCancel=(id:string)=>invoke<void>('execution_remote_upload_cancel',{id});
export type MirrorCandidateCategory='secret'|'config'|'data'|'other';
export interface MirrorCandidate{path:string;size:number;category:MirrorCandidateCategory}
/** Ignored files of one local project component that could be copied to a remote. Names and sizes only. Runs on this Mac even in remote mode. */
export const mirrorCandidates=(projectId:string,componentId:string)=>invokeDesktop<{relative:string;files:MirrorCandidate[]}>('execution_mirror_candidates',{projectId,componentId});
export const onRemoteUploadProgress=(cb:(progress:RemoteUploadProgress)=>void)=>listen<RemoteUploadProgress>('remote:upload-progress',event=>cb(event.payload));

export const fsWriteFile = (path: string, content: string) =>
  invoke<void>("fs_write_file", { path, content });
/** Mirror Settings → Privacy → "Open files outside the project" into native code. */
export const fsSetLinkGrants = (enabled: boolean) => invoke<void>("fs_set_link_grants", { enabled });
/** Allow the editor to open this one file, named by a terminal link click.
 *  Refused natively unless the setting is on, and for credential locations. */
export const fsGrantLinkFile = (path: string) => invoke<void>("fs_grant_link_file", { path });
/** Write on behalf of an ACP agent. On this computer the desktop resolves
 *  symlinks, confines the write to `roots` and refuses hook and agent-config
 *  files. A workspace host has no such command, so it takes the plain write
 *  (the TS guard has already checked the path as written). */
export const fsWriteFileConfined = (path: string, content: string, roots: string[]) =>
  isRemoteHost()
    ? fsWriteFile(path, content)
    : invoke<void>("fs_write_file_confined", { path, content, roots });
export const fsStat = (path: string) =>
  sharedIpc(statFlights, path, () =>
    rendererIoBudget.run(
      { scope: "fs-metadata", bytes: 4 * 1024 },
      () =>
        invoke<{ is_dir: boolean; size: number; modified_ms: number | null }>(
          "fs_stat",
          { path },
        ),
    ),
  );

export interface FsStatEntry {
  path: string;
  is_dir: boolean;
  size: number;
  modified_ms: number | null;
}

/** Which of these absolute paths exist, and which are folders: the terminal's
 *  link finder asks about every reading of a path at once. Nothing is read. */
export const fsLinkProbe = (paths: string[]) =>
  paths.length
    ? invoke<{ path: string; is_dir: boolean; resolved?: string }[]>("fs_link_probe", { paths })
    : Promise.resolve([]);
/** Open a folder a terminal link names in Finder. */
export const fsOpenLinkFolder = (path: string) => invoke<void>("fs_open_link_folder", { path });

export const fsStatMany = (paths: string[]): Promise<FsStatEntry[]> => {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return Promise.resolve([]);
  // Sorting only defines the single-flight identity; native results retain the
  // submitted order and callers address them by path.
  const key = JSON.stringify([...unique].sort());
  return sharedIpc(statBatchFlights, key, () =>
    rendererIoBudget.run(
      {
        scope: "fs-metadata",
        bytes: Math.min(2 * 1024 * 1024, unique.length * 4096),
      },
      () => invoke<FsStatEntry[]>("fs_stat_many", { paths: unique }),
    ),
  );
};

export async function fsReadFile(
  path: string,
  maxBytes?: number,
): Promise<Uint8Array> {
  const data = await invoke<ArrayBuffer | number[]>("fs_read_file", {
    path,
    maxBytes,
  });
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : Uint8Array.from(data);
}

/** Start of a file for a hover preview, including agent scratch outside projects.
 *  Capped; desktop only (rejects on a workspace host). */
export async function fsReadPreview(
  path: string,
  maxBytes?: number,
): Promise<Uint8Array> {
  // Never sent to a workspace host: its paths are not this computer's files.
  if (isRemoteHost()) throw new Error("no preview outside a workspace on this computer");
  const data = await invoke<ArrayBuffer | number[]>("fs_read_preview", {
    path,
    maxBytes,
  });
  return data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data);
}

const textDecoder = new TextDecoder();
export async function fsReadText(
  path: string,
  maxBytes?: number,
): Promise<string> {
  return textDecoder.decode(await fsReadFile(path, maxBytes));
}

// ---------- agent instructions ----------

/** One instruction file an agent reads — a CLAUDE.md, an AGENTS.md, a SKILL.md,
 *  a subagent definition. `exists: false` is a real row: a project set up with a
 *  CLI that has no instruction file yet still lists it, so it can be created.
 *  See src-tauri/src/instructions.rs for where each one lives and who reads it. */
export interface InstructionFile {
  path: string;
  /** instructions | rule | skill | subagent | command | style */
  kind: string;
  /** project | global */
  scope: string;
  /** Agent registry ids (projects.ts) that read this file. */
  agents: string[];
  /** Display name relative to its root; `~/`-prefixed when global. */
  label: string;
  /** Workspace root it belongs to; "" for global files. */
  root: string;
  exists: boolean;
  bytes: number;
  /** Unix seconds. */
  modified: number | null;
  /** `name` / `description` from YAML frontmatter, for skills and subagents. */
  title: string | null;
  description: string | null;
}

export const instructionsScan = (roots: string[]) =>
  invoke<InstructionFile[]>("instructions_scan", { roots });

// `roots` rides along on read/write too: the backend re-derives the allowlist
// from them rather than trusting that a path came from a previous scan.
export const instructionsRead = (path: string, roots: string[]) =>
  invoke<string>("instructions_read", { path, roots });

export const instructionsWrite = (
  path: string,
  roots: string[],
  content: string,
) => invoke<void>("instructions_write", { path, roots, content });

export interface GitStatusResult {
  is_repo: boolean;
  branch: string | null;
  entries: { status: string; path: string }[];
}
export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

/** Flat file list under roots — the quick-open corpus (bounded in Rust). */
export const fsListFiles = (roots: string[], limit?: number) =>
  invoke<string[]>("fs_list_files", { roots, limit });

export interface FileSnapshot {
  path: string;
  size: number;
  modified_ms: number | null;
}

/** A bounded file inventory and fingerprint metadata in one native walk. */
export const fsSnapshotFiles = (roots: string[], limit?: number) =>
  invoke<FileSnapshot[]>("fs_snapshot_files", { roots, limit });

export const fsSearch = (roots: string[], query: string, limit?: number) =>
  invoke<SearchHit[]>("fs_search", { roots, query, limit });

// ---------- SpotSearch index (spot.rs) ----------
// The persistent half of the palette: FTS5 over agent transcripts and terminal
// scrollback. Everything else SpotSearch shows is queried live in the frontend.

export interface SpotIndexHit {
  /** "transcript" | "terminal". */
  kind: string;
  /** Session id for a transcript, "pty:<id>" for a terminal. */
  key: string;
  /** Registry id of the CLI that wrote it, or "terminal". */
  agent: string;
  /** Where the conversation was running. */
  cwd: string;
  /** Tab title for a terminal; empty for a transcript. */
  title: string;
  snippet: string;
  /** The file the hit came from — a transcript path, or the terminal's cwd. */
  meta: string;
  ts: number;
}

export interface SpotIngestReport {
  more: boolean;
  /** Transcript bytes still unread when the call returned — what makes a
   *  catching-up index legible as progress rather than as a rising number. */
  pending: number;
  messages: number;
  terminals: number;
  /** Research entries in the index after this call. */
  research: number;
  /** Notes in the index after this call. */
  notes: number;
  /** Documents dropped: vanished files, disabled agents, retention. */
  pruned: number;
}

export interface SpotIndexStats {
  messages: number;
  sessions: number;
  terminals: number;
  bytes: number;
  /** [registry id, messages], busiest first. */
  by_agent: [string, number][];
}

export interface SpotIngestOptions {
  /** Registry ids to index. An agent left out is purged, not just skipped. */
  agents: string[];
  terminals: boolean;
  /** The open project's directories — how the per-project stores (gemini,
   *  aider) are found at all. */
  roots: string[];
  /** Drop transcript messages older than this. 0 keeps everything. */
  retentionDays: number;
}

/** Bring the index up to date; call again while `more`. */
export const spotIngest = (opts: SpotIngestOptions) =>
  invoke<SpotIngestReport>("spot_ingest", {
    agents: opts.agents,
    terminals: opts.terminals,
    roots: opts.roots,
    retentionDays: opts.retentionDays,
  });

/** Search the index. `roots` scopes to the open project; `allProjects` asks
 *  across every project on the machine instead. */
export const spotSearch = (
  query: string,
  limit?: number,
  roots?: string[],
  allProjects?: boolean,
) => invoke<SpotIndexHit[]>("spot_search", { query, limit, roots, allProjects });

/** What the index holds right now (Settings → SpotSearch). */
export const spotIndexStats = () => invoke<SpotIndexStats>("spot_index_stats");

// ---------- Clipboard history ----------
//
// Capture is entirely a backend concern (src-tauri/src/clipboard.rs): WKWebView
// cannot poll `navigator.clipboard.readText`, so there is no frontend half of
// it to write. This side declares the rules, lists what was kept, and asks for
// one clip in full when the user picks it.

export interface Clip {
  id: number;
  /** Unix seconds. */
  ts: number;
  /** One collapsed line. The whole clip is `clipboardRead(id)`. */
  preview: string;
  chars: number;
  lines: number;
  /** Project that was open when it was copied, "" when none was. */
  project: string;
}

export interface ClipboardStatus {
  supported: boolean;
  watching: boolean;
  persisted: boolean;
  /** macOS 15+ pasteboard access state: "default" | "ask" | "allow" | "deny",
   *  or "" on an OS without the API. */
  access: string;
  clips: number;
  bytes: number;
  skipped_secrets: number;
  skipped_large: number;
  skipped_concealed: number;
}

export interface ClipboardWatchOptions {
  enabled: boolean;
  /** False keeps the history in memory only — and deletes the file. */
  persist: boolean;
  keep: number;
  retentionDays: number;
  skipSecrets: boolean;
  /** Active project id, stamped onto each clip. "" when none is open. */
  project: string;
}

/** Declare whether to watch and under what rules. Idempotent — called on launch
 *  and whenever the settings or the active project change. */
export const clipboardWatchSet = (o: ClipboardWatchOptions) =>
  invoke<void>("clipboard_watch_set", {
    enabled: o.enabled,
    persist: o.persist,
    keep: o.keep,
    retentionDays: o.retentionDays,
    skipSecrets: o.skipSecrets,
    project: o.project,
  });

export const clipboardRecent = (limit?: number) =>
  invoke<Clip[]>("clipboard_recent", { limit });

/** One clip in full — the only call that returns whole clip text. */
export const clipboardRead = (id: number) =>
  invoke<string>("clipboard_read", { id });

export const clipboardForget = (id: number) =>
  invoke<void>("clipboard_forget", { id });

export const clipboardClear = () => invoke<void>("clipboard_clear");

export const clipboardStatus = () =>
  invoke<ClipboardStatus>("clipboard_status");

/** A clip was captured. Carries no payload: the list is one cheap call away,
 *  and shipping clip text on an app-wide event is the one thing this feature
 *  must not do casually. */
export const onClipboardChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen("clipboard:changed", () => cb());

/** The user told macOS to always deny this app the pasteboard, so the watcher
 *  stopped itself. */
export const onClipboardBlocked = (cb: () => void): Promise<UnlistenFn> =>
  listen("clipboard:blocked", () => cb());

/** The research store changed, carrying the project id that moved. Raised by
 *  the Rust commands themselves (RESEARCH_CHANGED in research.rs), so it fires
 *  for an agent writing through MCP as well as for a button in the UI. */
export const onResearchChanged = (
  cb: (projectId: string) => void,
): Promise<UnlistenFn> => listen<string>("research:changed", (e) => cb(e.payload));

// ---------- Credential vault ----------
//
// The password never crosses this boundary in the fill direction: `vaultFill`
// sends two ids and the backend puts the value into the page itself. Only
// `vaultReveal` (the user's own click in Settings) and `vaultRead` (an entry
// the user marked readable, after an approval prompt) ever return plaintext.

export interface VaultStatus {
  /** A vault file exists on disk — "unlock" rather than "create one". */
  exists: boolean;
  unlocked: boolean;
  entries: number;
  auto_lock_minutes: number;
}

/** An entry without its password — what the UI lists and what agents are told. */
export interface VaultItem {
  id: string;
  label: string;
  domain: string;
  username: string;
  readable: boolean;
  notes: string;
  updated: number;
}

export interface VaultApproval {
  domain: string;
  fill: boolean;
  read: boolean;
  granted: number;
}

/** What a fill did — which fields took a value, never the value. */
export interface VaultFillReport {
  filled: string[];
  label: string;
  domain: string;
  form: boolean;
}

export const vaultStatus = () => invoke<VaultStatus>("vault_status");
export const vaultCreate = (passphrase: string) =>
  invoke<void>("vault_create", { passphrase });
export const vaultUnlock = (passphrase: string) =>
  invoke<void>("vault_unlock", { passphrase });
export const vaultLock = () => invoke<void>("vault_lock");
export const vaultChangePassphrase = (old: string, next: string) =>
  invoke<void>("vault_change_passphrase", { old, new: next });
export const vaultList = () => invoke<VaultItem[]>("vault_list");
/** Entries whose domain covers this URL's host, most specific first. */
export const vaultMatches = (url: string) =>
  invoke<VaultItem[]>("vault_matches", { url });
export const vaultSave = (entry: {
  id?: string;
  label: string;
  domain: string;
  username: string;
  /** Omitted means "keep the stored password" — editing a label never has to
   *  hold the secret. */
  password?: string;
  readable?: boolean;
  notes?: string;
}) => invoke<string>("vault_save", entry);
export const vaultDelete = (id: string) => invoke<void>("vault_delete", { id });
/** Plaintext for the user's own eyes, from Settings. */
export const vaultReveal = (id: string) => invoke<string>("vault_reveal", { id });
/** Plaintext for an agent — only for an entry marked readable. */
export const vaultRead = (id: string) =>
  invoke<{ username: string; password: string }>("vault_read", { id });
/** Put an entry into the page in `tabId`. Returns which fields took a value. */
export const vaultFill = (tabId: string, id: string) =>
  invoke<VaultFillReport>("vault_fill", { tabId, id });
/** One row a .kdbx import could not take, and why. */
export interface VaultSkipped {
  title: string;
  why: string;
}

export interface VaultImportReport {
  imported: number;
  /** Already in the vault under the same site and username. */
  duplicates: number;
  skipped: VaultSkipped[];
}

/** Merge a KeePass export into the vault. Existing entries are never
 *  overwritten, and imported ones are always fill-only. */
export const vaultImportKdbx = (path: string, password: string) =>
  invoke<VaultImportReport>("vault_import_kdbx", { path, password });

export const vaultApprovals = () => invoke<VaultApproval[]>("vault_approvals");
export const vaultApprove = (domain: string, op: "fill" | "read") =>
  invoke<void>("vault_approve", { domain, op });
export const vaultRevoke = (domain: string) =>
  invoke<void>("vault_revoke", { domain });

// ---------- Research ----------
//
// Every one of these carries a projectId, and the backend resolves nothing on
// its own: research is scoped to one project by construction, on this side as
// on the agents' (see /ctx/research in context.rs).

export type ResearchStatus =
  | "open"
  | "researching"
  | "researched"
  | "implementing"
  | "implemented"
  | "blocked"
  | "superseded"
  | "archived";

export interface ResearchPrLink {
  repo: string;
  number: number;
  url: string;
  /** "open" | "merged" | "closed" — as of the last time anything asked. This is
   *  a record, not a live reading: it is written when the link is made and
   *  corrected by the reconciler. Never render it directly; ask
   *  prLinkState.stateOf, which knows what the PR is *now*. */
  state: string;
}

export interface ResearchTicketLink {
  id: string;
  title: string;
  url: string;
}

export interface ResearchLinks {
  tickets: ResearchTicketLink[];
  prs: ResearchPrLink[];
  branches: string[];
  files: string[];
  supersedes: string[];
  superseded_by: string | null;
}

export interface ResearchSource {
  /** Relative to the entry directory, always under `sources/`. */
  file: string;
  title: string;
  origin: string;
  bytes: number;
}

export interface ResearchHistory {
  at: number;
  from: string;
  to: string;
  by: string;
  note: string;
}

/** A list row — the one paragraph, never the whole entry. */
export interface ResearchSummary {
  id: string;
  title: string;
  status: ResearchStatus;
  digest: string;
  tags: string[];
  agent: string;
  created_at: number;
  updated_at: number;
  source_count: number;
  pr_count: number;
  superseded_by: string | null;
}

export interface ResearchDetail extends ResearchSummary {
  question: string;
  recommendation: string;
  open_questions: string[];
  body: string;
  sources: ResearchSource[];
  links: ResearchLinks;
  history: ResearchHistory[];
  /** Absolute path to the entry directory. */
  dir: string;
}

export const researchList = (
  projectId: string,
  status?: ResearchStatus[],
  limit?: number,
) => invoke<ResearchSummary[]>("research_list", { projectId, status, limit });

export const researchSearch = (projectId: string, query: string, limit?: number) =>
  invoke<ResearchSummary[]>("research_search", { projectId, query, limit });

export const researchGet = (projectId: string, id: string) =>
  invoke<ResearchDetail>("research_get", { projectId, id });

export interface ResearchStartArgs {
  projectId: string;
  projectName?: string;
  roots?: string[];
  title: string;
  question?: string;
  /** Context too long or detailed for the concise question field. */
  body?: string;
  agent?: string;
  cwd?: string;
  ptyId?: number;
  tags?: string[];
}

export const researchStart = (args: ResearchStartArgs) =>
  invoke<ResearchSummary>("research_start", { ...args });

export interface ResearchUpdateArgs {
  projectId: string;
  id: string;
  title?: string;
  digest?: string;
  recommendation?: string;
  openQuestions?: string[];
  tags?: string[];
  append?: string;
  body?: string;
}

export const researchUpdate = (args: ResearchUpdateArgs) =>
  invoke<ResearchSummary>("research_update", { ...args });

export const researchSetStatus = (
  projectId: string,
  id: string,
  status: ResearchStatus,
  by?: string,
  note?: string,
) => invoke<ResearchSummary>("research_set_status", { projectId, id, status, by, note });

export interface ResearchLinkArgs {
  projectId: string;
  id: string;
  pr?: ResearchPrLink;
  ticket?: ResearchTicketLink;
  branch?: string;
  files?: string[];
  supersedes?: string;
}

export const researchLink = (args: ResearchLinkArgs) =>
  invoke<ResearchDetail>("research_link", { ...args });

/** Read a source or artifact. The store lives outside every registered
 *  workspace root, so fs_read_file cannot reach it — this is the only reader. */
export const researchReadFile = (projectId: string, id: string, path: string) =>
  invoke<string>("research_read_file", { projectId, id, path });

/** Where an entry lives — exported to a research session as
 *  CANOPY_RESEARCH_DIR, which is what the PreToolUse gate compares against. */
export const researchDir = (projectId: string, id: string) =>
  invoke<string>("research_dir", { projectId, id });

/** Adopt a markdown file already in the repo as a research entry. Mechanical
 *  and instant — no agent — so the digest it derives is the file's own opening
 *  paragraph; Continue research is what improves on that. */
export const researchImport = (args: {
  projectId: string;
  projectName?: string;
  roots?: string[];
  path: string;
  instance?: string;
}) => invoke<ResearchSummary>("research_import", { ...args });

/** The entry that already adopted this file, if one has. */
export const researchForFile = (projectId: string, path: string) =>
  invoke<string | null>("research_for_file", { projectId, path });

export const researchDelete = (projectId: string, id: string) =>
  invoke<void>("research_delete", { projectId, id });

// ---------- Notes (the scratchpad) ----------
//
// Scoped to one project exactly as research is, and for the same reason: a note
// is about a codebase, and a list that mixed projects would answer "what should
// I do here?" with everything you have ever thought. The store is Rust
// (src-tauri/src/notes.rs) and is the only authority.

export type NoteStatus =
  | "ideation"
  | "ready"
  | "doing"
  | "done"
  | "parked"
  | "archived";

export interface NotePrLink {
  repo: string;
  number: number;
  url: string;
  /** "open" | "merged" | "closed" — as of the last time anything asked, on the
   *  same terms as `ResearchPrLink.state`. A record, not a live reading: render
   *  prLinkState.stateOf instead. */
  state: string;
}

/** A file a note is about. `rev` is the commit it was captured at, so a stale
 *  reference can say so instead of quietly showing you something else. */
export interface NoteFileRef {
  path: string;
  start_line?: number | null;
  end_line?: number | null;
  rev: string;
  /** Relative path under `attachments/` holding the frozen lines, if any. */
  snapshot?: string | null;
}

export interface NoteLinks {
  prs: NotePrLink[];
  /** Research entry ids started from this note. */
  research: string[];
  /** TaskRun ids (taskHistory.ts) launched from this note. */
  task_runs: string[];
  branches: string[];
  files: NoteFileRef[];
}

export interface NoteAttachment {
  /** Relative to the note directory, always under `attachments/`. */
  file: string;
  /** "image" | "artifact". */
  kind: string;
  title: string;
  origin: string;
  bytes: number;
}

export interface NoteHistory {
  at: number;
  from: string;
  to: string;
  by: string;
  note: string;
}

/** A time this note should be handed back at. One per note; setting a second
 *  replaces the first. `system` says launchd holds it — it will arrive with
 *  Canopy closed, and the app must not announce it a second time. */
export interface NoteReminder {
  at: number;
  note: string;
  by: string;
  created_at: number;
  /** Set once the app has seen the time pass. Overdue notes stay overdue. */
  fired_at?: number | null;
  system: boolean;
}

export interface NoteSummary {
  id: string;
  title: string;
  status: NoteStatus;
  /** The opening of the body, headings skipped — what a row shows under the
   *  title. */
  preview: string;
  tags: string[];
  created_at: number;
  updated_at: number;
  attachment_count: number;
  image_count: number;
  file_count: number;
  pr_count: number;
  research_count: number;
  reminder?: NoteReminder | null;
}

export interface NoteDetail extends NoteSummary {
  body: string;
  /** What the user was looking at when they captured it, as
   *  `capturePageContext` composed it. Verbatim — it describes a moment. */
  context: string;
  /** Which surface captured it: "spot", "menu", "panel". */
  origin: string;
  attachments: NoteAttachment[];
  links: NoteLinks;
  history: NoteHistory[];
  /** Absolute path to the note directory — what an agent handed the note reads
   *  its attachments from. */
  dir: string;
}

/** Without `status`, the archived are hidden: the scratchpad is a worklist. */
export const notesList = (
  projectId: string,
  status?: NoteStatus[],
  limit?: number,
) => invoke<NoteSummary[]>("notes_list", { projectId, status, limit });

export const notesGet = (projectId: string, id: string) =>
  invoke<NoteDetail>("notes_get", { projectId, id });

export interface NoteCreateArgs {
  projectId: string;
  projectName?: string;
  roots?: string[];
  /** May be the whole thought — a paragraph is cut for the title and kept in
   *  full as the body rather than being refused. */
  title: string;
  body?: string;
  tags?: string[];
  context?: string;
  origin?: string;
  cwd?: string;
}

export const notesCreate = (args: NoteCreateArgs) =>
  invoke<NoteSummary>("notes_create", { ...args });

export interface NoteUpdateArgs {
  projectId: string;
  id: string;
  title?: string;
  body?: string;
  append?: string;
  tags?: string[];
}

export const notesUpdate = (args: NoteUpdateArgs) =>
  invoke<NoteSummary>("notes_update", { ...args });

/** `data` is base64 for kind "image", plain text otherwise. */
export const notesAddAttachment = (args: {
  projectId: string;
  id: string;
  kind: "image" | "artifact";
  title: string;
  data: string;
  origin?: string;
  ext?: string;
}) => invoke<NoteAttachment>("notes_add_attachment", { ...args });

export const notesSetStatus = (
  projectId: string,
  id: string,
  status: NoteStatus,
  by?: string,
  note?: string,
) => invoke<NoteSummary>("notes_set_status", { projectId, id, status, by, note });

export interface NoteLinkArgs {
  projectId: string;
  id: string;
  pr?: NotePrLink;
  research?: string;
  taskRun?: string;
  branch?: string;
  file?: NoteFileRef;
}

export const notesLink = (args: NoteLinkArgs) =>
  invoke<NoteDetail>("notes_link", { ...args });

/** Read a text attachment. The store lives outside every registered workspace
 *  root, so fs_read_file cannot reach it — this is the only reader. */
export const notesReadFile = (projectId: string, id: string, path: string) =>
  invoke<string>("notes_read_file", { projectId, id, path });

/** Read an image attachment as base64, for a `data:` URL in the detail tab. */
export const notesReadImage = (projectId: string, id: string, path: string) =>
  invoke<string>("notes_read_image", { projectId, id, path });

/** Where a note lives — what an agent picking it up is pointed at. */
export const notesDir = (projectId: string, id: string) =>
  invoke<string>("notes_dir", { projectId, id });

/** Copy a file already on disk into the note — a pasted image the palette
 *  staged under `.canopy/spot/`, or a file the user attached. Copied into the
 *  note's own directory because the source is inside the repo and dies with a
 *  worktree; the note's directory does not. */
export const notesAttachFile = (args: {
  projectId: string;
  id: string;
  path: string;
  title?: string;
  kind?: "image" | "artifact";
}) => invoke<NoteAttachment>("notes_attach_file", { ...args });

export const notesDelete = (projectId: string, id: string) =>
  invoke<void>("notes_delete", { projectId, id });

/** Set, move or clear a note's reminder. `at` is epoch *seconds* (the store's
 *  unit throughout, not JS milliseconds); `null` takes the reminder off.
 *  Setting one hands it to the OS — see src-tauri/src/remind.rs. */
export const notesRemind = (args: {
  projectId: string;
  id: string;
  at: number | null;
  note?: string;
  by?: string;
}) => invoke<NoteSummary>("notes_remind", { ...args });

/** A reminder that has come due, with the note it belongs to. */
export interface NoteDue {
  project_id: string;
  id: string;
  title: string;
  note: string;
  at: number;
  by: string;
  /** launchd already put a banner on screen for this one. */
  system: boolean;
  /** `canopy://note?…` — composed in Rust, because the launchd job needs the
   *  identical string and only one of them can be the original. */
  link: string;
}

/** Every reminder due at or before `before` (epoch seconds), across every
 *  project, marked fired as they are returned. Marking happens in the store so
 *  a crash between reading and recording cannot announce one twice. */
export const notesDue = (before: number) =>
  invoke<NoteDue[]>("notes_due", { before });

/** One PR's state — "OPEN", "MERGED" or "CLOSED". The watcher only holds open
 *  PRs, so this is the only way to tell a merge from a close. */
export const ghPrState = (repo: string, number: number) =>
  invoke<string>("gh_pr_state", { repo, number });

/** "MERGED <head sha>" (or OPEN/CLOSED) for the PR raised from a branch. A
 *  squash merge leaves the branch's commits out of the base, so this is how a
 *  merge is told from "unpushed work". */
export const ghPrBranchState = (repo: string, branch: string) =>
  invoke<string>("gh_pr_branch_state", { repo, branch });

/** Empty the index. Everything in it is derived, so this costs recall until
 *  the next ingest and nothing else. */
export const spotIndexClear = () => invoke<void>("spot_index_clear");

/** Persist a captured page screenshot under `<dir>/.canopy/spot/` so a task
 *  brief can point an agent at it. Returns the absolute path. */
export const spotSaveContextImage = (dir: string, base64Png: string) =>
  invoke<string>("spot_save_context_image", { dir, base64Png });

/** Stage dropped files (images are copied, other files pass through locally and
 *  are uploaded on a remote workspace). `progressId` tags `remote:stage-progress`
 *  events so the caller can show upload progress. */
export const spotStageDropImages = (
  dir: string,
  paths: string[],
  progressId?: string,
) =>
  invoke<string[]>(
    "spot_stage_drop_images",
    progressId ? { dir, paths, progressId } : { dir, paths },
  );

export interface DropUploadEvent {
  id: string;
  name: string;
  bytes: number;
  totalBytes: number;
  files: number;
  totalFiles: number;
}
export const onDropUploadProgress = (cb: (event: DropUploadEvent) => void) =>
  listen<DropUploadEvent>("remote:stage-progress", (event) => cb(event.payload));

/** Persist a brief too long to type at a shell prompt (see agentSeed.ts) under
 *  `<dir>/.canopy/spot/`, and return its path for the agent to read. */
export const spotSaveContextText = (dir: string, text: string) =>
  invoke<string>("spot_save_context_text", { dir, text });

// ---------- file management ----------

export const fsCreateFile = (path: string) =>
  invoke<string>("fs_create_file", { path });
export const fsCreateDir = (path: string) =>
  invoke<string>("fs_create_dir", { path });
export const fsRename = (from: string, to: string) =>
  invoke<string>("fs_rename", { from, to });
/** Moves to the OS trash — recoverable, unlike an unlink. */
export const fsTrash = (path: string) => invoke<void>("fs_trash", { path });
export const fsReveal = (path: string) => invoke<void>("fs_reveal", { path });
/** Whether a project path can be shown in this computer's file manager: not
 *  when the project lives in a cloud workspace. */
export const canRevealProjectPaths = () => !isWorkspaceHost();
/** A path on this computer (a relay download), shown even from a workspace. */
export const fsRevealDesktop = (path: string) => invokeDesktop<void>("fs_reveal", { path });
export const fsDuplicate = (path: string) =>
  invoke<string>("fs_duplicate", { path });

export const gitStatus = (path: string) =>
  invoke<GitStatusResult>("git_status", { path });
export const gitHeadContent = (path: string) =>
  invoke<string | null>("git_head_content", { path });

export interface ClaudeSessionStats {
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  turns: number;
}
export const claudeSessionStats = (transcriptPath: string) =>
  invoke<ClaudeSessionStats>("claude_session_stats", { transcriptPath });

/** Per-session stats for a CLI whose usage lives in its own store rather than
 *  a pollable transcript (opencode). `cost` is the CLI's own billed figure
 *  when it records one — the only cost that exists for a custom provider
 *  whose model the price table can't name. */
export interface StoreSessionStats extends ClaudeSessionStats {
  cost: number | null;
}
export const opencodeSessionStats = (sessionId: string) =>
  invoke<StoreSessionStats | null>("opencode_session_stats", { sessionId });

/** One agent session's token/cost usage, summed across its turns. `cost` is
 *  set only when the CLI records its own (omp, opencode); otherwise estimate
 *  from `model`. `supported` is false for CLIs whose usage Canopy can't read
 *  yet (amp/aider) — the row is returned so the CLI mix stays honest. */
export interface AgentSessionUsage {
  session_id: string;
  agent: string;
  /** The account that ran it. "default" for the main login. */
  profile: string;
  cwd: string;
  title: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost: number | null;
  turns: number;
  updated: number;
  supported: boolean;
}
/** Usage for every session Canopy knows, across all supported CLIs. Drives the
 *  Statistics panel and the status-tray grand total. */
export const agentUsage = (codex?: { profile: string; session: string }) =>
  invoke<AgentSessionUsage[]>("agent_usage", codex ? { codex } : undefined);

/** One rolling subscription window ("5h", "7d") and how much of it is gone. */
export interface PlanWindow {
  label: string;
  used_percent: number;
  resets_at: number | null;
}
/** A CLI's subscription headroom — the cap side of usage, as opposed to the
 *  spend side in AgentSessionUsage. Only CLIs that actually report appear. */
export interface PlanUsage {
  agent: string;
  /** The account these limits belong to — they are per subscription. */
  profile: string;
  plan: string | null;
  windows: PlanWindow[];
  credits: number | null;
  /** Unix seconds these numbers were last true; they persist across the gap
   *  where a rate-limited request returns no limit headers. */
  observed: number;
}
export const planUsage = (sessionId?: string | null) =>
  invoke<PlanUsage[]>("plan_usage", { sessionId: sessionId ?? null });

// ---------- account profiles ----------

/** One CLI account: a config directory plus the env that points a CLI at it.
 *  See src-tauri/src/profiles.rs. */
export interface AgentProfile {
  id: string;
  label: string;
  /** Absolute config root. `$HOME` for the default profile. */
  root: string;
  /** False for the default profile, which can't be renamed or removed. */
  removable: boolean;
}
export const profilesList = () => invoke<AgentProfile[]>("profiles_list");

/** Which account one CLI holds. Read from what the CLI records about it —
 *  Claude's `oauthAccount`, Codex's id_token — never the credential. */
export interface AccountStatus {
  agent: string;
  /** "in" — an account is recorded; "out" — none is; "unknown" — this CLI
   *  gives no signal we have verified, so the UI must not claim either. */
  state: "in" | "out" | "unknown";
  /** The account as the CLI recorded it, usually an email. Null when the
   *  sign-in carries no identity (an API key). */
  account: string | null;
  /** "signed-out": the CLI cleared a login it held; "unverified": the login
   *  store could not be read, so `state` is the CLI's last record. Older
   *  workspace hosts omit it. Read through src/accountState.ts. */
  reason?: "signed-out" | "unverified" | null;
}
export const profileAccounts = (id: string) =>
  invoke<AccountStatus[]>("profile_accounts", { id });
/** Record the account for launchers with no webview (the portal). */
export const profileActivate = (id: string) =>
  invoke<void>("profile_activate", { id });
/** Lays out the directories and installs hooks + MCP. Does not log anyone in. */
export const profileCreate = (label: string) =>
  invoke<AgentProfile>("profile_create", { label });
/** Forgets the profile and answers where its files stayed. */
export const profileDelete = (id: string) => invoke<string>("profile_delete", { id });
/** The env pointing one CLI at one profile. Empty for the default. */
export const profileEnv = (agent: string, id: string) =>
  invoke<[string, string][]>("profile_env", { agent, id });
/** The profiles and profile env on the computer showing the IDE, whatever
 *  host the workspace runs on — for the brain, which always runs there. */
export const profilesListDesktop = () => invokeDesktop<AgentProfile[]>("profiles_list");
export const profileEnvDesktop = (agent: string, id: string) =>
  invokeDesktop<[string, string][]>("profile_env", { agent, id });
/** Re-run hook + MCP setup for one CLI inside one profile. */
export const profileSetup = (agent: string, id: string) =>
  invoke<SetupReport>("profile_setup", { agent, id });

export interface FsChange {
  root: string;
  paths: string[];
  kind: "create" | "modify" | "remove" | "other";
  /** Native watcher burst exceeded its item/byte budget. `paths` is the
   * bounded prefix; consumers that retain open files must rescan their own
   * small owner set for this root. */
  overflow?: boolean;
}
export const onFsChange = (cb: (e: FsChange) => void): Promise<UnlistenFn> =>
  listen<FsChange>("fs:change", (event) => cb(event.payload));

export interface GitChange {
  root: string;
}
/** "Whatever git would say about this root just changed" — a commit, a stage,
 *  a branch switch, a fetch, or a plain edit to a tracked file.
 *
 *  This is what replaced the git polls. `fs:change` can't do the job: the
 *  watcher filters `.git` out of it (and must — the file tree does not want
 *  object churn), so everything an agent does with git in a terminal was
 *  invisible to it, which is precisely why every git surface kept a
 *  `setInterval` running. The debounce lives in Rust, once, so a burst like a
 *  commit's five writes is one event here rather than five refreshes per
 *  panel. */
export const onGitChange = (cb: (e: GitChange) => void): Promise<UnlistenFn> =>
  listen<GitChange>("git:change", (event) => cb(event.payload));

/** A store under ~/.canopy moved, whoever moved it — this window, an agent
 *  through the context bridge, or the portal. A notification, not the data:
 *  the reader asks for what it needs, and a store nobody is showing costs one
 *  ignored event. Subscribe through `src/stores.ts`, never directly. */
export interface StoreChange {
  /** Matches a `change::Store` variant in Rust: "notes", "provenance". */
  store: string;
  /** Which slice moved — a project id for notes, a repo path for provenance. */
  scope: string;
  /** The item that moved, or "" when the change is not about one item. */
  id: string;
}

interface StoreChangeEntry {
  sequence: number;
  change: StoreChange;
}

interface StoreChangeBatch {
  cursor: number;
  changes: StoreChangeEntry[];
}

const storeChangeSubscribers = new Set<(change: StoreChange) => void>();
let storeChangeCursor: number | null = null;
let storeChangePolling = false;
let storeChangeTimer: number | undefined;

const pollStoreChanges = async () => {
  if (!storeChangePolling) return;
  try {
    const batch = await invoke<StoreChangeBatch>("store_changes", {
      after: storeChangeCursor,
    });
    storeChangeCursor = batch.cursor;
    for (const entry of batch.changes) {
      for (const subscriber of [...storeChangeSubscribers]) subscriber(entry.change);
    }
  } catch {
    // A replacement renderer invalidates this page; its successor handshakes
    // at the native cursor before subscribing to new store changes.
  }
  // The page can be gone by the time the request settles (a torn-down test
  // environment, or a renderer being replaced); then stop instead of throwing.
  if (storeChangePolling && typeof window !== "undefined") {
    storeChangeTimer = window.setTimeout(() => void pollStoreChanges(), 100);
  }
};

export const onStoreChange = (
  cb: (e: StoreChange) => void,
): Promise<UnlistenFn> => {
  storeChangeSubscribers.add(cb);
  if (!storeChangePolling) {
    storeChangePolling = true;
    void pollStoreChanges();
  }
  return Promise.resolve(() => {
    storeChangeSubscribers.delete(cb);
    if (storeChangeSubscribers.size > 0) return;
    storeChangePolling = false;
    storeChangeCursor = null;
    window.clearTimeout(storeChangeTimer);
    storeChangeTimer = undefined;
  });
};

// ---------- Durable task envelopes ----------

/** Atomically creates an envelope and its first attempt. This command is the
 * pre-spawn boundary: callers receive durable ids before starting a process. */
export const taskReserve = (input: TaskReserveInput) =>
  invoke<TaskReservation>("task_reserve", { input });

export const taskAttemptReserve = (input: TaskAttemptReserveInput) =>
  invoke<TaskAttempt>("task_attempt_reserve", { input });

export const taskAttemptStart = (attemptId: string) =>
  invoke<TaskAttempt>("task_attempt_start", { attemptId });

export const taskAttemptSettle = (input: TaskAttemptSettlement) =>
  invoke<TaskAttempt>("task_attempt_settle", { input });

export const taskAttemptWait = (attemptId: string) =>
  invoke<TaskAttempt>("task_attempt_wait", { attemptId });

export const taskList = (projectId: string, limit = 50) =>
  invoke<TaskEnvelopeSummary[]>("task_list", { projectId, limit });

export const taskGet = (runId: string) =>
  invoke<TaskEnvelopeDetail | null>("task_get", { runId });

export const taskGetForAttempt = (attemptId: string) =>
  invoke<TaskEnvelopeDetail | null>("task_get_for_attempt", { attemptId });

export const taskListAll = (limit = 200) =>
  invoke<TaskEnvelopeSummary[]>("task_list_all", { limit });

export const taskListHistory = (limit = 200) =>
  invoke<TaskEnvelopeSummary[]>("task_list_history", { limit });

export const taskUpdateMetadata = (runId: string, metadata: unknown) =>
  invoke<TaskEnvelopeSummary>("task_update_metadata", { runId, metadata });

export const taskInterruptStale = (currentInstance: string) =>
  invoke<number>("task_interrupt_stale", { currentInstance });

export const taskDelete = (runId: string) =>
  invoke<void>("task_delete", { runId });

export const taskClearHistory = () =>
  invoke<number>("task_clear_history");

// ---------- Durable workflow runs ----------

export const workflowRunCreate = (input: WorkflowRunCreateInput) =>
  invoke<WorkflowRunDetail>("workflow_run_create", { input });

export const workflowStepRecord = (input: WorkflowStepRecordInput) =>
  invoke<WorkflowRunDetail>("workflow_step_record", { input });

export const workflowRunAdvance = (input: WorkflowRunAdvanceInput) =>
  invoke<WorkflowRunDetail>("workflow_run_advance", { input });

export const workflowRunResume = (runId: string) =>
  invoke<WorkflowRunDetail>("workflow_run_resume", { runId });

export const workflowRunList = (projectId: string, limit = 50) =>
  invoke<WorkflowRunSummary[]>("workflow_run_list", { projectId, limit });

export const workflowRunGet = (runId: string) =>
  invoke<WorkflowRunDetail | null>("workflow_run_get", { runId });

export const taskTranscriptAppend = (args: {
  runId: string;
  attemptId?: string | null;
  kind: TaskTranscriptKind;
  body: string;
}) => invoke<TaskTranscriptEntry>("task_transcript_append", args);

export const taskTranscriptList = (runId: string, limit = 200) =>
  invoke<TaskTranscriptEntry[]>("task_transcript_list", { runId, limit });

export const taskEventAppend = (input: TaskEventInput) =>
  invoke<TaskEvent>("task_event_append", { input });

export const taskEventList = (runId: string, limit = 200) =>
  invoke<TaskEvent[]>("task_event_list", { runId, limit });

export interface TaskArtifact {
  id: string;
  runId: string;
  attemptId?: string | null;
  kind: string;
  bytes: number;
  createdAt: number;
}

export const taskArtifactWrite = (args: {
  runId: string;
  attemptId?: string | null;
  kind: string;
  content: string;
}) => invoke<TaskArtifact>("task_artifact_write", args);

export const taskArtifactRead = (id: string) =>
  invoke<string>("task_artifact_read", { id });

// ---------- Provenance (which session produced which PR) ----------

/** Which writer recorded an edge. See src-tauri/src/provenance.rs. */
export type ProvenanceVia = "job_done" | "pr_watch" | "backfill";

/** One edge: this session produced this pull request. Recorded when it was made
 *  rather than joined on demand, because the evidence decays — see the module
 *  header in provenance.rs. */
export interface ProvenanceEdge {
  /** Repo toplevel, absolute. */
  repo: string;
  pr_number: number;
  pr_url: string;
  branch: string;
  session_id: string;
  agent?: string | null;
  /** Which CLI profile owned the conversation — a resume has to relaunch
   *  against the same config dir or `--resume <id>` looks in the wrong store. */
  profile?: string | null;
  cwd: string;
  via: ProvenanceVia;
  /** Unix seconds. */
  at: number;
  /** Derived from `via` in Rust so the mapping lives in one language. */
  confidence: "declared" | "observed" | "inferred";
}

export interface ProvenanceBackfillReport {
  scanned: number;
  matched: number;
  recorded: number;
  unattributable: number;
}

/** Returns whether anything was written — false means it was already on file. */
export const provenanceRecord = (edge: {
  repo: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  sessionId: string;
  agent?: string | null;
  profile?: string | null;
  cwd: string;
  via: ProvenanceVia;
}) => invoke<boolean>("provenance_record", { ...edge });

export const provenanceForPr = (repo: string, prNumber: number) =>
  invoke<ProvenanceEdge[]>("provenance_for_pr", { repo, prNumber });

export const provenanceForSession = (sessionId: string) =>
  invoke<ProvenanceEdge[]>("provenance_for_session", { sessionId });

/** Adopt the history already on disk. `prs` comes from the PR watcher the
 *  frontend already holds, so this needs no network of its own. */
/** A Linux workspace's PR watcher pass (host provenance.mjs): every PR for the
 *  repository with when it opened and merged (ms), recording an observed edge
 *  for each new one a session raised. Workspace host only. */
export interface ObservedPr { number: number; url: string; branch: string; createdAt: number | null; mergedAt: number | null }
export const provenanceObserve = (repo: string) =>
  invoke<{ repo: string; prs: ObservedPr[]; recorded: number }>("provenance_observe", { repo });
export const provenanceBackfill = (
  repo: string,
  prs: { number: number; url: string; branch: string }[],
) => invoke<ProvenanceBackfillReport>("provenance_backfill", { repo, prs });

// ---------- Context bridge (agent-facing MCP context) ----------

/** Publish a project's live context snapshot (components, run servers,
 *  agents) to the Rust bridge that the `canopy-hook --mcp` sidecar serves to
 *  agents. Fire-and-forget: stale context must never break the UI. */
export const contextPublish = (projectId: string, data: string) =>
  invoke<void>("context_publish", { projectId, data }).catch(() => {});
export const contextRemove = (projectId: string) =>
  invoke<void>("context_remove", { projectId }).catch(() => {});

// ---------- Preview proxy ----------

export interface PreviewInfo {
  port: number;
  /** Browser-facing project-isolated hostname, without the port. The iframe
   *  must be pointed at THIS and not at 127.0.0.1: the host is what gives the
   *  project its own cookie jar, and loading the same proxy through the loopback
   *  literal would put every project back on one shared host. */
  host: string;
  /** Target origin, retained as the identity preview_stop and the network log
   *  are keyed by. */
  origin: string;
}
/** Start (or reuse) the annotating reverse proxy for a target origin.
 *
 *  The project is required, not optional: the proxy's origin is scoped to it so
 *  two projects previewing the same target get different hosts and cannot see
 *  each other's cookies. Passing nothing here would put every project back on
 *  one shared jar. The native side refuses an empty id rather than guessing. */
export const previewStart = (projectId: string, target: string) =>
  invoke<PreviewInfo>("preview_start", { projectId, target });
export const previewStop = (projectId: string, origin: string) =>
  invoke<void>("preview_stop", { projectId, origin });

// ---------- LSP ----------

export async function lspStart(
  command: string,
  args: string[],
  root: string,
  onMessage: (message: string) => void,
): Promise<number> {
  const channel = createChannel<string>();
  channel.onmessage = onMessage;
  return invoke("lsp_start", { command, args, root, onMessage: channel });
}
export const lspSend = (id: number, message: string) =>
  invoke<void>("lsp_send", { id, message });
export const lspStop = (id: number) => invoke<void>("lsp_stop", { id });
export const onLspExit = (cb: (id: number) => void): Promise<UnlistenFn> =>
  listen<number>("lsp:exit", (event) => cb(event.payload));

// ---------- Agents / process stats ----------

export interface ProcInfo {
  pid: number;
  parent: number | null;
  name: string;
  cmd: string;
  cpu: number;
  mem_bytes: number;
  /** TCP ports this process itself listens on. Absent when it has none, and
   *  from a core or host that does not report them. */
  ports?: number[];
}
/** What a terminal is running, resolved from the process the pty has in the
 *  foreground — evidence, not a verdict. `bin` is the invoked name with any
 *  language runtime already seen through (`python train.py` is `train.py`, not
 *  `Python`); `pkg` is the package that ships it (`npm:@anthropic-ai/claude-code`,
 *  `brew:omp`, `py:aider`), which is what survives a renamed or wrapped binary;
 *  `path` is the canonical executable, stable enough to key a learned mapping
 *  on. Turning this into an agent id is agentIdentity.ts's job. */
export interface AgentHint {
  bin: string;
  pkg: string | null;
  path: string | null;
  /** The foreground app holds the tty in raw mode — something interactive is
   *  in control, not a script printing lines. */
  interactive: boolean;
}
export interface SessionStats {
  id: number;
  /** Canopy-owned stable display name for this PTY lifetime. */
  name?: string;
  title: string;
  cwd: string;
  total_cpu: number;
  total_mem_bytes: number;
  procs: ProcInfo[];
  /** TCP ports anything in this session is listening on, ascending. */
  ports: number[];
  /** Absent when the terminal is an idle shell. */
  agent_hint: AgentHint | null;
  /** Milliseconds since this terminal last painted, and since the human last
   *  typed into it. `null` before either has ever happened — which is not the
   *  same as a very long silence.
   *
   *  The signal that separates "the model is thinking" from "the agent is at
   *  its prompt": both look identical in CPU and in hook events, and a CLI
   *  redrawing a spinner is writing bytes. See shared/agentLife. */
  quiet_ms: number | null;
  since_input_ms: number | null;
  output_bytes: number;
  /** Content-free native delivery diagnostics; optional for older native cores. */
  desktop_attached?: boolean;
  desktop_outstanding_bytes?: number;
  replay_bytes?: number;
  dropped_output_bytes?: number;
  desktop_delivery_chunks?: number;
  desktop_delivery_bytes?: number;
  desktop_acked_bytes?: number;
  desktop_delivery_chunk_bytes_max?: number;
  desktop_ack_latency_last_ms?: number;
  desktop_ack_latency_max_ms?: number;
  desktop_ack_latency_total_ms?: number;
  desktop_ack_latency_samples?: number;
}
/** The latest process reading for every live terminal, on demand — for a caller
 *  that needs one now and has no `onPtyStats` subscription. Reads the cache the
 *  monitor already fills. */
export const ptyStats = async (): Promise<SessionStats[]> => {
  const local = await invoke<SessionStats[]>("pty_stats");
  // Terminals started on other machines from here, under their alias ids. With
  // none, this is exactly the local reading.
  const remote = await remoteStats();
  return remote.length ? [...local, ...remote] : local;
};

/** Verify the exact path declared by a Build run on one of that PTY's local
 * listening ports. Native transport keeps browser CORS out of process health. */
export const probeHttpReadiness = (port: number, path: string): Promise<boolean> =>
  invoke<boolean>("probe_http_readiness", { port, path });

export const buildOperationAcquire = (key: string) => invoke<string>("build_operation_acquire", { key });
export const buildOperationRelease = (key: string, token: string) => invoke<void>("build_operation_release", { key, token });

const ptyStatsSubscribers = new Set<(stats: SessionStats[]) => void>();
const appStatsSubscribers = new Set<(stats: AppStats) => void>();
let resourceStatsPolling = false;
let resourceStatsTimer: number | undefined;
let latestPtyStats: SessionStats[] | undefined;
let latestAppStats: AppStats | undefined;
const RESOURCE_STATS_POLL_MS = 2_000;
/** Failed workspace polls in a row before the status bar says "unavailable":
 *  a busy workspace turns background polls away now and then (requestQueue),
 *  and one dropped reading is not a lost connection. */
export const WORKSPACE_STATS_MISSES = 3;
let workspaceStatsMisses = 0;

const pollResourceStats = async () => {
  if (!resourceStatsPolling) return;
  if (ptyStatsSubscribers.size > 0) {
    try {
      latestPtyStats = await ptyStats();
      for (const subscriber of [...ptyStatsSubscribers]) subscriber(latestPtyStats);
    } catch {
      // A replacement renderer invalidates this page's generation and heap.
    }
  }
  if (appStatsSubscribers.size > 0) {
    try {
      const stats = isRemoteHost()
        ? await invoke<WorkspaceResourceStats>("workspace_metrics").then(workspaceAppStats)
        : await desktopAppStats();
      if (stats) {
        workspaceStatsMisses = 0;
        latestAppStats = stats;
        for (const subscriber of [...appStatsSubscribers]) subscriber(stats);
      }
    } catch {
      if (isRemoteHost() && ++workspaceStatsMisses >= WORKSPACE_STATS_MISSES) {
        const unavailable = workspaceAppStats(null);
        latestAppStats = unavailable;
        for (const subscriber of [...appStatsSubscribers]) subscriber(unavailable);
      }
    }
  }
  if (resourceStatsPolling) {
    resourceStatsTimer = window.setTimeout(() => void pollResourceStats(), RESOURCE_STATS_POLL_MS);
  }
};

const ensureResourceStatsPolling = () => {
  if (resourceStatsPolling) return;
  resourceStatsPolling = true;
  void pollResourceStats();
};

const stopResourceStatsPollingIfIdle = () => {
  if (ptyStatsSubscribers.size > 0 || appStatsSubscribers.size > 0) return;
  resourceStatsPolling = false;
  window.clearTimeout(resourceStatsTimer);
  resourceStatsTimer = undefined;
};

export const onPtyStats = (cb: (stats: SessionStats[]) => void): Promise<UnlistenFn> => {
  if (isRemoteHost()) return listen<SessionStats[]>("pty:stats", (event) => cb(event.payload));
  ptyStatsSubscribers.add(cb);
  if (latestPtyStats) cb(latestPtyStats);
  ensureResourceStatsPolling();
  return Promise.resolve(() => {
    ptyStatsSubscribers.delete(cb);
    stopResourceStatsPollingIfIdle();
  });
};

// ---------- Terminal resource governor ----------

export type TerminalBudgetState =
  | "normal"
  | "warned"
  | "relief"
  | "awaiting_grant"
  | "over_allowance"
  | "stopping"
  | "exited";

export interface TerminalGovernorCapability {
  platform: string;
  /** `soft_limit` is currently possible only for a verified Linux memory.high backend. */
  enforcement: "monitor_only" | "soft_limit" | "notification_limit";
  measurement: string;
  hard_limit: boolean;
  pause: boolean;
  soft_limit: boolean;
  dynamic_raise: boolean;
  mechanism: string;
  detail: string;
}

export interface TerminalGrantRequest {
  request_id: string;
  budget_generation: number;
  increments: number[];
}

export interface TerminalBudgetStatus {
  id: number;
  budget_generation: number;
  state: TerminalBudgetState;
  base_allowance_bytes: number;
  granted_bytes: number;
  remembered_default_bytes: number;
  allowance_bytes: number;
  /** Policy ceiling for grants to this agent; not an OS hard limit. */
  max_allowance_bytes: number | null;
  current_bytes: number;
  peak_bytes: number;
  ema_bytes: number;
  growth_bytes_per_second: number;
  samples: number;
  grant_request: TerminalGrantRequest | null;
  stop_request_id: string;
  /** Content-free package/bin identity; never an executable path. */
  cli_key: string | null;
  /** True when the runaway safety brake paused processes at ≥200% allowance. */
  paused_runaway?: boolean;
}

export interface TerminalGovernorSnapshot {
  capability: TerminalGovernorCapability;
  host_total_bytes: number;
  host_available_bytes: number;
  protected_reserve_bytes: number;
  aggregate_terminal_bytes: number;
  grantable_headroom_bytes: number;
  fallback_policy: "notify_natively_and_refuse_automatic_grant_pause_or_stop";
  sessions: TerminalBudgetStatus[];
}

export interface TerminalGovernorIncident {
  at_ms: number;
  id: number;
  event: string;
  from: TerminalBudgetState | null;
  to: TerminalBudgetState | null;
  current_bytes: number;
  allowance_bytes: number;
  detail: string;
}

export interface TerminalGovernorEvent {
  kind:
    | "state_changed"
    | "grant_applied"
    | "stop_requested"
    | "maximum_changed"
    | "remembered_default_applied"
    | "runaway_paused"
    | "runaway_resumed";
  status: TerminalBudgetStatus;
}

export interface TerminalGrantOutcome {
  applied: boolean;
  idempotent: boolean;
  status: TerminalBudgetStatus;
}

export interface TerminalStopOutcome {
  requested: boolean;
  idempotent: boolean;
  status: TerminalBudgetStatus;
}

export interface TerminalRememberDefaultOutcome {
  persisted: boolean;
  idempotent: boolean;
  cli_key: string;
  increment_bytes: number;
}

export interface AgentMemoryMaximum {
  cli_key: string;
  max_allowance_bytes: number;
}

export const terminalGovernorStatus = (): Promise<TerminalGovernorSnapshot> =>
  invoke<TerminalGovernorSnapshot>("terminal_governor_status");

export const terminalGovernorIncidents = (): Promise<TerminalGovernorIncident[]> =>
  invoke<TerminalGovernorIncident[]>("terminal_governor_incidents");

export const terminalGovernorGrant = (
  id: number,
  budgetGeneration: number,
  requestId: string,
  incrementBytes: number,
): Promise<TerminalGrantOutcome> =>
  invoke<TerminalGrantOutcome>("terminal_governor_grant", {
    id,
    budgetGeneration,
    requestId,
    incrementBytes,
  });

export const terminalGovernorStop = (
  id: number,
  budgetGeneration: number,
  requestId: string,
): Promise<TerminalStopOutcome> =>
  invoke<TerminalStopOutcome>("terminal_governor_stop", {
    id,
    budgetGeneration,
    requestId,
  });

/** Resume a terminal's process tree paused by the 200% runaway safety brake. */
export const terminalGovernorResume = (
  id: number,
): Promise<TerminalBudgetStatus> =>
  invoke<TerminalBudgetStatus>("terminal_governor_resume", { id });

/** Persist only after a separate confirmation UI. Native code verifies this
 * exact increment was already granted to the currently identified CLI. */
export const terminalGovernorRememberDefault = (
  id: number,
  grantRequestId: string,
  grantBudgetGeneration: number,
  incrementBytes: number,
  confirmed: boolean,
): Promise<TerminalRememberDefaultOutcome> =>
  invoke<TerminalRememberDefaultOutcome>("terminal_governor_remember_default", {
    id,
    grantRequestId,
    grantBudgetGeneration,
    incrementBytes,
    confirmed,
  });

export const terminalGovernorMemoryMaxima = (): Promise<AgentMemoryMaximum[]> =>
  invoke<AgentMemoryMaximum[]>("terminal_governor_memory_maxima");

export const terminalGovernorSetMemoryMaximum = (
  cliKey: string,
  maxAllowanceBytes: number | null,
): Promise<AgentMemoryMaximum[]> =>
  invoke<AgentMemoryMaximum[]>("terminal_governor_set_memory_maximum", {
    cliKey,
    maxAllowanceBytes,
  });

export const onTerminalGovernor = (
  cb: (event: TerminalGovernorEvent) => void,
): Promise<UnlistenFn> =>
  listen<TerminalGovernorEvent>("terminal:governor", (event) => cb(event.payload));

export interface AppStatsPart {
  cpu: number;
  mem_bytes: number;
  procs: number;
}

export interface AppStats {
  cpu: number;
  mem_bytes: number;
  procs: number;
  /** False when WebView helpers could not be attributed to Canopy (macOS
   *  hosts them outside the process tree; they are matched by responsible
   *  pid). The total is then a lower bound, not whole-app usage. */
  includes_webviews: boolean;
  /** The total, split: the Canopy process, WebView helpers (macOS WebKit XPC
   *  services charged to Canopy), and everything Canopy spawned. Absent on
   *  remote workspaces and older cores. */
  core?: AppStatsPart;
  webviews?: AppStatsPart;
  children?: AppStatsPart;
  /** Remote totals cover the workspace container, rather than the local app.
   *  `mem_bytes` is then its working set (memory.current less the cache the
   *  kernel drops on demand) when the workspace reports one. The optional
   *  fields are absent from workspaces running an older host. */
  workspace?: {
    available: boolean;
    /** "machine" when the workspace is a whole computer (an own-machine host,
     *  no container): the figures are that computer's. */
    scope?: "workspace" | "machine";
    memoryLimitBytes: number | null;
    cpus: number | null;
    elasticMemory?: ElasticWorkspaceMemory | null;
    elasticCpu?: ElasticWorkspaceCpu | null;
    /** memory.current, cache included. */
    memoryBytes?: number;
    workingSetBytes?: number;
    /** Limit less working set; null without a limit. */
    availableBytes?: number | null;
    /** Inactive file cache: freed automatically when anything needs memory. */
    reclaimableBytes?: number | null;
    memoryBreakdown?: WorkspaceMemoryBreakdown | null;
    /** Cores in use, and allocated cores less those. */
    cpusUsed?: number | null;
    cpusAvailable?: number | null;
    /** Every live terminal in the workspace, whoever started it; null when
     *  the workspace has no recent measurement. */
    sessions?: SessionUsage[] | null;
    /** The VM and this workspace's other runtimes (teammates' own
     *  containers), from the gateway; absent from older gateways. */
    machine?: MachineUsage | null;
  };
  /** This computer's memory, for the "free" framing on a local desktop. */
  system?: { availableBytes: number; totalBytes: number };
}

export interface WorkspaceMemoryBreakdown {
  anonBytes: number;
  fileBytes: number;
  shmemBytes: number;
  kernelBytes: number | null;
  activeFileBytes: number | null;
  inactiveFileBytes: number | null;
}

export interface ElasticWorkspaceCpu {
  minCpus: number;
  maxCpus: number;
  currentCpus: number | null;
  availableMaxCpus: number;
  status: ElasticWorkspaceMemory['status'];
  sampledAt: number;
}

export interface ElasticWorkspaceMemory {
  minMiB: number;
  maxMiB: number;
  currentMiB: number | null;
  availableMaxMiB: number;
  status: 'steady' | 'growing' | 'shrinking' | 'maximum' | 'host_capacity' | 'update_failed' | 'fixed';
  sampledAt: number;
}

export interface WorkspaceResourceStats {
  scope?: "workspace" | "machine";
  cpuPercent: number | null;
  memoryBytes: number;
  memoryLimitBytes: number | null;
  cpus: number | null;
  elasticMemory?: ElasticWorkspaceMemory | null;
  elasticCpu?: ElasticWorkspaceCpu | null;
  workingSetBytes?: number;
  availableBytes?: number | null;
  reclaimableBytes?: number | null;
  memoryBreakdown?: WorkspaceMemoryBreakdown | null;
  cpusUsed?: number | null;
  cpusAvailable?: number | null;
  sessions?: SessionUsage[] | null;
  machine?: MachineUsage | null;
}

export function workspaceAppStats(sample: WorkspaceResourceStats | null): AppStats {
  const workingSet = typeof sample?.workingSetBytes === "number" ? sample.workingSetBytes : undefined;
  return { cpu: sample?.cpuPercent ?? NaN, mem_bytes: workingSet ?? sample?.memoryBytes ?? NaN,
    procs: 0, includes_webviews: true,
    workspace: { available: sample !== null, ...(sample?.scope === "machine" ? { scope: "machine" as const } : {}), memoryLimitBytes: sample?.memoryLimitBytes ?? null, cpus: sample?.cpus ?? null, elasticMemory: sample?.elasticMemory ?? null, elasticCpu: sample?.elasticCpu ?? null,
      ...(workingSet !== undefined ? {
        memoryBytes: sample!.memoryBytes, workingSetBytes: workingSet,
        availableBytes: sample!.availableBytes ?? null, reclaimableBytes: sample!.reclaimableBytes ?? null,
        memoryBreakdown: sample!.memoryBreakdown ?? null,
        cpusUsed: sample!.cpusUsed ?? null, cpusAvailable: sample!.cpusAvailable ?? null,
        sessions: Array.isArray(sample!.sessions) ? sample!.sessions : null,
        machine: sample!.machine ?? null,
      } : {}) } };
}

/** The local app's footprint, with this computer's free memory beside it. */
async function desktopAppStats(): Promise<AppStats | null> {
  const [stats, memory] = await Promise.all([
    invoke<AppStats | null>("app_stats"),
    memoryInfo(),
  ]);
  if (!stats) return stats;
  return memory && memory.total_bytes > 0
    ? { ...stats, system: { availableBytes: memory.available_bytes, totalBytes: memory.total_bytes } }
    : stats;
}

/** Whole-app footprint, sampled every 2s. `includes_webviews` says whether the
 * WebView helpers are in it (always off the tree on macOS; attributed there by
 * responsible pid). */
export const onAppStats = (cb: (stats: AppStats) => void): Promise<UnlistenFn> => {
  appStatsSubscribers.add(cb);
  if (latestAppStats) cb(latestAppStats);
  ensureResourceStatsPolling();
  return Promise.resolve(() => {
    appStatsSubscribers.delete(cb);
    stopResourceStatsPollingIfIdle();
  });
};

// ---------- Resident watchdogs ----------

/** Host memory pressure. `level` 0 = fine, 1 = warning, 2 = critical — the
 *  Rust side only emits on a level *change* (see `memory_info` for the
 *  on-mount snapshot). */
export interface MemoryPressure {
  level: 0 | 1 | 2;
  total_bytes: number;
  available_bytes: number;
  used_bytes: number;
  free_bytes: number;
}

export const watchdogAck = () =>
  invoke<void>("watchdog_ack", { generation: rendererGeneration() }).catch(() => {});

/** Install liveness before Monaco/React startup can delay the App effect.
 *  The renderer drives acknowledgements so native recovery never has to
 *  evaluate a ping event into the WebView it may be about to replace. */
export const installEarlyWatchdogHeartbeat = async (): Promise<UnlistenFn> =>
  startRendererHeartbeat(watchdogAck);

export interface RecoveryIncident {
  at_ms: number;
  kind: string;
  generation: number;
  /** Content-free numeric context, such as heartbeat age in milliseconds. */
  detail: number;
  outcome: string;
}
export const watchdogIncidents = () =>
  invoke<RecoveryIncident[]>("watchdog_incidents");

export const onMemoryPressure = (
  cb: (p: MemoryPressure) => void,
): Promise<UnlistenFn> =>
  listen<MemoryPressure>("memory:pressure", (e) => cb(e.payload));

/** On-demand pressure snapshot, for painting the banner the moment the UI
 *  mounts rather than waiting for the first level change. */
export const memoryInfo = () =>
  invoke<MemoryPressure | null>("memory_info").catch(() => null);

export const killProcess = (pid: number) =>
  invoke<void>("kill_process", { pid });
export const hookBridgePath = () => invoke<string | null>("hook_bridge_path");
/** Whether our hooks are already written into an agent CLI's config — lets the
 *  panel tell "not set up" (offer setup) from "set up, but the agent predates
 *  it" (restart to stream) rather than nagging on a missing digest alone. */
export const agentHooksInstalled = (agent: string) =>
  invoke<boolean>("agent_hooks_installed", { agent });

/** One step of one agent's setup. Steps are reported apart because they fail
 *  apart: an unparseable MCP registry says nothing about whether the hooks
 *  landed, and collapsing them lost one result behind the other's error. */
export interface SetupStep {
  step: string;
  ok: boolean;
  message: string;
}
export interface SetupReport {
  agent: string;
  /** True only when every step succeeded. */
  ok: boolean;
  steps: SetupStep[];
  /** One line, naming the agent and any step that failed. */
  summary: string;
}
export const setupAgentHooks = (agent: string) =>
  invoke<SetupReport>("setup_agent_hooks", { agent });

/** State of one half of one CLI's integration: `ours` (points at our helper),
 *  `missing`, `foreign` (someone else took the name — never touched),
 *  `unreadable`, or `unsupported` (no such integration point for this CLI). */
export interface IntegrationHealth {
  agent: string;
  cli_installed: boolean;
  hooks: string;
  mcp: string;
}
export interface HealthReport {
  version: string;
  upgraded: boolean;
  agents: IntegrationHealth[];
  repaired: string[];
  failed: string[];
}
export const agentIntegrationHealth = () =>
  invoke<IntegrationHealth[]>("agent_integration_health");

/** One config file's claim on an MCP server. A server configured in four CLIs
 *  arrives as one McpServer carrying four of these. */
export interface McpSource {
  agent: string;
  /** CLI plus scope, as the panel shows it: "Claude Code (project)". */
  label: string;
  /** The name it has in *this* config — CLIs rarely agree. */
  name: string;
  config_path: string;
  scope: "global" | "project";
  /** "pending" is a `.mcp.json` server nobody has approved or rejected yet. */
  status: "enabled" | "disabled" | "pending";
  /** Present when the source lives inside a CLI's per-project state map. */
  project_dir?: string;
}
/** One MCP server, folded across every CLI that configures it. Credentials are
 *  stripped in Rust: `args` is redacted and `env_keys` holds names only, so
 *  there is no value here to leak. */
export interface McpServer {
  key: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string | null;
  args: string[];
  url: string | null;
  env_keys: string[];
  sources: McpSource[];
  enabled: boolean;
}
/** Every MCP server configured on this machine. Reads config files only — no
 *  server is started or connected to, so this is cheap to call on panel open.
 *  Pass the project's component roots to include their `.mcp.json` and the CLIs'
 *  per-project registries; pass none for the user-scope answer alone. */
export const mcpServers = (projectDirs: string[] = []) =>
  invoke<McpServer[]>("mcp_servers", { projectDirs });

export interface McpSourceChange {
  agent: string;
  name: string;
  configPath: string;
  scope: "global" | "project";
  projectDir?: string;
  enabled: boolean;
}

/** Apply a staged set of per-client MCP registrations. Native code rediscovers
 *  every source before editing, then atomically updates only known registries. */
export const mcpUpdateSources = (
  projectDirs: string[],
  changes: McpSourceChange[],
) => invoke<McpServer[]>("mcp_update_sources", { projectDirs, changes });

/** One tool a server exposes. `input_schema` is the server's own JSON Schema,
 *  passed through untouched — the argument form is generated from it. */
export interface McpTool {
  name: string;
  title: string | null;
  description: string | null;
  input_schema: JsonSchema;
  output_schema: JsonSchema | null;
  /** `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`,
   *  verbatim. What the run button uses to decide whether to warn first. */
  annotations: Record<string, unknown> | null;
}

/** As much JSON Schema as an argument form can act on. Anything richer is still
 *  shown — the raw-JSON editor takes whatever the server asks for. */
export interface JsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  format?: string;
  [key: string]: unknown;
}

/** A prompt or a resource: listed so a server's whole surface is visible, not
 *  driven the way tools are. */
export interface McpNamed {
  name: string;
  description: string | null;
  uri: string | null;
  mime_type: string | null;
}

/** A live connection's answer to "what do you expose?". */
export interface McpSession {
  key: string;
  /** The name the *server* gives itself, which is often not the config's. */
  server_name: string | null;
  server_version: string | null;
  protocol_version: string | null;
  instructions: string | null;
  tools: McpTool[];
  prompts: McpNamed[];
  resources: McpNamed[];
  capabilities: string[];
  /** What the user actually waited, cold start included. */
  elapsed_ms: number;
}

/** One tool call. `is_error` is the tool saying no; a rejected call rejects the
 *  promise instead — the difference is "it ran and refused" vs "it never ran". */
export interface McpCallResult {
  content: McpContent[];
  is_error: boolean;
  structured: unknown | null;
  /** Native asynchronous result. The Build surface maps this structural task
   *  to a card; it never renders server output as progress. */
  task: import("./mcpTasks").McpTask | null;
  elapsed_ms: number;
}

/** A block of a tool's answer. Only `text` is rendered as itself; the rest are
 *  described, since the panel is not the place to open a PDF. */
export interface McpContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  [key: string]: unknown;
}

/** Start the server if it isn't running and list what it exposes. Costs a cold
 *  start the first time — `npx` may fetch the package — and is cheap after,
 *  because the connection is pooled until it goes idle. `refresh` throws the
 *  pooled connection away first, for when the user has just edited the config. */
export const mcpConnect = (key: string, refresh = false) =>
  invoke<McpSession>("mcp_connect", { key, refresh });

/** Run one tool against a connected server. */
export const mcpCallTool = (
  key: string,
  tool: string,
  args: Record<string, unknown>,
) => invoke<McpCallResult>("mcp_call_tool", { key, tool, arguments: args });

export const mcpTaskGet = (key: string, taskId: string) =>
  invoke<import("./mcpTasks").McpTask>("mcp_task_get", { key, taskId });

export const mcpTaskUpdate = (
  key: string,
  taskId: string,
  inputResponses: Record<string, unknown>,
) =>
  invoke<{ resultType: "complete" }>("mcp_task_update", {
    key,
    taskId,
    inputResponses,
  });

export const mcpTaskCancel = (key: string, taskId: string) =>
  invoke<{ resultType: "complete" }>("mcp_task_cancel", { key, taskId });

/** Stop the server — for stdio, kill the process. */
export const mcpDisconnect = (key: string) =>
  invoke<void>("mcp_disconnect", { key });

/** Keys of the servers currently connected, so the list can mark them live. */
export const mcpConnected = () => invoke<string[]>("mcp_connected");
/** The launch's integration report if the pass has already finished. It runs
 *  before the webview does, so the event below can fire with nobody listening —
 *  ask for this on mount and take whichever arrives first. */
export const agentHealthReport = () =>
  invoke<HealthReport | null>("agent_health_report");
/** What the launch's integration pass found and did. Emitted once per start. */
export const onIntegrationHealth = (
  cb: (r: HealthReport) => void,
): Promise<UnlistenFn> =>
  listen<HealthReport>("agents:health", (e) => cb(e.payload));
/** This app launch's instance tag — pair with SessionDigest.instance so a
 *  digest from another instance/run can't bind to this instance's terminals. */
export const instanceId = () => invoke<string>("instance_id");
/** This launch's own tag: stamps tasks and sweeps the previous launch's. Equal to
 *  `instanceId` unless this launch adopted hosted terminals (whose token it
 *  carries). A remote workspace host without the command answers with its
 *  instance id, which is what it always used. */
export const launchId = () => invoke<string>("launch_id").catch(() => instanceId());
/** One batch per hook-bridge poll (500ms): every new JSONL line since the
 *  last, so a busy agent costs one React commit per window, not one per line. */
export const onAgentEvents = async (
  cb: (lines: string[]) => void,
): Promise<UnlistenFn> => {
  // Plus the events of terminals started on other machines from here.
  machineAgentEventSubscribers.add(cb);
  const off = await listen<string[]>("agent:events", (event) => cb(event.payload));
  return () => {
    machineAgentEventSubscribers.delete(cb);
    off();
  };
};

// ---------- git ----------

export interface RepoInfo {
  path: string;
  name: string;
  components: string[];
  branch: string | null;
  detached: boolean;
}

export interface FileChange {
  status: string;
  path: string;
  abs: string;
  staged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

export interface RepoStatus {
  path: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  conflicted: FileChange[];
}

export interface BranchInfo {
  /** Logical branch name — never an `origin/…` tracking ref. */
  name: string;
  current: boolean;
  /** On a remote but not checked out locally; selecting it checks it out. */
  remote_only: boolean;
  /** A local branch that also exists on the remote (already pushed). */
  synced: boolean;
  subject: string;
  /** An integration branch, or this repo's actual base. Decided in the backend
   *  because only it knows what the base is. */
  protected: boolean;
}

export interface CommitInfo {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  refs: string;
}

export const gitRepos = (components: [string, string][]) =>
  invoke<RepoInfo[]>("git_repos", { components });
export const gitRepoStatus = (repo: string) =>
  invoke<RepoStatus>("git_repo_status", { repo });
export const gitBranches = (repo: string) =>
  invoke<BranchInfo[]>("git_branches", { repo });
/** The worktree standing between you and a branch — git allows a branch in one
 *  checkout at a time. */
export interface BranchHolder {
  branch: string;
  path: string;
  name: string;
  /** A workspace Canopy made for an agent (under `.claude/worktrees`). */
  agent: boolean;
  is_main: boolean;
  dirty: number;
  locked: string | null;
  prunable: string | null;
  head: string;
}

/** What a branch switch did, or why it couldn't. Every refusal a person can
 *  resolve comes back as an outcome, not a thrown error — the UI turns these
 *  into choices instead of showing git's stderr. */
export type CheckoutOutcome =
  | {
      kind: "switched";
      message: string;
      /** The checkout to work in when it isn't the repo root — a workspace we
       *  landed in or created. Null means "here". */
      path?: string | null;
    }
  | { kind: "branch_in_worktree"; holder: BranchHolder }
  | {
      kind: "local_changes";
      files: string[];
      untracked: boolean;
      detail: string;
    }
  | { kind: "changes_stashed"; stash: string; detail: string }
  /** A half-finished merge/rebase/cherry-pick/revert/am, or another git process
   *  holding the index. */
  | {
      kind: "repo_busy";
      operation:
        | "merge"
        | "rebase"
        | "cherry-pick"
        | "revert"
        | "am"
        | "another-command";
      detail: string;
    }
  /** No branch, tag or commit of that name is here. `can_create` means the name
   *  is legal and free, so starting it here is a real way out. */
  | {
      kind: "nothing_called";
      name: string;
      can_create: boolean;
      detail: string;
    }
  /** A create-shaped request refused because the name is taken. */
  | { kind: "name_taken"; branch: string; detail: string }
  /** A workspace couldn't go there. `usable` means the path is a worktree of
   *  this repo, so opening it as it stands is safe. */
  | { kind: "path_in_use"; path: string; usable: boolean; detail: string }
  /** GitHub couldn't be reached, or doesn't have what we asked it for. */
  | { kind: "remote_unreachable"; summary: string; detail: string }
  /** The switch worked, but left a detached HEAD's commits on no branch. Git
   *  says this and exits 0, so nothing else would mention it. `commits` is
   *  "<short> <subject>", newest first. */
  | {
      kind: "switched_with_leftovers";
      message: string;
      commits: string[];
      detail: string;
    }
  | { kind: "failed"; summary: string; detail: string };

export const gitCheckout = (repo: string, branch: string, create = false) =>
  invoke<CheckoutOutcome>("git_checkout", { repo, branch, create });
/** Check out a ref without moving any branch onto it — look, then leave. */
export const gitCheckoutDetached = (repo: string, refname: string) =>
  invoke<CheckoutOutcome>("git_checkout_detached", { repo, refname });
/** Switch, carrying this checkout's uncommitted changes across. */
export const gitCheckoutCarry = (repo: string, branch: string) =>
  invoke<CheckoutOutcome>("git_checkout_carry", { repo, branch });
/** Free a branch name from the worktree holding it. That worktree keeps every
 *  file it has — it just stops claiming the name. A locked workspace comes back
 *  as `branch_in_worktree` so the caller can re-ask, not as an error. */
export const gitBranchRelease = (repo: string, branch: string) =>
  invoke<CheckoutOutcome>("git_branch_release", { repo, branch });
/** Call off a half-finished merge/rebase/cherry-pick/revert/am. Only the
 *  operation's bookkeeping is dropped; every file stays exactly as it is. */
export const gitOperationQuit = (repo: string) =>
  invoke<string>("git_operation_quit", { repo });
/** Give a commit a branch name without checking it out — how a commit a switch
 *  left reachable from nothing gets kept, without moving you off where you just
 *  landed. */
export const gitBranchAt = (repo: string, name: string, commit: string) =>
  invoke<string>("git_branch_at", { repo, name, commit });
/** Delete a local branch. `force` (git -D) is needed for a squash-merged branch
 *  whose remote is gone; otherwise the safe -d refuses unmerged work. Protected
 *  and current branches are refused by the backend. */
export const gitBranchDelete = (repo: string, branch: string, force = false) =>
  invoke<string>("git_branch_delete", { repo, branch, force });
/** Delete a branch on the remote — `git push origin --delete`. The remote twin
 *  of gitBranchDelete; a fully-cleaned branch needs both. Protected branches are
 *  refused by the backend. */
export const gitBranchDeleteRemote = (repo: string, branch: string) =>
  invoke<string>("git_branch_delete_remote", { repo, branch });
export const gitStage = (repo: string, paths: string[]) =>
  invoke<void>("git_stage", { repo, paths });
export const gitUnstage = (repo: string, paths: string[]) =>
  invoke<void>("git_unstage", { repo, paths });
/** Throw away changes: tracked paths are restored from HEAD (staged or not),
 *  untracked ones are deleted. Unrecoverable — confirm before calling. */
export const gitDiscard = (
  repo: string,
  tracked: string[],
  untracked: string[],
) => invoke<void>("git_discard", { repo, tracked, untracked });
export const gitCommit = (repo: string, message: string, amend = false) =>
  invoke<string>("git_commit", { repo, message, amend });
/** Commit only reviewed paths, leaving every unrelated staged hunk untouched. */
export const gitCommitPaths = (repo: string, message: string, paths: string[]) =>
  invoke<string>("git_commit_paths", { repo, message, paths });
export const gitFetch = (repo: string) => invoke<string>("git_fetch", { repo });
export const gitPull = (repo: string) => invoke<string>("git_pull", { repo });
export const gitPush = (repo: string, setUpstream = false) =>
  invoke<string>("git_push", { repo, setUpstream });
/** Clone `url` into `parent` (a folder the user picked). Returns the new
 *  working tree so the caller can register it as a project component. */
export interface CloneResult {
  path: string;
  name: string;
}
export const gitClone = (parent: string, url: string) =>
  invoke<CloneResult>("git_clone", { parent, url });
export const gitDiff = (repo: string, path: string, staged: boolean) =>
  invoke<string>("git_diff", { repo, path, staged });
export interface CommitDetail {
  hash: string;
  short: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  body: string;
  refs: string;
  parents: string[];
}

export interface CommitPatch {
  patch: string;
  files_changed: number;
  insertions: number;
  deletions: number;
  truncated: boolean;
}

export const gitCommitDetail = (repo: string, hash: string) =>
  invoke<CommitDetail>("git_commit_detail", { repo, hash });

export const gitCommitPatch = (repo: string, hash: string) =>
  invoke<CommitPatch>("git_commit_patch", { repo, hash });

export const gitLog = (repo: string, limit?: number) =>
  invoke<CommitInfo[]>("git_log", { repo, limit });

// ---------- pull requests (gh) ----------

export interface PrInfo {
  number: number;
  title: string;
  author: string;
  branch: string;
  base: string;
  draft: boolean;
  state: string;
  url: string;
  created: string;
  updated: string;
  review_decision: string;
  additions: number;
  deletions: number;
  mine: boolean;
  /** "MERGEABLE", "CONFLICTING", or "UNKNOWN". */
  mergeable: string;
  /** Rolled-up CI state: "PASS", "FAIL", "PENDING", or "" when no checks ran. */
  checks: string;
  /** Human count for a tooltip, e.g. "3/4 checks passed" ("" when none). */
  checks_summary: string;
  /** Checks that have not passed, by name (absent from an older backend). */
  /** Every check with its state (passed ones included). */
  check_runs?: { name: string; state: "running" | "queued" | "failed" | "passed" }[];
  /** Full head commit id ("" or absent when gh did not say). */
  head_sha?: string;
  /** Full base branch tip id ("" or absent when gh did not say). */
  base_sha?: string;
}

export interface WorktreeInfo {
  path: string;
  name: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: string | null;
  prunable: string | null;
  is_main: boolean;
  dirty: number;
}

export interface BranchWork {
  branch: string;
  worktree: string | null;
  is_main: boolean;
  prunable: boolean;
  current: boolean;
  dirty: number;
  ahead: number;
  behind: number;
  upstream: string | null;
  upstream_gone: boolean;
  merged: boolean;
  /** Integration branch (main/develop/…) or the base — never cleanable. */
  protected: boolean;
  last_commit: string;
  age_days: number;
  subject: string;
  author: string;
}

export interface WorkAudit {
  base: string;
  counts_degraded: boolean;
  items: BranchWork[];
}

export const gitBranchCommits = (repo: string, branch: string) =>
  invoke<CommitInfo[]>("git_branch_commits", { repo, branch });

export const gitBranchPatch = (
  repo: string,
  branch: string,
  worktree: string | null,
  uncommitted: boolean,
) =>
  invoke<CommitPatch>("git_branch_patch", {
    repo,
    branch,
    worktree,
    uncommitted,
  });

export const gitRemoteUrl = (repo: string) =>
  invoke<string>("git_remote_url", { repo });

/** What the branch can do about the branch it was cut from. */
export type SyncState = "current" | "clean" | "conflict" | "unknown" | "blocked";

export interface SyncProbe {
  repo: string;
  branch: string | null;
  /** The ref measured against, e.g. "origin/main". */
  base: string;
  /** Base tip — dismissals key on it, so "not now" lasts until it moves. */
  base_head: string;
  behind: number;
  ahead: number;
  dirty: number;
  state: SyncState;
  /** Paths the merge would conflict in. Found without touching the worktree. */
  conflicts: string[];
  /** Uncommitted files the incoming commits also touch — git refuses to start
   *  a merge over these, so they're worth naming before the user clicks. */
  overlap: string[];
  /** Untracked files the incoming commits add: git refuses to merge over
   *  them. Absent from workspace hosts before 0.5.6. */
  untracked?: string[];
  /** The part of `untracked` already identical to the base's copy; the
   *  one-click merge replaces those. */
  untracked_same?: string[];
  subjects: string[];
  blocked: string | null;
  /** Fetch failed: counts are from the last successful fetch, not from now. */
  fetch_error: string | null;
}

export interface SyncOutcome {
  merged: boolean;
  conflicts: string[];
  message: string;
}

/** One PR head for the dashboard's object-store-only merge probe. */
export interface PrMergeCandidate {
  number: number;
  branch: string;
  base: string;
  base_sha: string;
  head_sha: string;
}

/** Whether two PR heads can coexist, plus ancestry for real stack detection. */
export interface PrMergePairProbe {
  first: number;
  second: number;
  clean: boolean | null;
  conflicts: string[];
  first_ancestor_second: boolean;
  second_ancestor_first: boolean;
}

export interface PrMergePlanProbe {
  repo: string;
  pairs: PrMergePairProbe[];
  unavailable: number[];
  fetch_error: string | null;
}

/** Non-destructive: dry-runs the merge in the object store, so it is safe to
 *  call on a timer while the user is mid-edit. `fetch` refreshes the remote. */
export const gitSyncProbe = (repo: string, fetch: boolean, base?: string | null) =>
  invoke<SyncProbe>("git_sync_probe", { repo, fetch, base: base ?? null });

/** The only writing call — merges base into the current branch, on a click. */
export const gitSyncApply = (repo: string, base: string) =>
  invoke<SyncOutcome>("git_sync_apply", { repo, base });

export const gitSyncAbort = (repo: string) => invoke<string>("git_sync_abort", { repo });

/** Pairwise PR compatibility using the same merge-tree law as branch sync:
 *  object database only; never the worktree, index, HEAD or a branch ref. */
export const gitPrMergeProbe = (
  repo: string,
  candidates: PrMergeCandidate[],
  fetch = true,
) => invoke<PrMergePlanProbe>("git_pr_merge_probe", { repo, candidates, fetch });

export const gitWorkAudit = (repo: string) =>
  invoke<WorkAudit>("git_work_audit", { repo });

/** One agent session's work joined against git — metadata only; patches come
 *  from gitBranchPatch and the PR match from ghPrList. */
export interface AgentWorkspace {
  session_id: string;
  agent: string | null;
  state: string | null;
  /** The rung that produced `state`, carried through from the digest so this
   *  view needs no second source. See shared/agentLife. */
  state_via?: string | null;
  cwd: string | null;
  updated: number | null;
  /** The session's working-time clock (see SessionDigest.active_secs): seconds
   *  actually worked over its life, and seconds in the current uninterrupted
   *  stretch. Null when no hook ever wrote a digest for this session. */
  active_secs: number | null;
  run_secs: number | null;
  /** Files the agent itself reported editing — intent, capped by the hook;
   *  the diff panes are the authoritative list. */
  touched: string[];
  /** Live HEAD of the workdir when it exists, else the digest's snapshot. */
  branch: string | null;
  detached: boolean;
  base: string;
  /** Working directly on the base/protected branch — no branch-scoped view. */
  on_base: boolean;
  /** Directory for uncommitted diffs; null when gone or owned elsewhere. */
  workdir: string | null;
  /** The workdir is a linked worktree, not the shared checkout. */
  isolated: boolean;
  cwd_missing: boolean;
  dirty: number;
  ahead: number;
  behind: number;
  /** Commits the branch's upstream doesn't have; null when it has no upstream
   *  at all — never pushed, as opposed to 0 left to push. */
  unpushed: number | null;
  merged: boolean;
  commits: CommitInfo[];
}

export const agentWorkspace = (repo: string, sessionId: string) =>
  invoke<AgentWorkspace>("agent_workspace", { repo, sessionId });

/** Workspace keyed on a live terminal's cwd, so hookless CLIs (codex, agy, …)
 *  get the same branch/diff/commit/PR view. `agent` is the authoritative id from
 *  the process tree; `sessionId` is optional hook enrichment. */
export const agentWorkspaceAt = (
  repo: string,
  cwd: string,
  agent?: string,
  sessionId?: string,
) =>
  invoke<AgentWorkspace>("agent_workspace_at", { repo, cwd, agent, sessionId });

/** One edit the agent authored, from its change journal. `present` = the `new`
 *  text is still in the file (a later edit by anyone supersedes it). */
export interface AgentEdit {
  ts: number;
  path: string;
  tool: string;
  old: string | null;
  new: string | null;
  present: boolean;
}

/** The per-agent change journal: what this agent changed, at hunk granularity,
 *  attributed even on a shared checkout. Empty for a hookless/pre-journal
 *  session. */
export const agentEdits = (repo: string | null, sessionId: string) =>
  invoke<AgentEdit[]>("agent_edits", { repo, sessionId });

// ---------- turn rollback (src-tauri/src/turn_rollback.rs) ----------

/** One hidden-ref snapshot of the whole working tree. */
export interface TurnSnapRef {
  ref: string;
  commit: string;
  tree: string;
  ts_ms: number;
}

export interface TurnPoint {
  n: number;
  /** The tree as the turn started (UserPromptSubmit). */
  start: TurnSnapRef | null;
  /** The tree as the turn ended (Stop). */
  end: TurnSnapRef | null;
  prompt: string | null;
  /** The start snapshot may already hold some of the turn's own edits. */
  late: boolean;
  /** Claude's native checkpoint id for this turn (headless sessions). */
  native_uuid: string | null;
}

export interface TurnRestorePoint {
  ref: string;
  ts_ms: number;
  target: string | null;
}

export interface TurnList {
  /** False outside a git work tree — rollback needs git. */
  git: boolean;
  root: string | null;
  shared: boolean;
  peers: string[];
  turns: TurnPoint[];
  restores: TurnRestorePoint[];
}

export type TurnScope = "auto" | "session" | "all";

export interface TurnChange {
  path: string;
  status: "add" | "modify" | "delete";
}

export interface TurnPreview {
  changes: TurnChange[];
  excluded: string[];
  scoped: boolean;
  shared: boolean;
  patch: string;
  truncated: boolean;
}

export interface TurnRestoreOutcome {
  written: string[];
  deleted: string[];
  excluded: string[];
  failed: string[];
  redo_ref: string;
  native: { attempted: boolean; ok: boolean; message: string };
}

export interface TurnSnapshotOutcome {
  taken: boolean;
  ref: string | null;
  n: number | null;
  late: boolean;
  note: string | null;
}

export const turnSnapshot = (o: {
  cwd: string;
  sessionId: string;
  kind: "start" | "end";
  prompt?: string;
  observedMs: number;
}) => invoke<TurnSnapshotOutcome>("turn_snapshot", o);
export const turnList = (cwd: string, sessionId: string) =>
  invoke<TurnList>("turn_list", { cwd, sessionId });
export const turnPreview = (
  cwd: string,
  sessionId: string,
  target: string,
  scope: TurnScope,
) => invoke<TurnPreview>("turn_preview", { cwd, sessionId, target, scope });
export const turnRestore = (o: {
  cwd: string;
  sessionId: string;
  target: string;
  scope: TurnScope;
  claudeBin?: string | null;
  nativeUuid?: string | null;
}) => invoke<TurnRestoreOutcome>("turn_restore", o);
export const turnNativeCheckpoint = (sessionId: string, uuid: string) =>
  invoke<void>("turn_native_checkpoint", { sessionId, uuid });

export const gitWorktrees = (repo: string) =>
  invoke<WorktreeInfo[]>("git_worktrees", { repo });
export const gitWorktreeAdd = (
  repo: string,
  path: string,
  branch: string,
  create: boolean,
) =>
  invoke<CheckoutOutcome>("git_worktree_add", { repo, path, branch, create });
export const gitWorktreeAddPr = (
  repo: string,
  path: string,
  number: number,
  branch: string,
) =>
  invoke<CheckoutOutcome>("git_worktree_add_pr", {
    repo,
    path,
    number,
    branch,
  });
/** What a fresh workspace was given so it can actually build, and the install
 *  to run when cloning the dependencies wasn't possible. */
export interface BootstrapReport {
  carried: string[];
  cloned: string[];
  install: string | null;
  note: string | null;
}
/** Give a just-created workspace the two things `git worktree add` leaves out:
 *  the gitignored config, and the dependencies.
 *
 *  `phase` splits them, because they cost nothing alike. `config` copies a
 *  handful of small ignored files and is over in milliseconds — and it has to
 *  finish before an agent starts, because `.env` is in it. `deps` clones
 *  `node_modules`, which on a real repo is a hundred thousand files; a caller
 *  that has a terminal to put on screen runs it behind that terminal instead of
 *  making the user watch. Omitted means both, which is what an explicit "create a
 *  workspace" is asking for. */
export const gitWorktreeBootstrap = (
  repo: string,
  path: string,
  phase?: "config" | "deps",
) => invoke<BootstrapReport>("git_worktree_bootstrap", { repo, path, phase });
/** `force` counts rather than toggles: 1 drops uncommitted work, 2 also clears
 *  a locked workspace — git needs `remove -f -f` for that and says so. */
export const gitWorktreeRemove = (repo: string, path: string, force: 0 | 1 | 2) =>
  invoke<string>("git_worktree_remove", { repo, path, force });
/** Fast-forward a pristine workspace to the main checkout's HEAD. Refuses —
 *  never rewrites — a dirty tree or a branch with commits of its own. */
export const gitWorktreeRealign = (repo: string, path: string) =>
  invoke<string>("git_worktree_realign", { repo, path });
export const gitWorktreePrune = (repo: string) =>
  invoke<string>("git_worktree_prune", { repo });

export const ghAvailable = () => invoke<boolean>("gh_available");
export const ghPrList = (repo: string) =>
  invoke<PrInfo[]>("gh_pr_list", { repo });
export const ghPrDiff = (repo: string, number: number) =>
  invoke<string>("gh_pr_diff", { repo, number });
export const ghPrBody = (repo: string, number: number) =>
  invoke<string>("gh_pr_body", { repo, number });
/** One file as it was at a full commit id — read from git's object store, never
 *  the working tree. Rust re-validates both the id and the repo-relative path. */
export const gitShowAt = (repo: string, sha: string, path: string) =>
  invoke<string>("git_show_at", { repo, sha, path });
/** Commits in `to` that `from` lacks (both full ids, both present here). */
export const gitRevCount = (repo: string, from: string, to: string) =>
  invoke<number>("git_rev_count", { repo, from, to });
export interface ShareContext {
  /** Checkout toplevel, absolute. */
  root: string;
  /** The path relative to `root`, `/`-separated ("" for the root itself). */
  rel: string;
  /** HEAD's full id ("" on an unborn branch). */
  head: string;
  /** origin's URL, "" when there is no origin. */
  origin: string;
  /** The file differs from HEAD. */
  dirty: boolean;
}
/** What a share card needs to know about the checkout a file lives in. */
export const gitShareContext = (path: string) =>
  invoke<ShareContext>("git_share_context", { path });
/** Every saved project component's checkout (open, closed or hibernating),
 *  for placing an incoming mesh job. Desktop only: a workspace's host already
 *  answers git_share_context for every project under /workspace, so there the
 *  caller falls back to that. */
export const gitProjectCheckouts = () =>
  isRemoteHost()
    ? Promise.reject(new Error("git_project_checkouts is desktop only"))
    : invoke<{ dir: string; root: string; rel: string; origin: string; main: boolean }[]>("git_project_checkouts");
/** A repo-relative file's real path, refused when it does not exist or when
 *  any symlink on the way leads out of `repo`. Use before opening a file a
 *  link or a teammate's card named. */
export const fsRepoPath = (repo: string, path: string) =>
  invoke<string>("fs_repo_path", { repo, path });
export const ghPrReview = (
  repo: string,
  number: number,
  action: "approve" | "comment" | "request-changes",
  body?: string,
) => invoke<string>("gh_pr_review", { repo, number, action, body });
/** Check out a PR's head here — ordinary branch switching wearing gh's coat, so
 *  it refuses in the same ways and returns the same outcomes. `carry` sets the
 *  working tree aside and puts it back, as the local-changes answer does. */
export const ghPrCheckout = (repo: string, number: number, carry = false) =>
  invoke<CheckoutOutcome>("gh_pr_checkout", { repo, number, carry });
export interface PrMergeResult {
  message: string;
  /** GitHub accepted a stacked PR for background merging. */
  pending: boolean;
}
export const ghPrMerge = (
  repo: string,
  number: number,
  method: "squash" | "merge" | "rebase",
) => invoke<PrMergeResult>("gh_pr_merge", { repo, number, method });
/** Close a PR without merging. `deleteBranch` also throws away its branch (local
 *  + remote) via `gh pr close --delete-branch` — the "close it and discard it". */
export const ghPrClose = (repo: string, number: number, deleteBranch = false) =>
  invoke<string>("gh_pr_close", { repo, number, deleteBranch });
export const ghPrReady = (repo: string, number: number) =>
  invoke<string>("gh_pr_ready", { repo, number });

/** What a PR description is written from: commits and files since the merge
 *  base (bounded; the counts are the true totals) and the repo's PR template. */
export interface PrContext {
  branch: string;
  base: string;
  commits: string[];
  commit_count: number;
  files: string[];
  file_count: number;
  stat: string;
  template: string | null;
}
export const gitPrContext = (repo: string, base = "") =>
  invoke<PrContext>("git_pr_context", { repo, base });
/** Open a PR; resolves to its URL. The caller pushes the branch first. */
export const ghPrCreate = (
  repo: string,
  base: string,
  head: string,
  title: string,
  body: string,
  draft: boolean,
  reviewers?: string[],
) => invoke<string>("gh_pr_create", { repo, base, head, title, body, draft, reviewers });

// ---------- PR conversation (review threads, comments, reviews) ----------

export interface PrComment {
  /** GraphQL node id — what a reply or resolve is addressed to. */
  id: string;
  author: string;
  body: string;
  created: string;
  url: string;
  mine: boolean;
  /** OWNER / MEMBER / COLLABORATOR / CONTRIBUTOR / NONE. */
  association: string;
}

export interface PrReviewSummary extends PrComment {
  /** APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED / PENDING. */
  state: string;
  submitted: string;
  /** Head commit the review was submitted against. */
  commit: string;
}

export interface PrThread {
  id: string;
  path: string;
  line: number;
  start_line: number;
  /** LEFT or RIGHT. */
  side: string;
  resolved: boolean;
  outdated: boolean;
  comments: PrComment[];
}

export interface PrFileState {
  path: string;
  viewed: boolean;
  additions: number;
  deletions: number;
}

export interface PrConversation {
  node_id: string;
  body: string;
  head_sha: string;
  viewer: string;
  review_decision: string;
  mergeable: string;
  /** OPEN / CLOSED / MERGED — live, unlike the PrInfo the tab opened with. */
  state: string;
  /** Live rollup in PrInfo's vocabulary: PASS / FAIL / PENDING / "". */
  checks: string;
  auto_merge: boolean;
  draft: boolean;
  comments: PrComment[];
  reviews: PrReviewSummary[];
  threads: PrThread[];
  files: PrFileState[];
  my_last_review_sha: string;
}

/** One inline comment of a review that hasn't been posted yet. */
export interface DraftThread {
  path: string;
  line: number;
  start_line?: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

/** One thing a PR is attached to — an issue it closes, a PR stacked either
 *  side of it, or something that merely refers to it. */
export interface PrLink {
  /** "issue" or "pr". */
  kind: string;
  number: number;
  title: string;
  url: string;
  /** OPEN / CLOSED / MERGED. */
  state: string;
  draft: boolean;
  /** "owner/name", set only when the link leaves this repo. */
  repo: string;
  /** The branch it merges into — carried for stacked PRs only. */
  base: string;
}

/** What a PR is attached to, in four groups that mean different things:
 *  what merging it closes, what is queued behind it, what it is queued behind,
 *  and what merely mentions it. */
export interface PrLinks {
  closes: PrLink[];
  children: PrLink[];
  parents: PrLink[];
  mentions: PrLink[];
}

/** Everything the PR tab needs about the conversation, in one GraphQL call. */
export const ghPrConversation = (repo: string, number: number) =>
  invoke<PrConversation>("gh_pr_conversation", { repo, number });
/** The issues and PRs this one is attached to. `head`/`base` are the PR's own
 *  branches — the stack lookups are branch queries, and the tab already knows
 *  them, so asking GitHub for them again would be a round trip for nothing. */
export const ghPrLinks = (
  repo: string,
  number: number,
  head: string,
  base: string,
) => invoke<PrLinks>("gh_pr_links", { repo, number, head, base });
export const ghPrThreadReply = (repo: string, threadId: string, body: string) =>
  invoke<string>("gh_pr_thread_reply", { repo, threadId, body });
export const ghPrThreadResolved = (
  repo: string,
  threadId: string,
  resolved: boolean,
) => invoke<string>("gh_pr_thread_resolved", { repo, threadId, resolved });
export const ghPrFileViewed = (
  repo: string,
  prId: string,
  path: string,
  viewed: boolean,
) => invoke<void>("gh_pr_file_viewed", { repo, prId, path, viewed });
/** Submit a review and all its inline comments as one review. */
export const ghPrReviewBatch = (
  repo: string,
  prId: string,
  event: "approve" | "comment" | "request-changes",
  body: string,
  threads: DraftThread[],
) => invoke<string>("gh_pr_review_batch", { repo, prId, event, body, threads });
export const ghPrUpdateBranch = (repo: string, number: number) =>
  invoke<string>("gh_pr_update_branch", { repo, number });
export const ghPrRequestReview = (
  repo: string,
  number: number,
  reviewers: string[],
) => invoke<string>("gh_pr_request_review", { repo, number, reviewers });
/** Change a PR's base only on an explicit dashboard click. */
export const ghPrRetarget = (repo: string, number: number, base: string) =>
  invoke<string>("gh_pr_retarget", { repo, number, base });
export const ghPrAutoMerge = (
  repo: string,
  number: number,
  method: "squash" | "merge" | "rebase",
  enable: boolean,
) => invoke<string>("gh_pr_auto_merge", { repo, number, method, enable });
/** Tail of the failing checks' logs — "" when nothing is failing. */
export const ghPrFailingLogs = (repo: string, number: number) =>
  invoke<string>("gh_pr_failing_logs", { repo, number });
/** Logins with access to the repo — who "Ask for review" can offer. */
export const ghPrReviewerCandidates = (repo: string) =>
  invoke<string[]>("gh_pr_reviewer_candidates", { repo });
export const ghPrDiffSince = (repo: string, baseSha: string, headSha: string) =>
  invoke<string>("gh_pr_diff_since", { repo, baseSha, headSha });

// ---------- cross-project PR watcher ----------

/** One row of the PR inbox. Everything here comes from the batched query, so a
 *  row renders without a second call. */
export interface PrRow {
  /** Local checkout this PR belongs to — what a click opens. */
  repo: string;
  nwo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  branch: string;
  base: string;
  head_sha?: string;
  base_sha?: string;
  draft: boolean;
  created: string;
  updated: string;
  additions: number;
  deletions: number;
  mergeable: string;
  review_decision: string;
  checks: string;
  comments: number;
  threads: number;
  /** Waiting on the signed-in user's review. */
  requested_from_me: boolean;
  mine: boolean;
}

export interface PrSnapshot {
  repo: string;
  nwo: string;
  rows: PrRow[];
  viewer: string;
  fetched_ms: number;
}

/** What a whole pass cost and what failed. */
export interface PrTick {
  fetched_ms: number;
  repos: number;
  requests: number;
  cost: number;
  remaining: number;
  reset_at: string;
  errors: Record<string, string>;
  next_in: number;
}

/** Declare which repos are worth watching, and whether the user is looking.
 *  The backend owns the schedule — see src-tauri/src/prwatch.rs. */
export const prWatchSet = (paths: string[], focused: boolean) =>
  invoke<void>("pr_watch_set", { paths, focused });
/** Wake the poller (the panel's ↻). Never runs a pass of its own. */
export const prWatchNow = () => invoke<void>("pr_watch_now");
/** A repo's rows changed. Unchanged repos emit nothing at all. */
export const onPrSnapshot = (
  cb: (s: PrSnapshot) => void,
): Promise<UnlistenFn> =>
  listen<PrSnapshot>("prs:snapshot", (e) => cb(e.payload));
export const onPrTick = (cb: (t: PrTick) => void): Promise<UnlistenFn> =>
  listen<PrTick>("prs:tick", (e) => cb(e.payload));
export const onPrNext = (cb: (seconds: number) => void): Promise<UnlistenFn> =>
  listen<number>("prs:next", (e) => cb(e.payload));

// ---------- cross-session context ----------

export interface SessionDigest {
  session_id: string;
  cwd?: string;
  branch?: string;
  agent?: string;
  idle?: boolean;
  /** Lifecycle state derived from the hook stream by canopy_hook.rs:
   *  "working" (a turn is in flight), "waiting" (blocked on the user),
   *  "idle" (finished, nothing outstanding) or "ended" (session closed).
   *  Absent for pre-upgrade digests and CLIs read straight from disk. */
  state?: "working" | "waiting" | "idle" | "ended";
  /** Which rung of the evidence ladder produced `state` — a tool-name equality
   *  reads differently from a text match, and after the fact there is no other
   *  way to tell. Absent on pre-upgrade digests and on rows read from a CLI's
   *  own store, which is itself evidence: no rung, no certainty. */
  state_via?: string;
  /** How well `state` is backed. Nothing destructive may act on a state that
   *  is not `proven`. See shared/agentLife/compose.ts `reclaimable`. */
  state_confidence?: "proven" | "reported" | "inferred";
  /** Subagents (Claude's Task tool) that finished in the current turn, zeroed
   *  when the next human prompt starts. */
  subagents?: number;
  updated?: number;
  /** Seconds this session has actually spent working, over its whole life —
   *  idle and blocked-on-you spans excluded. Kept by canopy_hook.rs, which is
   *  the only writer that sees every transition; see shared/agentDuration.ts
   *  for how a row turns it into a number on screen. Absent on pre-upgrade
   *  digests and on CLIs read straight from disk. */
  active_secs?: number;
  /** Seconds in the current (or most recent) uninterrupted working stretch. */
  run_secs?: number;
  /** Unix seconds the current stretch began. For display only — the span since
   *  then is wall clock, which is the thing these fields exist to replace. */
  run_started?: number;
  prompts?: string[];
  /** The prompt that started the session, kept apart from `prompts` — that
   *  window rotates, and on a long session the reason the session exists was
   *  the first thing it dropped. Absent on pre-upgrade digests. */
  first_prompt?: string;
  /** Agent-published current focus. Kept apart from prompts so updating status
   *  never rewrites what the human asked or why the session was started. */
  working_on?: string;
  working_on_updated?: number;
  /** The agent's own task list from its latest TodoWrite call (Claude), as the
   *  hook recorded it. Statuses are `pending`, `running` or `completed`; read
   *  through normalizeTasks (src/agentTasks.ts), which does not trust the file. */
  tasks?: { text: string; status: string }[];
  tasks_updated?: number;
  files?: string[];
  /** Where the session was launched. Pinned at first sighting and never
   *  updated, unlike `cwd`, which follows the agent as it cds. */
  launch_cwd?: string;
  /** The account this conversation belongs to — resuming must relaunch
   *  against the same config dir. Absent means default. */
  profile?: string;
  /** The terminal that owns this session — our PTY id, inherited through the
   *  spawn env, as a string. Present only for sessions started under a Canopy
   *  terminal. This is the deterministic session -> surface binding: matching
   *  on titles or newest-file-by-mtime guesses, and a wrong guess attaches to
   *  someone else's conversation. */
  surface?: string;
  /** The app launch that spawned this session's terminal (env CANOPY_INSTANCE).
   *  `surface` (the PTY id) resets to 1 every launch and every instance writes
   *  to the same sessions dir, so it collides across instances/restarts; pairing
   *  a digest to a live terminal must also match this. Absent for pre-upgrade
   *  digests. */
  instance?: string;
  /** Durable task binding inherited from CANOPY_RUN_ID/CANOPY_ATTEMPT_ID. */
  run_id?: string;
  attempt_id?: string;
  /** Directory the agent's resume must run in — claude files a conversation
   *  under its project root, not the directory the agent ran in. Derived in
   *  agents.rs; may differ from `cwd`. */
  resume_cwd?: string;
  /** False when no transcript was ever persisted, so every --resume would fail. */
  resumable?: boolean;
  /** A one-shot micro-task session (CANOPY_MICRO_TASK in its launch env),
   *  recorded by the hook at first sighting. Never offered for restore —
   *  resuming a finished task re-runs it. Absent on digests written before the
   *  marker existed, and on any CLI read straight from disk. */
  micro?: boolean;
  /** True for a row reconstructed from the CLI's own on-disk store rather than
   *  our hook stream. Such a row records no lifecycle at all — the ladder
   *  (shared/agentLife/ladder.ts) refuses to read a state off it, so any view
   *  rebuilding a digest for the ladder must carry this through. */
  store?: boolean;
  /** The digest belongs to a different launch of the app, so its `surface`
   *  cannot be resolved against our live terminals. Same contract as `store`:
   *  drop it in transit and the ladder trusts a state it must not. */
  foreign?: boolean;
}

/** Publish which projects share context between their agent sessions. The hook
 *  helper reads this; a project absent (or disabled) here shares nothing. */
export const setContextScopes = (
  scopes: { name: string; roots: string[]; enabled: boolean }[],
) => invoke<void>("set_context_scopes", { scopes });

/** Every agent conversation this machine has a record of: Canopy's own hook
 *  records, plus each CLI's own on-disk store. `roots` are the open project's
 *  directories — the stores that file themselves by project (gemini, aider)
 *  can only be found through them. */
export const sessionDigests = (roots?: string[]) =>
  invoke<SessionDigest[]>("session_digests", { roots });

/** Drop a session the user no longer wants offered for restore. */
export const sessionForget = (sessionId: string) =>
  invoke<void>("session_forget", { sessionId });

// ---------- session documents (src-tauri/src/session_doc.rs) ----------

/** One message from an agent CLI's own transcript. `message` = a store that
 *  does not say who wrote it. Tool calls and injected context are skipped. */
export interface TranscriptLine {
  role: "user" | "assistant" | "message";
  text: string;
}

/** The end of one conversation's transcript, oldest first: at most
 *  `maxBytes` read from the file's end. Empty when the CLI keeps no transcript
 *  Canopy can read. `roots` find the per-project stores. */
export const sessionTranscriptTail = (args: {
  sessionId: string;
  agent: string;
  roots: string[];
  profile?: string | null;
  maxBytes?: number;
}) =>
  invoke<TranscriptLine[]>("session_transcript_tail", {
    sessionId: args.sessionId,
    agent: args.agent,
    roots: args.roots,
    profile: args.profile ?? null,
    maxBytes: args.maxBytes ?? null,
  });

// ---------- session activity (src-tauri/src/session_activity.rs) ----------

/** One subagent a session spawned, read from its transcript. */
export interface SubagentRun {
  id: string;
  agent_id: string | null;
  description: string;
  kind: string | null;
  model?: string | null;
  prompt?: string | null;
  status: "running" | "done" | "failed" | "stopped";
  background: boolean;
  started_ms: number | null;
  ended_ms: number | null;
  duration_ms: number | null;
  tokens: number | null;
  tool_uses: number | null;
  result: string | null;
}

export interface SubagentToolCall {
  name: string;
  summary: string;
}

export interface SubagentMessage {
  role: "user" | "assistant" | "tool_error";
  text: string;
  tools: SubagentToolCall[];
  at_ms: number | null;
}

export interface SubagentConversation {
  model: string | null;
  messages: SubagentMessage[];
  truncated: boolean;
}

export interface SessionActivity {
  subagents: SubagentRun[];
  /** The context the latest reply was given, in tokens. */
  context: { model: string | null; tokens: number; at_ms: number | null } | null;
  compactions: { at_ms: number | null; trigger: string; pre_tokens: number | null; post_tokens: number | null }[];
}

/** A session's subagents and context use; null when its CLI's transcript
 *  does not record them, or there is no transcript to read. */
export const sessionActivity = (args: { sessionId: string; agent: string; roots: string[]; profile?: string | null }) =>
  invoke<SessionActivity | null>("session_activity", {
    sessionId: args.sessionId,
    agent: args.agent,
    roots: args.roots,
    profile: args.profile ?? null,
  });

/** Read one subagent's own conversation transcript (`subagents/agent-<id>.jsonl`). */
export const subagentConversation = (args: {
  sessionId: string;
  agent: string;
  agentId: string;
  roots: string[];
  profile?: string | null;
}) =>
  invoke<SubagentConversation | null>("subagent_conversation", {
    sessionId: args.sessionId,
    agent: args.agent,
    agentId: args.agentId,
    roots: args.roots,
    profile: args.profile ?? null,
  });

/** Compact a session headlessly inside a cloud workspace, where it lives
 *  (packages/remote-host/session-compact.mjs). Served by the workspace host
 *  only: on this computer contextCompaction.ts runs the CLI itself. */
export const sessionCompact = (args: {
  agent: string;
  sessionId: string;
  cwd: string;
  instructions: string;
  profile?: string | null;
}) =>
  invoke<{
    ok: boolean;
    preTokens?: number | null;
    postTokens?: number | null;
    message?: string;
    contextWindows?: Record<string, number>;
  }>("session_compact", { ...args, profile: args.profile ?? null });

// ---------- team relay ----------

export interface RelayMember {
  id: string;
  name: string;
  joined_ms: number;
  is_host: boolean;
  /** Ed25519 identity public key (hex) proven on the direct link. */
  key: string | null;
  /** Trust-on-first-use verdict from our perspective:
   *  "self" us | "new" first sight | "known" pinned & matches |
   *  "changed" pinned but key differs (warn!) | "relayed" host-asserted. */
  trust: "self" | "new" | "known" | "changed" | "relayed" | "";
}

/** Who we are on the relay right now. role "off" = not hosting, not joined. */
export interface RelayStatus {
  role: "off" | "host" | "client";
  code: string | null;
  port: number | null;
  /** Host only: LAN addresses teammates can reach us on. */
  ips: string[];
  /** Client only: the host address we joined. */
  addr: string | null;
  self_id: string | null;
  name: string | null;
  /** Host only: "local" (LAN) or "public" (internet-reachable). */
  visibility: "local" | "public" | null;
  /** Host only, public mode: the internet-facing address teammates dial. */
  public_ip: string | null;
  members: RelayMember[];
}

export interface RelayChatMsg {
  id: string;
  /** Set on entries synthesised from a completed file transfer, so the
   *  conversation records what was sent/received as well as what was said. */
  file?: { name: string; path: string | null; direction: "in" | "out" };
  from: string;
  from_name: string;
  /** null = everyone; an id = a direct message. */
  to: string | null;
  text: string;
  ts: number;
}

export interface RelayCommandMsg {
  id: string;
  from: string;
  from_name: string;
  to: string | null;
  /** e.g. "open-pr" — the payload's shape belongs to the kind. */
  kind: string;
  payload: unknown;
  ts: number;
}

export const relayStatus = () => invoke<RelayStatus>("relay_status");
export const relayHostStart = (
  name: string,
  visibility: "local" | "public",
  port?: number,
) => invoke<RelayStatus>("relay_host_start", { name, visibility, port });
export const relayHostStop = () => invoke<RelayStatus>("relay_host_stop");
export const relayRegenerateCode = () =>
  invoke<RelayStatus>("relay_regenerate_code");
export const relayConnect = (addr: string, code: string, name: string) =>
  invoke<RelayStatus>("relay_connect", { addr, code, name });
export const relayDisconnect = () => invoke<RelayStatus>("relay_disconnect");

/** Canopy Remote — the embedded control-panel server (src-tauri/src/portal.rs).
 *  Separate from the team relay: this drives your own agents from a browser. */
export interface RemoteStatus {
  enabled: boolean;
  port: number;
  /** The PIN to enter in the portal — present only while enabled. */
  pin: string | null;
  /** Same-network `http://<lan-ip>:<port>/remote` addresses. */
  urls: string[];
  /** `http://<public-ip>:<port>/remote` — needs TCP <port> port-forwarded. */
  public_url: string | null;
  /** Inline SVG QR of the primary LAN URL, for scan-to-connect. */
  qr_svg: string | null;
}
export const remoteStatus = () => invoke<RemoteStatus>("remote_status");
export const remoteEnable = () => invoke<RemoteStatus>("remote_enable");
export const remoteDisable = () => invoke<RemoteStatus>("remote_disable");
export const remoteRotatePin = () => invoke<RemoteStatus>("remote_rotate_pin");
/** Push the current theme tokens (var name → color) so the portal matches the
 *  desktop's skin. */
export const remoteSetTheme = (theme: Record<string, string>) =>
  invoke<void>("remote_set_theme", { theme });
export const remoteSetClis = (clis: import("../shared/model").RemoteCli[]) =>
  invoke<void>("remote_set_clis", { clis });
/** Push the companion's presence + transcript tail — the desktop frontend is
 *  the only place that has them (see remoteCompanion.ts). */
export const remoteSetCompanion = (
  companion: import("../shared/model").RemoteCompanion,
) => invoke<void>("remote_set_companion", { companion });
/** Push the ids of hibernating projects — the marker lives in this frontend's
 *  localStorage (hibernation.ts), so Rust can only be told. */
export const remoteSetHibernated = (ids: string[]) =>
  invoke<void>("remote_set_hibernated", { ids });
/** Push the attention channel (see remoteAttention.ts) — questions raised in
 *  the desktop UI never touch the hook stream the portal already gets. */
export const remoteSetAttention = (
  items: import("../shared/model").RemoteAttentionItem[],
) => invoke<void>("remote_set_attention", { items });
/** A QR SVG for any URL (LAN address or the active tunnel URL). */
export const remoteQr = (text: string) =>
  invoke<string | null>("remote_qr", { text });

/** Public-link tunnel (Cloudflare / ngrok / Tailscale). Exposes the portal to
 *  the internet so it loads from any browser without router config. */
export interface TunnelState {
  running: boolean;
  provider: string | null;
  url: string | null;
  message: string | null;
}
export const tunnelStart = (provider: string, port: number, token?: string) =>
  invoke<TunnelState>("tunnel_start", { provider, port, token });
export const tunnelStop = () => invoke<TunnelState>("tunnel_stop");
export const tunnelStatus = () => invoke<TunnelState>("tunnel_status");
export const onTunnelState = (
  cb: (s: TunnelState) => void,
): Promise<UnlistenFn> =>
  listen<TunnelState>("tunnel:state", (e) => cb(e.payload));

/** The installed Tailscale on this desktop (tailnet.rs). Canopy only reads its
 *  status and opens its app; it never signs in or changes Tailscale. */
export type TailscaleKind =
  | "notInstalled"
  | "off"
  | "needsLogin"
  | "needsApproval"
  | "starting"
  | "tooOld"
  | "running";
export interface TailscaleMachine {
  name: string;
  dnsName: string;
  ip: string | null;
  /** The only key Allow takes; null cannot be allowed. */
  stableId: string | null;
  online: boolean;
  /** May connect in to terminals on this machine. */
  allowed: boolean;
}
/** Whether this app is listening for allowed machines (tailnet_serve.rs). */
export interface TailscaleListener {
  state: "off" | "listening" | "portInUse" | "noInterface" | "unavailable";
  port: number;
}
export interface TailscaleView {
  kind: TailscaleKind;
  version: string | null;
  minVersion: string;
  canOpenApp: boolean;
  thisMachine: TailscaleMachine | null;
  machines: TailscaleMachine[];
  allowError: string | null;
  listener?: TailscaleListener;
}
export const tailscaleStatus = () => invoke<TailscaleView>("tailscale_status");
export const tailscaleAllowSet = (stableId: string, allowed: boolean) =>
  invoke<void>("tailscale_allow_set", { stableId, allowed });
export const tailscaleAllowedList = () => invoke<string[]>("tailscale_allowed_list");
export const tailscaleOpenApp = () => invoke<void>("tailscale_open_app");

/** Terminals on another machine in this tailnet (tailnet_client.rs on this
 *  side, tailnet_serve.rs on the other). Contract, shared by both Rust halves:
 *
 *  - `tailnet_remote_list { stableId }` -> TailnetRemoteTerminal[]. Connects to
 *    the machine (whois-pinned), checks the session version and lists its
 *    terminals. It is also what Connect does.
 *  - `tailnet_remote_open { stableId, remoteId }` -> TailnetRemoteOpened.
 *    Registers a proxy session in the local PtyManager, attached to that remote
 *    terminal. The UI then opens an ordinary terminal tab on `ptyId`.
 *  - `tailnet_remote_close { ptyId }` -> void. Detaches and drops the proxy
 *    session; never ends the process on the other machine.
 *  - `tailnet_remote_reconnect { ptyId }` -> void. Restarts a link that gave up
 *    ("lost"); progress arrives as `tailnet:remote_state`.
 *
 *  A rejection is one of TailnetRemoteError. The UI shows the same "didn't
 *  accept the connection" text for every other rejection (and for a missing
 *  command), so a refused machine learns nothing about why. */
export type TailnetRemoteError = "tailscale_off" | "older_canopy" | "refused";
export interface TailnetRemoteTerminal {
  /** The terminal's id on the other machine. */
  remoteId: number;
  title: string;
  cwd: string;
  command: string | null;
  status: "running" | "exited";
  exitCode: number | null;
}
export interface TailnetRemoteOpened {
  /** The proxy session's id in this machine's PtyManager. */
  ptyId: number;
  sessionGeneration: number;
  cwd: string;
  title: string;
  /** Display name of the other machine, for the tab prefix. */
  machine: string;
}
/** Event `tailnet:remote_state`, once per change of an open link. After
 *  "reconnecting" attempts count up from 1 (backoff 1/2/4/8/16/30 s); "lost"
 *  is sent after 5 minutes without a link; "revoked" means the other machine
 *  turned Allow off (the tab is closed by the UI); "ended" means the remote
 *  process exited. */
export interface TailnetRemoteState {
  ptyId: number;
  stableId: string;
  state: "connected" | "reconnecting" | "lost" | "revoked" | "ended";
  attempt: number | null;
  exitCode: number | null;
}
export const tailnetRemoteList = (stableId: string) =>
  invoke<TailnetRemoteTerminal[]>("tailnet_remote_list", { stableId });
export const tailnetRemoteOpen = (stableId: string, remoteId: number) =>
  invoke<TailnetRemoteOpened>("tailnet_remote_open", { stableId, remoteId });
export const tailnetRemoteClose = (ptyId: number) =>
  invoke<void>("tailnet_remote_close", { ptyId });
export const tailnetRemoteReconnect = (ptyId: number) =>
  invoke<void>("tailnet_remote_reconnect", { ptyId });
export const onTailnetRemoteState = (
  cb: (s: TailnetRemoteState) => void,
): Promise<UnlistenFn> =>
  listen<TailnetRemoteState>("tailnet:remote_state", (e) => cb(e.payload));

/** Which of these commands are installed (login-shell PATH). */
export const whichCheck = (commands: string[]) =>
  invoke<Record<string, boolean>>("which_check", { commands });
/** Stdout of one allowlisted donor-CLI model-list command (see MODEL_DONORS in
 *  agents.rs), or null when that donor can't answer — not installed, needs a
 *  tty, timed out. `query` indexes the donor's own argv table; nothing about
 *  the command line crosses this boundary. */
export const modelCatalog = (donor: string, query: number) =>
  invoke<string | null>("model_catalog", { donor, query });
/** Resolves with the stamped message — the sender's UI appends it; the relay
 *  never echoes a frame back to its author. */
export const relaySendChat = (to: string | null, text: string) =>
  invoke<RelayChatMsg>("relay_send_chat", { to, text });
export const relaySendCommand = (
  to: string | null,
  kind: string,
  payload: unknown,
) => invoke<RelayCommandMsg>("relay_send_command", { to, kind, payload });

export const onRelayState = (
  cb: (s: RelayStatus) => void,
): Promise<UnlistenFn> =>
  listen<RelayStatus>("relay:state", (e) => cb(e.payload));
export const onRelayChat = (
  cb: (m: RelayChatMsg) => void,
): Promise<UnlistenFn> =>
  listen<RelayChatMsg>("relay:chat", (e) => cb(e.payload));
export const onRelayCommand = (
  cb: (m: RelayCommandMsg) => void,
): Promise<UnlistenFn> =>
  listen<RelayCommandMsg>("relay:command", (e) => cb(e.payload));

/** Live collaborative editing. `doc` is an opaque id minted by the sharer; the
 *  backend never learns which file it refers to, and no path is ever sent —
 *  see docs/collab-editing.md §5. Separate from sendCommand because this runs
 *  at a frame per keystroke and must not touch the inbox or notifications. */
export const relaySendCollab = (
  to: string | null,
  doc: string,
  body: import("./collab").CollabBody,
) => invoke<void>("relay_send_collab", { to, doc, body });
export const onRelayCollab = (
  cb: (m: import("./collab").CollabMsg) => void,
): Promise<UnlistenFn> =>
  listen<import("./collab").CollabMsg>("relay:collab", (e) => cb(e.payload));

/** Remote desktop over the relay (docs/remote-desktop.md). Nothing is shared
 *  until the teammate accepts `desk:state` with state "requested" locally. */
export const deskRequest = (to: string, mode: import("./desk").DeskMode) =>
  invoke<string>("desk_request", { to, mode });
export const deskRespond = (
  session: string,
  accept: boolean,
  mode: import("./desk").DeskMode,
) => invoke<void>("desk_respond", { session, accept, mode });
export const deskSendInput = (
  session: string,
  event: import("./desk").InputEvent,
) => invoke<void>("desk_send_input", { session, event });
export interface DeskPerms {
  screen: boolean;
  input: boolean;
}
export const deskPermissions = () => invoke<DeskPerms>("desk_permissions");
export const deskRequestPermission = (kind: "screen" | "input") =>
  invoke<void>("desk_request_permission", { kind });
/** A permission desk.rs does not answer. "unasked": macOS has not asked yet
 *  and will on first use. "unknown": could not tell. */
export type PrivacyGrant = "granted" | "denied" | "unasked" | "unknown";
export interface PrivacyStatus {
  full_disk: PrivacyGrant;
  microphone: PrivacyGrant;
}
export const privacyStatus = () => invoke<PrivacyStatus>("privacy_status");
export const privacyOpenSettings = (kind: "full_disk" | "microphone" | "notifications") =>
  invoke<void>("privacy_open_settings", { kind });
export const deskEnd = (session: string) =>
  invoke<void>("desk_end", { session });
export const deskStatus = () =>
  invoke<import("./desk").DeskStatus | null>("desk_status");
export const onRelayDesk = (
  cb: (m: import("./desk").DeskMsg) => void,
): Promise<UnlistenFn> =>
  listen<import("./desk").DeskMsg>("relay:desk", (e) => cb(e.payload));
export const onDeskState = (
  cb: (s: import("./desk").DeskStateEvent) => void,
): Promise<UnlistenFn> =>
  listen<import("./desk").DeskStateEvent>("desk:state", (e) => cb(e.payload));

/** A "file-offer" command's payload: where to fetch, the one-time token that
 *  gates the fetch, and the hash the received bytes must match. */
export interface RelayFileOffer {
  name: string;
  size: number;
  sha256: string;
  addrs: string[];
  token: string;
}

export interface RelayTransferEvent {
  /** Correlates with the progress stream. Non-secret (never the token). */
  id: string;
  direction: "in" | "out";
  name: string;
  total: number;
  ok: boolean;
  /** in+ok: saved path; out+ok: receiver's name; !ok: what failed. */
  detail: string;
  /** The member on the other end, so a finished transfer can be filed into
   *  that conversation instead of only flashing past as a toast. */
  peer: string | null;
}

export interface RelayTransferProgress {
  id: string;
  direction: "in" | "out";
  name: string;
  done: number;
  total: number;
}

/** Offer a file to a member: the bytes go peer-to-peer, only the offer rides
 *  the relay. Resolves once the offer is sent; the outcome arrives later as a
 *  relay:transfer event. */
export const relayOfferFile = (to: string, path: string) =>
  invoke<void>("relay_offer_file", { to, path });
export const relayAcceptFile = (
  offer: RelayFileOffer,
  dest: string,
  from?: string | null,
) => invoke<void>("relay_accept_file", { ...offer, dest, from: from ?? null });
export const onRelayTransfer = (
  cb: (e: RelayTransferEvent) => void,
): Promise<UnlistenFn> =>
  listen<RelayTransferEvent>("relay:transfer", (e) => cb(e.payload));
export const onRelayTransferProgress = (
  cb: (e: RelayTransferProgress) => void,
): Promise<UnlistenFn> =>
  listen<RelayTransferProgress>("relay:transfer-progress", (e) =>
    cb(e.payload),
  );

// ---------- issue trackers ----------

/** One ticket, whatever the tracker. See src/trackers.ts for the provider
 *  registry that produces these. */
export interface TicketInfo {
  id: string;
  title: string;
  state: string;
  state_type: string;
  assignee: string | null;
  mine: boolean;
  url: string;
  branch: string | null;
  body: string;
  priority: string;
  /** Provider update cursor used to turn tracker refreshes into workflow
   * events. Optional for older native builds and synthetic test rows. */
  updated_at?: string;
}

export interface GhAuth {
  installed: boolean;
  path: string;
  authenticated: boolean;
  account: string;
  host: string;
  detail: string;
}

export const ghAuth = () => invoke<GhAuth>("gh_auth");

export const ghIssueList = (repo: string) =>
  invoke<TicketInfo[]>("gh_issue_list", { repo });
export interface IssueComment {
  id: string;
  author: string;
  body: string;
  created_at: string;
  url: string;
}

export interface IssueStateOption {
  id: string;
  name: string;
}

export interface IssueDetail {
  internal_id: string;
  author: string;
  created_at: string;
  updated_at: string;
  state: string;
  state_id: string;
  states: IssueStateOption[];
  comments: IssueComment[];
}

export const ghIssueDetail = (repo: string, number: number) =>
  invoke<IssueDetail>("gh_issue_detail", { repo, number });
export const ghIssueSetState = (repo: string, number: number, open: boolean) =>
  invoke<void>("gh_issue_set_state", { repo, number, open });
export const ghIssueComment = (repo: string, number: number, body: string) =>
  invoke<void>("gh_issue_comment", { repo, number, body });
export const linearIssues = (apiKey: string) =>
  invoke<TicketInfo[]>("linear_issues", { apiKey });
export const linearIssueDetail = (apiKey: string, identifier: string) =>
  invoke<IssueDetail>("linear_issue_detail", { apiKey, identifier });
export const linearIssueSetState = (apiKey: string, issueId: string, stateId: string) =>
  invoke<void>("linear_issue_set_state", { apiKey, issueId, stateId });
export const linearIssueComment = (apiKey: string, issueId: string, body: string) =>
  invoke<void>("linear_issue_comment", { apiKey, issueId, body });

// ---- voice dictation (local ASR: Parakeet / SenseVoice / Moonshine) ----

export interface DictationModel {
  id: string;
  name: string;
  /** BCP-47 language codes the model covers. */
  languages: string[];
  size_mb: number;
  downloaded: boolean;
  multilingual: boolean;
  is_default: boolean;
}

export interface DictationStatus {
  recording: boolean;
  /** Model id currently downloading, if any. */
  downloading: string | null;
  /** Model id currently loaded in memory, if any. */
  loaded: string | null;
}

export interface DictationProgress {
  /** Which model this event is about. */
  model: string;
  /** "transcribe" arrives only for recordings long enough to be split into
   *  chunks; `pct` is the share of chunks already through the model. */
  phase: "download" | "extract" | "load" | "transcribe" | "ready" | "error";
  pct: number;
  message: string | null;
}

export const dictationModels = () =>
  invoke<DictationModel[]>("dictation_models");
export const dictationStatus = () =>
  invoke<DictationStatus>("dictation_status");
export const dictationDownload = (modelId: string) =>
  invoke<void>("dictation_download", { modelId });
export const dictationDeleteModel = (modelId: string) =>
  invoke<void>("dictation_delete_model", { modelId });
/** Resolves to "recording" (mic live) or "downloading" (model fetch started).
 *  `streaming` turns on the live preview loop (dictation:partial events); it
 *  costs a core while recording and does not change the final text. */
export const dictationStart = (
  modelId: string,
  streaming?: boolean,
  language?: string,
  muteOutput?: boolean,
) =>
  invoke<string>("dictation_start", {
    modelId,
    streaming: streaming ?? false,
    language: language || null,
    muteOutput: muteOutput ?? false,
  });
/** Stops the mic and resolves to the transcribed text. `language` is an
 *  optional BCP-47 hint (empty/undefined = auto-detect). */
export const dictationStop = (language?: string) =>
  invoke<string>("dictation_stop", { language: language || null });
export const dictationCancel = () => invoke<void>("dictation_cancel");
/** Turn the local System One model on (download after install) or off (stop and delete). */
export const systemOneEnable = (enabled: boolean) => invoke<void>("system_one_enable", { enabled });
/** Whether this build/platform can run dictation (false on Intel macOS, which
 *  has no compatible ONNX Runtime). The UI hides dictation entirely when false. */
export const dictationSupported = () => invoke<boolean>("dictation_supported");
export const onDictationProgress = (
  cb: (p: DictationProgress) => void,
): Promise<UnlistenFn> =>
  listen<DictationProgress>("dictation:progress", (e) => cb(e.payload));

/** Live transcription while the mic is open, split into the part successive
 *  decodes agree on and the tail they don't (see dictation.rs). Only fires
 *  when dictation_start was passed streaming: true. */
export interface DictationPartial {
  confirmed: string;
  unconfirmed: string;
}
export const onDictationPartial = (
  cb: (p: DictationPartial) => void,
): Promise<UnlistenFn> =>
  listen<DictationPartial>("dictation:partial", (e) => cb(e.payload));

/** Input loudness as RMS in 0..1, ~30 times a second while recording. Drives
 *  the pill's visualiser. Raw, not normalised — speech sits around 0.02–0.2,
 *  so callers scale it themselves. */
export const onDictationLevel = (
  cb: (rms: number) => void,
): Promise<UnlistenFn> =>
  listen<number>("dictation:level", (e) => cb(e.payload));

// ---------- Android ----------

export interface AndroidSdk {
  root: string;
  adb: string;
  /** The `android` CLI; null when cmdline-tools was never installed. */
  cli: string | null;
}

export interface AndroidSdkStatus {
  sdk: AndroidSdk | null;
  /** What to install, phrased for the user. Empty means everything is there. */
  missing: string[];
}

export interface AndroidDevice {
  serial: string;
  state: string;
  model: string;
  emulator: boolean;
  /** Set for a device another machine lent this computer ("redroid12 on
   *  build-box"); its serial is only the local end of the tunnel. */
  label?: string;
}

/** `projectDir` locates the SDK: a project's local.properties pins one, and it
 *  outranks the environment the same way it does for Gradle. */
export const androidSdkStatus = (projectDir?: string) =>
  invoke<AndroidSdkStatus>("android_sdk_status", { projectDir });

export const androidDevices = (projectDir?: string) =>
  invoke<AndroidDevice[]>("android_devices", { projectDir });

/** Emulators, each with whether it can actually boot. `android emulator start`
 *  exits 0 on an AVD whose system image is gone, so this is checked up front
 *  rather than discovered as an unexplainable failure afterwards. */
export const androidAvds = (projectDir?: string) =>
  invoke<AndroidAvd[]>("android_avds", { projectDir });

export interface AndroidAvd {
  name: string;
  ready: boolean;
  /** Why it can't boot, in the user's terms; null when it can. */
  problem: string | null;
}

/** Resolves once the emulator is genuinely usable, with its serial. */
export const androidEmulatorStart = (name: string, projectDir?: string) =>
  invoke<string>("android_emulator_start", { name, projectDir });

export const androidEmulatorStop = (serial: string, projectDir?: string) =>
  invoke<void>("android_emulator_stop", { serial, projectDir });

/** PNG bytes of the device screen, as an ArrayBuffer — no base64 round trip. */
export const androidScreencap = (serial: string, projectDir?: string) =>
  invoke<ArrayBuffer>("android_screencap", { serial, projectDir });

/** uiautomator's XML: the only source with a rectangle on every node, which is
 *  what hit-testing a click needs. */
export const androidUiDump = (serial: string, projectDir?: string) =>
  invoke<string>("android_ui_dump", { serial, projectDir });

/** The same tree as the `android` CLI's JSON — what an agent reads. */
export const androidLayout = (serial: string, projectDir?: string) =>
  invoke<string>("android_layout", { serial, projectDir });

/** `package/activity` in front, or "" when nothing is focused. */
export const androidForeground = (serial: string, projectDir?: string) =>
  invoke<string>("android_foreground", { serial, projectDir });

export const androidTap = (serial: string, x: number, y: number, projectDir?: string) =>
  invoke<void>("android_tap", { serial, x, y, projectDir });

/** `adb reverse` each port, so the device reaches this computer's (forwarded) loopback. Returns the ports set up. */
export const androidReverse = (serial: string, ports: number[], projectDir?: string) =>
  invoke<number[]>("android_reverse", { serial, ports, projectDir });

/** Undo `androidReverse` for these ports. Errors are ignored natively. */
export const androidReverseRemove = (serial: string, ports: number[], projectDir?: string) =>
  invoke<void>("android_reverse_remove", { serial, ports, projectDir });

export const androidText = (serial: string, text: string, projectDir?: string) =>
  invoke<void>("android_text", { serial, text, projectDir });

export const androidSwipe = (
  serial: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  ms?: number,
  projectDir?: string,
) => invoke<void>("android_swipe", { serial, x1, y1, x2, y2, ms, projectDir });

export const androidKey = (serial: string, key: string, projectDir?: string) =>
  invoke<void>("android_key", { serial, key, projectDir });

export const androidLogcat = (
  serial: string,
  packageName?: string,
  lines?: number,
  projectDir?: string,
) => invoke<string>("android_logcat", { serial, package: packageName, lines, projectDir });

/** Build targets and where their APKs land, straight from Gradle. */
export const androidDescribe = (projectDir: string) =>
  invoke<string>("android_describe", { projectDir });

export const androidRun = (projectDir: string, apk: string, serial: string) =>
  invoke<string>("android_run", { projectDir, apk, serial });

// ---------------------------------------------------------------------------
// Cleanup: reclaiming the disk the projects only borrowed (cleanup.rs).

export interface CleanupTarget {
  path: string;
  /** The allowlist entry that matched — "node_modules", "target". */
  name: string;
  /** Where it sits inside its checkout ("packages/web/node_modules"). */
  rel: string;
  category: "cache" | "build" | "deps";
  bytes: number;
  files: number;
  /** Days since the newest file inside was written — when the build last ran. */
  idle_days: number;
  /** What brings it back. Shown, never run. */
  regenerate: string;
  workspace: string;
  recommended: boolean;
  /** Why it isn't recommended, in words the row shows as-is. */
  hold: string | null;
  /** Its size is a floor: the file count hit the scan's budget. */
  partial: boolean;
}

export interface CleanupWorkspace {
  path: string;
  name: string;
  branch: string | null;
  main: boolean;
  dirty: number;
  busy: boolean;
  asleep: boolean;
  idle_days: number | null;
  /** Its work is already in the base branch, and how we know ("already merged
   *  into origin/main"). The reason a workspace this new is being offered. */
  landed: string | null;
  bytes: number;
  recommended_bytes: number;
}

export interface CleanupScan {
  workspaces: CleanupWorkspace[];
  targets: CleanupTarget[];
  bytes: number;
  recommended_bytes: number;
  skipped: string[];
  truncated: boolean;
}

export interface CleanupOutcome {
  removed: string[];
  bytes: number;
  failed: [string, string][];
  refused: string[];
  trashed: boolean;
}

/** Find disposable directories under the open projects. `busy` is every cwd
 *  something live is running in and `asleep` the roots of hibernating projects:
 *  both only ever take rows *out* of the default selection. */
export const cleanupScan = (roots: string[], busy: string[], asleep: string[]) =>
  invoke<CleanupScan>("cleanup_scan", { roots, busy, asleep });

/** Delete the chosen directories. Every path is re-checked against the
 *  allowlist in Rust, so this can only ever remove what a scan would produce. */
export const cleanupRun = (paths: string[], trash: boolean) =>
  invoke<CleanupOutcome>("cleanup_run", { paths, trash });

export interface CleanupProgress {
  workspace: string;
  done: number;
  total: number;
}

/** One event per checkout the scan finishes, so the dialog can say where it is
 *  instead of showing a spinner for a minute. */
export const onCleanupProgress = (
  cb: (p: CleanupProgress) => void,
): Promise<UnlistenFn> =>
  listen<CleanupProgress>("cleanup:progress", (e) => cb(e.payload));

export interface DiskUsage {
  mount: string;
  label: string;
  total_bytes: number;
  free_bytes: number;
}

/** The volumes the open projects live on. A statfs per mount — no walking, so
 *  the usage panel can poll it like it polls plan limits. */
export const cleanupDisk = (roots: string[]) =>
  invoke<DiskUsage[]>("cleanup_disk", { roots });

// ------------------------------------------------------ structured task runner

export type StructuredRunnerOut =
  | { kind: "line"; text: string }
  | { kind: "stderr"; text: string }
  | { kind: "exit"; code: number | null };

export async function structuredRunnerSpawn(
  attemptId: string,
  controlToken: string,
  opts: {
    command: string;
    args: string[];
    cwd?: string;
    env?: [string, string][];
    /** Whether the child gets a writable stdin. See ProjectRunnerProcess. */
    keepStdin?: boolean;
  },
  onData: (out: StructuredRunnerOut) => void,
): Promise<void> {
  if (!opts.cwd) throw new Error("A project runner requires a cwd");
  const channel = createChannel<StructuredRunnerOut>();
  channel.onmessage = onData;
  return invoke("structured_runner_spawn", {
    attemptId,
    controlToken,
    ...opts,
    cwd: opts.cwd,
    keepStdin: opts.keepStdin !== false,
    onData: channel,
  });
}

export const structuredRunnerWrite = (
  attemptId: string,
  controlToken: string,
  line: string,
) => invoke<void>("structured_runner_write", { attemptId, controlToken, line });

export const structuredRunnerKill = (attemptId: string, controlToken: string) =>
  invoke<void>("structured_runner_kill", { attemptId, controlToken });

// ------------------------------------------------------------- brain calls

/** One read-only, one-shot run of the brain CLI (src-tauri/src/brain.rs).
 *  Output arrives on `onData` and ends with `exit`; `callId` is minted by the
 *  caller and is what `brainKill` stops. Use `askBrain` (brainCall.ts) rather
 *  than this — it owns argv, parsing, metering and the budget gate. */
export async function brainCallSpawn(
  callId: string,
  opts: {
    command: string;
    args: string[];
    cwd: string;
    env?: [string, string][];
    timeoutMs?: number;
    /** Keep a writable stdin (an ACP agent). Headless CLIs leave it off. */
    keepStdin?: boolean;
  },
  onData: (out: StructuredRunnerOut) => void,
): Promise<void> {
  const channel = createChannel<StructuredRunnerOut>();
  channel.onmessage = onData;
  return invoke("brain_call", { callId, ...opts, onData: channel });
}

/** Stop a brain call. Idempotent: a call that already ended is not an error. */
export const brainKill = (callId: string) => invoke<void>("brain_kill", { callId });

/** Write one line to the stdin of a brain call started with `keepStdin`. */
export const brainWrite = (callId: string, line: string) =>
  invoke<void>("brain_write", { callId, line });

/** The absolute directory a brain call with an empty cwd runs in (home). */
export const brainHome = () => invoke<string>("brain_home");

// ------------------------------------------------------------------ ledger

/** Wire shape of a ledger entry (src-tauri/src/ledger.rs). ledger.ts owns
 *  the typed view; this is just what crosses the bridge. */
export interface LedgerEntryWire {
  id: string;
  kind: string;
  ts: number;
  root: string;
  author: { kind: string; name: string; sessionId?: string; cli?: string; ptyId?: number };
  scope: string;
  subject?: string;
  ref?: { kind: string; id: string };
  data: unknown;
  expiresAt?: number;
  supersedes?: string;
  status?: string;
}

export interface LedgerQueryWire {
  kinds?: string[];
  refKind?: string;
  refId?: string;
  sinceTs?: number;
  limit?: number;
}

export const ledgerAppend = (
  root: string,
  entry: Omit<LedgerEntryWire, "id" | "ts" | "root"> & { id?: string; ts?: number; root?: string },
) => invoke<LedgerEntryWire>("ledger_append", { root, entry });

export const ledgerQuery = (root: string, query: LedgerQueryWire) =>
  invoke<LedgerEntryWire[]>("ledger_query", { root, query });

/** The canonical repository root `path` files under (its main checkout). */
export const ledgerRoot = (path: string) => invoke<string>("ledger_root", { path });

export const ledgerUpdateStatus = (root: string, id: string, status: string) =>
  invoke<LedgerEntryWire>("ledger_update_status", { root, id, status });

/** Every appended entry, from any window or writer. */
export const onLedgerAppended = (
  cb: (entry: LedgerEntryWire) => void,
): Promise<UnlistenFn> =>
  listen<LedgerEntryWire>("ledger-appended", (e) => cb(e.payload));

// ---------------------------------------------------------------- companion

/** One thing the companion's CLI said. `line` is a raw stdout line — expected
 *  to be JSON, deliberately unparsed in Rust so the protocol stays owned by
 *  structuredEvents.ts (see companion.rs). */
export type CompanionOut =
  | { kind: "line"; text: string }
  | { kind: "stderr"; text: string }
  | { kind: "exit"; code: number | null };

export interface CompanionStatus {
  running: boolean;
  generation: number;
}

/** The companion's own directory (`~/.canopy/companion`) as an absolute path. */
export const companionDir = () => invoke<string>("companion_dir");

/** Start the companion's CLI on plain pipes, replacing any already running.
 *  Not a PTY: the structured tier speaks JSON lines, and a terminal's line
 *  discipline would echo them back and truncate the long ones. */
export async function companionSpawn(
  opts: {
    command: string;
    args: string[];
    cwd?: string;
    env?: [string, string][];
    /** Keep a writable stdin pipe for a streaming protocol. One-shot runners
     *  must set this false so CLIs that append piped input can observe EOF. */
    keepStdin?: boolean;
  },
  onData: (out: CompanionOut) => void,
): Promise<void> {
  const channel = createChannel<CompanionOut>();
  channel.onmessage = onData;
  return invoke("companion_spawn", { ...opts, onData: channel });
}

/** Send one JSON message. The newline is added on the Rust side so no caller
 *  can forget it — an unterminated line reads as the companion never replying. */
export const companionWrite = (line: string) =>
  invoke<void>("companion_write", { line });

export const companionKill = () => invoke<void>("companion_kill");

/** An agent's answer to a companion request (`canopy_companion_reply`), or —
 *  with `expired` — the news that it went unanswered. Attributed to the agent
 *  the request was sent to; never the owner speaking. */
export interface CompanionReplyEvent {
  requestId: string;
  ptyId: number;
  terminalName: string | null;
  cwd: string;
  /** What the dispatching turn set: null for the owner's own chat, otherwise
   *  an opaque label such as `slack:<item id>`. */
  origin: string | null;
  expired: boolean;
  text: string | null;
}

export const onCompanionReply = (
  cb: (e: CompanionReplyEvent) => void,
): Promise<UnlistenFn> =>
  listen<CompanionReplyEvent>("companion:reply", (event) => cb(event.payload));

/** Where the turn about to be sent came from, so a request it mints knows
 *  whose conversation the answer belongs to. */
export const companionDispatchOrigin = (origin: string | null) =>
  invoke<void>("companion_dispatch_origin", { origin });

/** The requests still waiting on an agent for one origin. */
export const companionOpenRequests = (origin: string) =>
  invoke<string[]>("companion_open_requests", { origin });

/** Freeze one chat attachment under `~/.canopy/companion/attachments`. */
export const companionSaveAttachment = (name: string, base64: string) =>
  invoke<string>("companion_save_attachment", { name, base64 });

export const companionStatus = () =>
  invoke<CompanionStatus>("companion_status").catch(
    (): CompanionStatus => ({ running: false, generation: 0 }),
  );


export interface GitCloneProgress {id:string;state:string;stage:string;percent:number|null;path:string;name:string;parent:string;url:string;elapsedSeconds:number;error:string|null}
export const onGitCloneProgress=(cb:(progress:GitCloneProgress)=>void)=>listen<GitCloneProgress>('git:clone-progress',event=>cb(event.payload));
export const gitCloneCancel=(id:string)=>invoke('git_clone_cancel',{id});

/** Make a selected conversation available to another own CLI account. */
export const profileCarryTrust = (agent: string, cwd: string, sourceProfile: string, targetProfile: string) =>
  invoke<void>("profile_carry_trust", { agent, cwd, sourceProfile, targetProfile });
/** Installs Canopy's hooks on every account, so each one can report a limit. */
export const profilesEnsureIntegration = () => invoke<void>("profiles_ensure_integration");
export const profilePrepareSession = (agent: string, sessionId: string, sourceProfile: string, targetProfile: string) => invoke<void>("profile_prepare_session", { agent, sessionId, sourceProfile, targetProfile });

export const clipboardImagePng = () => invoke<string | null>("clipboard_image_png");
/** Plain text onto the clipboard of the computer showing the IDE. Native, so it
 *  needs no user gesture (an OSC 52 copy has none). Rejects off macOS; callers
 *  fall back to the webview clipboard — see terminalClipboard.ts. */
export const clipboardWriteText = (text: string) => invoke<void>("clipboard_write_text", { text });
/** Plain text from that clipboard, for an explicit menu Paste. */
export const clipboardReadText = () => invoke<string | null>("clipboard_read_text");

/** Account transfer must wait for transcript writers to exit before copying. */
/** Stop what runs in a local terminal and keep its shell. Resolves only once the
 *  shell owns the terminal again, which proves the agent has exited. */
export const ptyStopForeground = (id: number) => ptyCall<void>(id, "pty_stop_foreground");
export const ptyForegroundRunning = (id: number) => ptyCall<boolean>(id, "pty_foreground_running");

export async function ptyStopAndWait(id: number): Promise<void> {
  await ptyCall<void>(id, "pty_kill").catch((error: unknown) => {
    // Already over is what this function is waiting for.
    if (!/no pty session|Session not running/.test(String(error))) throw error;
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    // A workspace under load can refuse a low-priority poll. The agent was
    // already told to stop, so a refused look is a reason to look again.
    const route = routeOf(id);
    const running = route
      ? await route.host.invoke<{ id: number }[]>("pty_stats").catch(() => [{ id: route.id }])
      : await ptyStats().catch(() => [{ id }]);
    if (!running.some(session => session.id === (route ? route.id : id))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Agent has not stopped yet. Its conversation was not transferred.");
}


// ---------- Slack (the hub on canopyide.dev; docs/slack-hub-protocol.md) ----------

export interface SlackHubStatus {
  configured: boolean;
  installs: { team: string; teamName: string }[];
  linked: { team: string; teamName: string; slackUser: string }[];
  /** The owner's workspace that answers Slack while no desktop is polling. */
  workspaceCompanion?: SlackWorkspaceCompanion | null;
}
export interface SlackWorkspaceCompanion {
  workspaceId: string;
  name: string;
}
export type SlackHubItem =
  | {
      id: string;
      kind: "message";
      senderLabel: string;
      senderRole: "me" | "teammate";
      channelType: "im" | "channel";
      text: string;
      created: number;
    }
  | { id: string; kind: "answer"; proposalId: string; accepted: boolean; by: string };
/** One action against the account's Slack hub, with the signed-in device's credential. */
export const slackHub = <T>(action: string, body: Record<string, unknown> = {}) =>
  invoke<T>("canopy_account_request", { route: "/api/slack", body: { action, ...body } });

// ----------------------------------------------------------- proof receipts

/** One verification command's outcome (src-tauri/src/receipt.rs; in a Linux
 *  workspace, packages/remote-host/receipt-check.mjs). A non-zero exit is a
 *  result, not a rejection; `timedOut` runs were killed, never "failed". */
export interface ReceiptCheckRun {
  code: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
  spawnError: string | null;
}

/** Run one command outside every agent's terminal. Output keeps the tail
 *  (the summary line) unless `head` asks for the start (a diff). */
export const receiptRunCheck = (
  cwd: string,
  argv: string[],
  opts: { timeoutMs?: number; keepBytes?: number; head?: boolean; env?: [string, string][] } = {},
) => invoke<ReceiptCheckRun>("receipt_run_check", { cwd, argv, ...opts });

/** A throwaway copy of a checkout for a receipt's checks (receipt.rs
 *  `receipt_isolate`; in a Linux workspace, receipt-check.mjs). */
export interface ReceiptIsolatedTree {
  dir: string;
  tree: string;
  linked: string[];
  env: [string, string][];
}

/** Export `rev` (a turn snapshot), or the working tree as it is now, into a
 *  copy the next agent turn cannot touch. */
export const receiptIsolate = (cwd: string, rev?: string | null) =>
  invoke<ReceiptIsolatedTree>("receipt_isolate", { cwd, rev: rev ?? null });

/** Delete a copy `receiptIsolate` made. */
export const receiptRelease = (dir: string) => invoke<void>("receipt_release", { dir });

// ---- rules compiled into gates (src-tauri/src/gates_commands.rs; in a Linux
// workspace, packages/remote-host/gates.mjs, because the hook that reads the
// policy runs there) ----

/** One approved gate as the hook reads it. `gate` is src/gates/dsl.ts `Gate`. */
export interface GatePolicyWire {
  trifecta: "warn" | "block";
  gates: { id: string; rule: string; scope: "project" | "team"; gate: unknown; exceptMembers?: string[] }[];
  guidance: string[];
}

/** Mirror "Skip permission prompts" for the hook (see gates::skip_outside_delete_confirm). */
export const gatesSetGlobal = (skipPermissions: boolean) =>
  invoke<void>("gates_set_global", { skipPermissions });
export const gatesPolicyWrite = (cwd: string, policy: GatePolicyWire) =>
  invoke<string>("gates_policy_write", { cwd, policy });

export const gatesPolicyRead = (cwd: string) =>
  invoke<(GatePolicyWire & { root: string; updatedAt: number }) | null>("gates_policy_read", { cwd });

/** Mint the approve-once token the hook stamped on a blocked action. */
export const gatesAllowOnce = (key: string) => invoke<void>("gates_allow_once", { key });
