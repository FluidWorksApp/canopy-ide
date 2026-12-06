// remoteAndroid.ts in the running app: which machines are connected, this
// computer's adb, and when to look again.
import { invokeDesktop, isRemoteHost } from "../host";
import { activeWorkspace } from "../remoteExecution/workspace";
import { connectedMachines, liveEnvironments } from "../environments/live";
import type { AndroidDevice, AndroidSdkStatus } from "../ipc";
import { ASK_WITH_DEVICES_MS, RemoteAndroidDevices, type LendingMachine, type LocalAdb } from "./remoteAndroid";

type Forwarding = { forwardDevicePort?: (port: number, local?: number) => Promise<number> };

/** The window's own remote workspace and every machine connected beside it,
 *  as relaySources() lists them; a view-only connection cannot open the tunnel. */
export async function lendingMachines(): Promise<LendingMachine[]> {
  const out: LendingMachine[] = [];
  const active = isRemoteHost() ? activeWorkspace() : undefined;
  if (active && !active.readOnly) {
    out.push({
      id: active.connection.workspaceId,
      name: active.connection.workspaceName || active.connection.workspaceId,
      invoke: (command, args) => active.invoke(command, args ?? {}),
      forwardDevicePort: (port, local) => active.forwardDevicePort(port, local),
      root: active.root,
    });
  }
  for (const machine of await connectedMachines()) {
    const id = machine.env.replace(/^remote:/, "");
    const host = machine.host as Forwarding;
    if (machine.readOnly || out.some((m) => m.id === id) || typeof host.forwardDevicePort !== "function") continue;
    out.push({
      id,
      name: machine.name,
      invoke: machine.invoke as LendingMachine["invoke"],
      forwardDevicePort: (port, local) => host.forwardDevicePort!(port, local),
      ...(machine.root ? { root: machine.root } : {}),
    });
  }
  return out;
}

export const desktopAdb: LocalAdb = {
  // android_sdk_status only looks for the tools; it never starts adb's server.
  available: async () => {
    const status = await invokeDesktop<AndroidSdkStatus>("android_sdk_status", {});
    return !!status.sdk && !status.missing.some((item) => item.startsWith("platform-tools"));
  },
  devices: () => invokeDesktop<AndroidDevice[]>("android_devices", {}),
  connect: (address, label) => invokeDesktop<string>("android_remote_connect", { address, label }),
  disconnect: (address) => invokeDesktop<void>("android_remote_disconnect", { address }),
};

/** Keep connected machines' devices attached until the returned stop. */
export function startRemoteAndroid(): () => void {
  const devices = new RemoteAndroidDevices({ machines: lendingMachines, adb: desktopAdb });
  let soon: ReturnType<typeof setTimeout> | undefined;
  const later = (ms: number) => {
    clearTimeout(soon);
    soon = setTimeout(() => void devices.sync().catch(() => {}), ms);
  };
  // A machine connecting or leaving is acted on at once (after its own setup
  // settles); otherwise a pass each half minute mends dropped devices.
  const off = liveEnvironments.subscribe(() => later(1_500));
  const every = setInterval(() => void devices.sync().catch(() => {}), ASK_WITH_DEVICES_MS);
  later(5_000);
  return () => {
    off();
    clearTimeout(soon);
    clearInterval(every);
    void devices.stop();
  };
}
