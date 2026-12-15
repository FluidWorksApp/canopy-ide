// The machines this window is connected to besides its own (docs/multi-host-design.md, P3).
//
// A machine is connected ONLY because the person chose to run something there
// (starting an agent on it); connecting wakes and bills a workspace, so nothing
// calls this on its own. The connection is the same one the project mirror uses
// (remoteExecution/temporaryWorkspace.ts): it is never installed as the window's
// host and never rewrites the saved active workspace.
import type { Host } from "../host/contract";
import { openTemporaryWorkspace, type TemporaryDeps, type TemporaryWorkspace } from "../remoteExecution/temporaryWorkspace";
import type { MirrorTarget } from "../remoteExecution/mirror";
import { EnvironmentRegistry } from "./registry";
import { forgetEnvironment } from "./ptyRoute";
import { stopListeningToMachine } from "../ipc";
import { targetKey } from "../placement/types";
import { nativeHost } from "../host/native";
import { THIS_MAC_ENV } from "./allWorkspaceTabs";
import { connectionKey, connectionStateOf, subscribeConnectionStates } from "../remoteExecution/connectionState";

/** Every machine connected for work besides the window's own. */
export const liveEnvironments = new EnvironmentRegistry();

const open = new Map<string, Promise<TemporaryWorkspace>>();
const connKeys = new Map<string, string>();
const unsubs = new Map<string, () => void>();

export interface ConnectedMachine {
  /** "remote:<workspaceId>" */
  env: string;
  name: string;
  host: Host;
  readOnly: boolean;
  invoke: TemporaryWorkspace["invoke"];
  /** Its workspace folder, when the host reports one. */
  root?: string;
  /** Its current credential, for work this Mac sends there directly (the
   *  project setup's upload). Read when sending: it is renewed in place. */
  target?: () => MirrorTarget;
}

/** Connect to a workspace for work on it, reusing a connection already open.
 *  Rejects when it cannot be reached; the caller falls back to the old flow. */
export async function connectMachine(
  workspaceId: string,
  deps?: TemporaryDeps,
  registry: EnvironmentRegistry = liveEnvironments,
): Promise<ConnectedMachine> {
  const env = targetKey({ kind: "remote", workspaceId });
  let pending = open.get(env);
  if (!pending) {
    pending = openTemporaryWorkspace(workspaceId, deps);
    open.set(env, pending);
    pending.catch(() => open.delete(env));
  }
  const ws = await pending;
  if (!ws.host) throw new Error("This connection cannot run terminals.");
  const target = ws.connection?.();
  if (target) {
    const key = connectionKey(target.endpoint, target.workspaceId);
    connKeys.set(env, key);
    unsubs.get(env)?.();
    unsubs.set(
      env,
      subscribeConnectionStates(() => {
        const phase = connectionStateOf(key).phase;
        if (phase === "connected") registry.setStatus(env, "connected");
        else if (phase === "reconnecting") registry.setStatus(env, "reconnecting");
        else if (phase === "authentication-error") registry.setStatus(env, "auth-error");
      }),
    );
  }
  if (!registry.get(env)) {
    // Your own machine follows this app's version (remoteExecution/ownHostUpdate.ts).
    void (ws.host as { followApp?: () => Promise<void> }).followApp?.();
    registry.register(
      { id: env, name: ws.workspaceName, host: ws.host, status: "connected", readOnly: ws.readOnly },
      { secondary: true },
    );
  } else {
    registry.setStatus(env, "connected");
  }
  return { env, name: ws.workspaceName, host: ws.host, readOnly: ws.readOnly, invoke: ws.invoke, ...(ws.root ? { root: ws.root } : {}), ...(ws.connection ? { target: ws.connection } : {}) };
}

/** Let go of a machine: close the connection and forget its terminals. */
export async function disconnectMachine(workspaceId: string, registry: EnvironmentRegistry = liveEnvironments): Promise<void> {
  const env = targetKey({ kind: "remote", workspaceId });
  const pending = open.get(env);
  open.delete(env);
  connKeys.delete(env);
  unsubs.get(env)?.();
  unsubs.delete(env);
  registry.unregister(env);
  stopListeningToMachine(env);
  forgetEnvironment(env);
  (await pending?.catch(() => undefined))?.dispose();
}

/** The machines connected right now (never connects one). */
export async function connectedMachines(): Promise<ConnectedMachine[]> {
  const out: ConnectedMachine[] = [];
  for (const [env, pending] of open) {
    const ws = await pending.catch(() => undefined);
    if (!ws?.host) continue;
    out.push({ env, name: ws.workspaceName, host: ws.host, readOnly: ws.readOnly, invoke: ws.invoke, ...(ws.root ? { root: ws.root } : {}) });
  }
  return out;
}

/** While a workspace is the window's own machine, this Mac is one of the others:
 *  registered like any connected machine so what resolves a terminal's machine
 *  to a host (git status, files, the agent card) finds the desktop too. */
export function joinThisMac(registry: EnvironmentRegistry = liveEnvironments): void {
  if (registry.get(THIS_MAC_ENV)) return;
  registry.register({ id: THIS_MAC_ENV, name: "This Mac", host: nativeHost, status: "connected", readOnly: false }, { secondary: true });
}

export function leaveThisMac(registry: EnvironmentRegistry = liveEnvironments): void {
  if (!registry.get(THIS_MAC_ENV)) return;
  registry.unregister(THIS_MAC_ENV);
  // Its terminals' routes stay: the tabs showing them unmount after this, and
  // letting go of one must still reach the desktop it is attached on. Aliases
  // are stable for the page, so joining again reuses them.
  stopListeningToMachine(THIS_MAC_ENV);
}

/** Silently reconnect disconnected BYOM machines on window focus / network
 *  wake. Because BYOM machines are the user's own hardware (never metered cloud
 *  VMs), re-establishing the connection on wake has zero billing side effects. */
export function installByomWakeReconnect(
  registry: EnvironmentRegistry = liveEnvironments,
): () => void {
  if (typeof window === "undefined") return () => {};
  let running = false;
  const wake = () => {
    if (running || document.hidden) return;
    const ids = [...open.keys()]
      .filter((env) => env.startsWith("remote:"))
      .map((env) => env.slice("remote:".length));
    if (!ids.length) return;
    running = true;
    void Promise.allSettled(
      ids.map(async (id) => {
        const env = targetKey({ kind: "remote", workspaceId: id });
        const entry = registry.get(env);
        const key = connKeys.get(env);
        const phase = key ? connectionStateOf(key).phase : undefined;
        if (entry && entry.status === "connected" && phase !== "reconnecting" && phase !== "authentication-error") return;
        const stale = open.get(env);
        open.delete(env);
        unsubs.get(env)?.();
        unsubs.delete(env);
        registry.unregister(env);
        (await stale?.catch(() => undefined))?.dispose();
        await connectMachine(id, undefined, registry);
      }),
    ).finally(() => {
      running = false;
    });
  };
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  return () => {
    window.removeEventListener("focus", wake);
    window.removeEventListener("online", wake);
  };
}
