// A short-lived connection to a workspace the window is NOT connected to, so
// work can be sent to it (the project mirror, and teleport after it) without
// switching the whole window over. It is a NativeWorkspaceHost like the live one,
// with two differences that matter:
//
//   * It is never installed as the window's host (src/host stays as it is).
//   * Its token renewal must not write the saved "active workspace". The live
//     host persists a renewed credential with `execution_remote_set`; a
//     temporary one doing that would silently replace which workspace the app
//     opens next time. That one command is swallowed here.
//
// Always `dispose()` it: it holds a heartbeat and listeners until then.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { nativeHost } from "../host/native";
import type { Host } from "../host/contract";
import { NativeWorkspaceHost, type WorkspaceConnection } from "./NativeWorkspaceHost";
import { RemoteExecutionClient } from "./client";
import type { MirrorTarget } from "./mirror";
import { normalizeRemoteRoot } from "./remoteRoot";
import { ownMachineSavedId } from "../machines/inventory";

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface TemporaryWorkspace {
  workspaceId: string;
  workspaceName: string;
  invoke: Invoke;
  /** The connection itself, for callers that need more than `invoke` (events,
   *  channels, a terminal). Absent when a test host offers only `invoke`. */
  host?: Host;
  /** Whether the credential is view-only. */
  readOnly: boolean;
  /** The current credential, for the copy step's upload; read it when sending, since it is renewed in place. */
  connection?: () => MirrorTarget;
  /** Its workspace folder when the host reports one (canopy-host); else the default. */
  root?: string;
  dispose: () => void;
}

export interface TemporaryDeps {
  connect: (workspaceId: string, clientId: string) => Promise<WorkspaceConnection>;
  clientId: (workspaceId: string) => string;
  makeHost: (connection: WorkspaceConnection, desktop: Host) => Pick<NativeWorkspaceHost, "invoke" | "dispose"> & Partial<Host>;
  /** The saved connection to open instead, when the workspace is the person's
   *  own machine (a canopy-host link): the account cannot issue it a credential. */
  ownSavedId?: (workspaceId: string) => Promise<string | null>;
}

/** The desktop side of a temporary host: everything native as usual, except the
 *  write of the active-workspace record. */
export function guardedDesktop(base: Host = nativeHost): Host {
  return {
    ...base,
    invoke: ((command: string, args?: Record<string, unknown>) =>
      command === "execution_remote_set" ? Promise.resolve(undefined) : base.invoke(command, args)) as Host["invoke"],
  };
}

const stableClientId = (workspaceId: string): string => {
  const key = `canopy:probe-client:${workspaceId}`;
  try {
    const saved = localStorage.getItem(key);
    if (saved) return saved;
    const made = crypto.randomUUID();
    localStorage.setItem(key, made);
    return made;
  } catch {
    return crypto.randomUUID();
  }
};

const defaultDeps: TemporaryDeps = {
  connect: async (workspaceId, clientId) => {
    const result = await tauriInvoke<{ connection?: WorkspaceConnection }>("canopy_account_request", {
      route: "/api/operations",
      body: { action: "connect", workspaceId, clientId },
    });
    const c = result?.connection;
    if (!c || c.workspaceId !== workspaceId || typeof c.endpoint !== "string" || typeof c.token !== "string" || !c.token) {
      throw new Error("The workspace did not issue a usable credential.");
    }
    return { ...c, clientId: c.clientId ?? clientId };
  },
  clientId: stableClientId,
  makeHost: (connection, desktop) => new NativeWorkspaceHost(connection, desktop),
  ownSavedId: (workspaceId) => ownMachineSavedId(workspaceId),
};

/** A short-lived connection to any machine in the inventory (machines/inventory.ts):
 *  a cloud workspace through the account, the person's own machine through the
 *  link saved on this Mac. Every "other machine" feature opens one here, so
 *  none of them needs to know which kind it is talking to. */
export async function openTemporaryWorkspace(workspaceId: string, deps: TemporaryDeps = defaultDeps): Promise<TemporaryWorkspace> {
  const savedId = deps.ownSavedId ? await deps.ownSavedId(workspaceId).catch(() => null) : null;
  if (savedId) return openSavedMachine(savedId, { ...savedDeps, makeHost: deps.makeHost });
  const connection = await deps.connect(workspaceId, deps.clientId(workspaceId));
  return wrap(connection, deps.makeHost(connection, guardedDesktop()));
}

export interface SavedMachineDeps {
  saved: (id: string) => Promise<WorkspaceConnection | null>;
  open: (connection: WorkspaceConnection) => Promise<{ root?: unknown }>;
  makeHost: TemporaryDeps["makeHost"];
}

const savedDeps: SavedMachineDeps = {
  saved: (id) => tauriInvoke<WorkspaceConnection | null>("execution_remote_saved_connection", { id }),
  open: (c) => new RemoteExecutionClient(c.endpoint, c.token).workspace<{ root?: unknown }>(c.workspaceId, "/open", { resume: true }),
  makeHost: defaultDeps.makeHost,
};

/** A machine saved from a canopy-host link, without switching the window to it. Its
 *  credential comes from this Mac's store; /open starts its runner and reports its folder. */
export async function openSavedMachine(savedId: string, deps: SavedMachineDeps = savedDeps): Promise<TemporaryWorkspace> {
  const connection = await deps.saved(savedId);
  if (!connection) throw new Error("This machine is no longer saved on this Mac.");
  const opened = await deps.open(connection);
  return wrap(connection, deps.makeHost(connection, guardedDesktop()), normalizeRemoteRoot(opened?.root));
}

function wrap(connection: WorkspaceConnection, host: ReturnType<TemporaryDeps["makeHost"]>, root?: string): TemporaryWorkspace {
  if (root) (host as { root?: string }).root = root;
  const workspaceId = connection.workspaceId;
  let closed = false;
  return {
    workspaceId,
    connection: () => ({ endpoint: connection.endpoint, token: connection.token, workspaceId, workspaceName: connection.workspaceName, ...(connection.scope ? { scope: connection.scope } : {}) }),
    ...(root ? { root } : {}),
    workspaceName: connection.workspaceName || workspaceId,
    ...(typeof host.listen === "function" && typeof host.channel === "function" ? { host: host as unknown as Host } : {}),
    readOnly: host.readOnly === true,
    invoke: ((command: string, args?: Record<string, unknown>) => {
      if (closed) return Promise.reject(new Error("The connection to the workspace was closed."));
      return host.invoke(command, args ?? {});
    }) as Invoke,
    dispose: () => {
      if (closed) return;
      closed = true;
      host.dispose();
    },
  };
}
