// What the desktop and the agent browser need on the machine before they can
// open (packages/remote-host/host-setup.mjs). The host installs what it can by
// itself; the panel waits while it does, and otherwise shows why it can't and
// the command a person can run.
import type { RemoteExecutionClient } from "./client";

export type HostSetupFeature = "desktop" | "browser";
export interface HostSetupStatus {
  readonly state: "ready" | "installing" | "manual" | "failed" | "unsupported";
  readonly message?: string;
  readonly command?: string;
}

export const HOST_SETUP_POLL_MS = 2_000;

/** One answer from the host. A host older than host setup has no route for it: its machine is as ready as it will get. */
export async function hostSetupStatus(client: RemoteExecutionClient, workspaceId: string, feature: HostSetupFeature, retry = false): Promise<HostSetupStatus> {
  try {
    const status = await client.workspace<Partial<HostSetupStatus>>(workspaceId, "/host-setup", { feature, retry });
    return { ...status, state: status?.state ?? "ready" };
  } catch (error) {
    if (/Unknown operation|\(404\)/.test(String(error))) return { state: "ready" };
    throw error;
  }
}

/**
 * Asks until the host is done installing. `onProgress` gets each message
 * while it installs; the result is `ready` or why the feature can't open.
 * `cancelled` stops the wait (the panel closed), answering null.
 */
export async function prepareHost(
  client: RemoteExecutionClient,
  workspaceId: string,
  feature: HostSetupFeature,
  { retry = false, onProgress, cancelled }: { retry?: boolean; onProgress?: (message: string) => void; cancelled?: () => boolean } = {},
): Promise<HostSetupStatus | null> {
  let status = await hostSetupStatus(client, workspaceId, feature, retry);
  while (status.state === "installing") {
    if (cancelled?.()) return null;
    if (status.message) onProgress?.(status.message);
    await new Promise((resolve) => setTimeout(resolve, HOST_SETUP_POLL_MS));
    if (cancelled?.()) return null;
    status = await hostSetupStatus(client, workspaceId, feature);
  }
  return cancelled?.() ? null : status;
}
