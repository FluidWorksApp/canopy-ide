// Android devices on the machines this window is connected to, attached to
// this computer's adb so they show up and stream like a phone on a cable.
//
// For each connected machine (the window's own remote workspace and every
// machine connected beside it; never one this module connects itself, since
// connecting wakes and bills a workspace):
//
//   1. Ask the machine which adbd ports listen on its loopback
//      (packages/remote-host/android-host-devices.mjs): `android_host_devices`
//      on a current host, its discovery script through the generic command
//      runner on an older one.
//   2. Carry each port here through the machine's preview tunnel
//      (NativeWorkspaceHost.forwardDevicePort → workspace_forward.rs), onto a
//      local port outside the range this computer's adb scans for emulators.
//   3. `adb connect 127.0.0.1:<local>` (android_remote_connect), naming the
//      device for its machine: "redroid12 on build-box".
//
// From there it is an ordinary device of this computer's adb: the Device tab,
// the device hub's stream and the canopy_device_* agent tools need nothing
// else. When the machine goes away, or stops offering the device, it is
// disconnected; a device that went offline (the tunnel dropped and came back)
// is reconnected on the next pass under the same local port when it is free.
import type { HostAndroidDevices } from "../../packages/remote-host/android-host-devices.mjs";
import { DISCOVERY_SCRIPT, parseDiscoveryOutput } from "../../packages/remote-host/android-host-devices.mjs";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** A connected machine that can lend its devices. */
export interface LendingMachine {
  /** The workspace id. */
  id: string;
  name: string;
  invoke: Invoke;
  forwardDevicePort: (port: number, local?: number) => Promise<number>;
  /** Its workspace folder: where an older host's discovery script runs. */
  root?: string;
}

/** This computer's adb. */
export interface LocalAdb {
  /** Whether adb is installed here, found without running it. */
  available: () => Promise<boolean>;
  devices: () => Promise<{ serial: string; state: string; model: string }[]>;
  /** Resolves with adb's state for the device after connecting. */
  connect: (address: string, label: string) => Promise<string>;
  disconnect: (address: string) => Promise<void>;
}

export interface RemoteAndroidDeps {
  machines: () => Promise<LendingMachine[]>;
  adb: LocalAdb;
  now?: () => number;
}

interface Attached {
  machine: string;
  port: number;
  address: string;
  label: string;
}

/** How often a machine is asked again: soon while it lends something, rarely
 *  while it has nothing to lend. A newly connected machine is asked at once. */
export const ASK_WITH_DEVICES_MS = 30_000;
export const ASK_WITHOUT_DEVICES_MS = 120_000;
/** A device that would not attach is retried after this, doubling to the cap. */
const RETRY_MS = 30_000;
const RETRY_CAP_MS = 5 * 60_000;

/** "redroid12_arm64_only" → "redroid12": the ABI suffix says nothing useful. */
export function shortModel(model: string): string {
  const bare = model.replace(/_(?:arm64|x86_64|x86|arm|armeabi)(?:_v8a|_v7a)?(?:_only)?$/i, "");
  return bare.replace(/_/g, " ").trim();
}

export function deviceLabel(model: string, machine: string): string {
  return `${shortModel(model) || "Android device"} on ${machine}`;
}

const keyOf = (machine: string, port: number) => `${machine}|${port}`;

/** The machine's devices, or null when it cannot say right now. */
export async function discoverOn(
  machine: LendingMachine,
  modes: Map<string, "native" | "script" | "none">,
): Promise<HostAndroidDevices | null> {
  let mode = modes.get(machine.id);
  if (!mode) {
    // Ask what the host serves first: calling a command an older host lacks
    // would put "update this machine" in front of the person for a background
    // check they never asked for.
    const capabilities = await machine.invoke<{ commands?: string[] }>("host_capabilities").catch(() => null);
    if (!capabilities) return null;
    mode = capabilities.commands?.includes("android_host_devices") ? "native" : machine.root ? "script" : "none";
    modes.set(machine.id, mode);
  }
  if (mode === "none") return { adbServer: false, devices: [] };
  if (mode === "native") return machine.invoke<HostAndroidDevices>("android_host_devices").catch(() => null);
  const ran = await machine
    .invoke<{ code?: number | null; stdout?: string }>("receipt_run_check", {
      cwd: machine.root,
      argv: ["sh", "-c", DISCOVERY_SCRIPT],
      timeoutMs: 15_000,
      keepBytes: 256 * 1024,
      head: true,
    })
    .catch(() => null);
  return ran && ran.code === 0 ? parseDiscoveryOutput(ran.stdout ?? "") : null;
}

/** Remote calls are bounded here: a host that queues discovery behind a long
 *  check (an older host's command runner runs one at a time) must not hold up
 *  the other machines, or letting go of a machine that left. */
export const ASK_TIMEOUT_MS = 20_000;
const within = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });

/** The local port a device asks for first: the same for the same machine and
 *  port on every run, so its adb serial (`127.0.0.1:<port>`) survives a
 *  restart and a saved Device tab still finds it. Below the system's
 *  ephemeral range and well above adb's emulator scan (5554-5585). */
export function preferredLocalPort(machine: string, port: number): number {
  let hash = 0x811c9dc5;
  for (const char of `${machine}:${port}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return 40_000 + (hash % 9_000);
}

export class RemoteAndroidDevices {
  private readonly attached = new Map<string, Attached>();
  /** The local port each device last had, when it could not keep its preferred one. */
  private readonly lastLocal = new Map<string, number>();
  private readonly retry = new Map<string, { at: number; wait: number }>();
  private readonly modes = new Map<string, "native" | "script" | "none">();
  private readonly askedAt = new Map<string, { at: number; found: boolean }>();
  /** A machine still answering an earlier ask is not asked again meanwhile. */
  private readonly asking = new Set<string>();
  private running: Promise<void> | null = null;
  private again = false;
  private readonly now: () => number;
  private readonly deps: RemoteAndroidDeps;

  constructor(deps: RemoteAndroidDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** The devices attached right now: serial → label. */
  labels(): Map<string, string> {
    return new Map([...this.attached.values()].map((a) => [a.address, a.label]));
  }

  /** One pass. Concurrent calls fold into the pass under way plus one more. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Let go of everything (the window is closing). */
  async stop(): Promise<void> {
    await this.running?.catch(() => undefined);
    for (const [key, entry] of [...this.attached]) await this.release(key, entry);
  }

  private async release(key: string, entry: Attached) {
    this.attached.delete(key);
    await this.deps.adb.disconnect(entry.address).catch(() => undefined);
  }

  /** What the machine offers now, or null when it is not due or cannot say. */
  private async ask(machine: LendingMachine, now: number): Promise<HostAndroidDevices | null> {
    const asked = this.askedAt.get(machine.id);
    const lending = [...this.attached.values()].some((a) => a.machine === machine.id);
    const every = asked?.found || lending ? ASK_WITH_DEVICES_MS : ASK_WITHOUT_DEVICES_MS;
    if ((asked && now - asked.at < every) || this.asking.has(machine.id)) return null;
    this.asking.add(machine.id);
    const asking = discoverOn(machine, this.modes).finally(() => this.asking.delete(machine.id));
    const offered = await within(asking, ASK_TIMEOUT_MS);
    if (offered) this.askedAt.set(machine.id, { at: now, found: offered.devices.length > 0 });
    return offered;
  }

  private async pass() {
    const machines = await this.deps.machines().catch(() => null);
    if (!machines) return;
    const present = new Set(machines.map((m) => m.id));
    for (const [key, entry] of [...this.attached]) if (!present.has(entry.machine)) await this.release(key, entry);
    for (const id of [...this.modes.keys()]) if (!present.has(id)) this.modes.delete(id);
    for (const id of [...this.askedAt.keys()]) if (!present.has(id)) this.askedAt.delete(id);
    if (!machines.length) return;
    // Without adb here there is nothing to attach to: ask no machine.
    if (!(await this.deps.adb.available().catch(() => false))) return;

    const now = this.now();
    const answers = await Promise.all(machines.map(async (machine) => ({ machine, offered: await this.ask(machine, now) })));
    const offeredAny = answers.some((a) => a.offered?.devices.length);
    // This computer's adb is read only when there is something to attach or mend.
    if (!offeredAny && !this.attached.size) return;
    let local: Awaited<ReturnType<LocalAdb["devices"]>>;
    try {
      local = await this.deps.adb.devices();
    } catch {
      return;
    }
    const localState = new Map(local.map((d) => [d.serial, d]));

    for (const { machine, offered } of answers) {
      if (offered) {
        const wanted = new Set(offered.devices.map((d) => keyOf(machine.id, d.port)));
        for (const [key, entry] of [...this.attached])
          if (entry.machine === machine.id && !wanted.has(key)) await this.release(key, entry);
      }
      // Between asks, still mend what is attached (a device gone offline).
      const ports = offered
        ? offered.devices.map((d) => ({ port: d.port, model: d.model }))
        : [...this.attached.values()].filter((a) => a.machine === machine.id).map((a) => ({ port: a.port, model: "" }));
      for (const { port, model } of ports) await this.attach(machine, port, model, localState, now);
    }
  }

  private async attach(
    machine: LendingMachine,
    port: number,
    remoteModel: string,
    local: Map<string, { serial: string; state: string; model: string }>,
    now: number,
  ) {
    const key = keyOf(machine.id, port);
    const existing = this.attached.get(key);
    const known = existing ? local.get(existing.address) : undefined;
    const model = remoteModel || known?.model || "";
    const label = deviceLabel(model, machine.name);
    if (existing && known?.state === "device" && existing.label === label) return;
    const waiting = this.retry.get(key);
    if (waiting && now < waiting.at) return;
    try {
      const wanted = this.lastLocal.get(key) ?? preferredLocalPort(machine.id, port);
      const localPort = await within(machine.forwardDevicePort(port, wanted), ASK_TIMEOUT_MS);
      if (localPort === null) throw new Error("the tunnel did not open");
      const address = `127.0.0.1:${localPort}`;
      this.lastLocal.set(key, localPort);
      const current = local.get(address);
      // adb keeps an offline TCP entry and answers "already connected" to it.
      if (current && current.state !== "device") await this.deps.adb.disconnect(address).catch(() => undefined);
      const state = await this.deps.adb.connect(address, label);
      this.attached.set(key, { machine: machine.id, port, address, label });
      if (state === "device") this.retry.delete(key);
      else this.backoff(key, now);
    } catch {
      this.backoff(key, now);
    }
  }

  private backoff(key: string, now: number) {
    const wait = Math.min(RETRY_CAP_MS, (this.retry.get(key)?.wait ?? RETRY_MS / 2) * 2);
    this.retry.set(key, { at: now + wait, wait });
  }
}
