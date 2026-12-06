import { describe, expect, it, vi } from "vitest";
import { DISCOVERY_SCRIPT } from "../../packages/remote-host/android-host-devices.mjs";
import {
  ASK_TIMEOUT_MS,
  ASK_WITH_DEVICES_MS,
  deviceLabel,
  preferredLocalPort,
  RemoteAndroidDevices,
  shortModel,
  type LendingMachine,
  type LocalAdb,
} from "./remoteAndroid";

// The machine as it really is: redroid's adbd on its loopback 5555, known to
// its own adb server as 127.0.0.1:5555.
const REDROID = { port: 5555, serial: "127.0.0.1:5555", state: "device", model: "redroid12_arm64_only" };
const NAME = "ip-172-31-10-189";
const LISTEN = [
  "   4: 0100007F:13AD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 34933 1 0000000000000000 100 0 0 10 0",
  "   5: 0100007F:15B3 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2235151 1 0000000000000000 100 0 0 10 0",
].join("\n");
const ADB =
  "List of devices attached\n127.0.0.1:5555         device product:redroid_arm64_only model:redroid12_arm64_only device:redroid_arm64_only transport_id:3\n\n";

function machine(options: { native?: boolean; devices?: (typeof REDROID)[]; root?: string; local?: number } = {}) {
  const { native = true, devices = [REDROID], root = "/home/ubuntu/work" } = options;
  const state = { devices, local: options.local ?? 52011 };
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === "host_capabilities")
      return { protocol: native ? 10 : 9, commands: native ? ["git_status", "android_host_devices"] : ["git_status"] };
    if (command === "android_host_devices") return { adbServer: true, devices: state.devices };
    if (command === "receipt_run_check") {
      expect(args).toMatchObject({ cwd: root, argv: ["sh", "-c", DISCOVERY_SCRIPT] });
      return { code: 0, stdout: `--- tcp\n${LISTEN}\n--- adb\n${ADB}` };
    }
    throw new Error(`unexpected ${command}`);
  });
  // This computer gives whatever port it can: the preferred one may be taken.
  const forwardDevicePort = vi.fn(async (_port: number, _wanted?: number) => state.local);
  const lent: LendingMachine = { id: "work-d7b83d6c", name: NAME, invoke: invoke as LendingMachine["invoke"], forwardDevicePort, root };
  return { lent, invoke, forwardDevicePort, state };
}

function adb(initial: { serial: string; state: string; model: string }[] = []) {
  const listed = [...initial];
  const local = {
    listed,
    available: vi.fn(async () => true),
    devices: vi.fn(async () => [...listed]),
    connect: vi.fn(async (address: string) => {
      const found = listed.find((d) => d.serial === address);
      if (found) found.state = "device";
      else listed.push({ serial: address, state: "device", model: "redroid12_arm64_only" });
      return "device";
    }),
    disconnect: vi.fn(async (address: string) => {
      const at = listed.findIndex((d) => d.serial === address);
      if (at >= 0) listed.splice(at, 1);
    }),
  };
  return local satisfies LocalAdb;
}

describe("naming", () => {
  it("names a lent device for its model and its machine", () => {
    expect(shortModel("redroid12_arm64_only")).toBe("redroid12");
    expect(shortModel("sdk_gphone64_x86_64")).toBe("sdk gphone64");
    expect(shortModel("Pixel_10")).toBe("Pixel 10");
    expect(deviceLabel("redroid12_arm64_only", NAME)).toBe("redroid12 on ip-172-31-10-189");
    expect(deviceLabel("", NAME)).toBe("Android device on ip-172-31-10-189");
  });
});

describe("RemoteAndroidDevices", () => {
  it("forwards a connected machine's device and attaches it to this computer's adb under its label", async () => {
    const m = machine();
    const local = adb();
    const devices = new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local });
    await devices.sync();
    expect(m.invoke).toHaveBeenCalledWith("android_host_devices");
    expect(m.forwardDevicePort).toHaveBeenCalledWith(5555, preferredLocalPort("work-d7b83d6c", 5555));
    expect(local.connect).toHaveBeenCalledWith("127.0.0.1:52011", "redroid12 on ip-172-31-10-189");
    expect(devices.labels()).toEqual(new Map([["127.0.0.1:52011", "redroid12 on ip-172-31-10-189"]]));
  });

  it("asks an older host through its command runner, never with a command it lacks", async () => {
    const m = machine({ native: false });
    const local = adb();
    await new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local }).sync();
    expect(m.invoke.mock.calls.map(([command]) => command)).toEqual(["host_capabilities", "receipt_run_check"]);
    expect(local.connect).toHaveBeenCalledWith("127.0.0.1:52011", "redroid12 on ip-172-31-10-189");
  });

  it("leaves a healthy device alone and does not ask the machine again before it is due", async () => {
    let now = 1_000;
    const m = machine();
    const local = adb();
    const devices = new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local, now: () => now });
    await devices.sync();
    now += 5_000;
    await devices.sync();
    expect(local.connect).toHaveBeenCalledTimes(1);
    expect(m.forwardDevicePort).toHaveBeenCalledTimes(1);
    expect(m.invoke.mock.calls.filter(([c]) => c === "android_host_devices")).toHaveLength(1);
    now += ASK_WITH_DEVICES_MS;
    await devices.sync();
    expect(m.invoke.mock.calls.filter(([c]) => c === "android_host_devices")).toHaveLength(2);
    expect(local.connect).toHaveBeenCalledTimes(1);
  });

  it("reattaches a device that went offline under the same local port", async () => {
    let now = 1_000;
    const m = machine();
    const local = adb();
    const devices = new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local, now: () => now });
    await devices.sync();
    local.listed[0].state = "offline";
    now += 5_000;
    await devices.sync();
    expect(m.forwardDevicePort).toHaveBeenLastCalledWith(5555, 52011);
    expect(local.disconnect).toHaveBeenCalledWith("127.0.0.1:52011");
    expect(local.connect).toHaveBeenCalledTimes(2);
    expect(local.listed).toEqual([{ serial: "127.0.0.1:52011", state: "device", model: "redroid12_arm64_only" }]);
  });

  it("lets go when the machine disconnects, and when it stops offering the device", async () => {
    let now = 1_000;
    const m = machine();
    const local = adb();
    let machines = [m.lent];
    const devices = new RemoteAndroidDevices({ machines: async () => machines, adb: local, now: () => now });
    await devices.sync();
    machines = [];
    await devices.sync();
    expect(local.disconnect).toHaveBeenCalledWith("127.0.0.1:52011");
    expect(devices.labels().size).toBe(0);

    machines = [m.lent];
    now += ASK_WITH_DEVICES_MS;
    await devices.sync();
    expect(devices.labels().size).toBe(1);
    m.state.devices = [];
    now += ASK_WITH_DEVICES_MS;
    await devices.sync();
    expect(local.disconnect).toHaveBeenCalledTimes(2);
    expect(devices.labels().size).toBe(0);
  });

  it("asks no machine when this computer has no adb", async () => {
    const m = machine();
    const local = adb();
    local.available.mockResolvedValue(false);
    await new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local }).sync();
    expect(m.invoke).not.toHaveBeenCalled();
    expect(m.forwardDevicePort).not.toHaveBeenCalled();
    expect(local.devices).not.toHaveBeenCalled();
  });

  it("does not touch this computer's adb while no machine offers anything", async () => {
    const m = machine({ devices: [] });
    const local = adb();
    await new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local }).sync();
    expect(m.invoke).toHaveBeenCalledWith("android_host_devices");
    expect(local.devices).not.toHaveBeenCalled();
    expect(local.connect).not.toHaveBeenCalled();
  });

  it("does not let a machine that never answers hold up another", async () => {
    vi.useFakeTimers();
    try {
      const stuck = machine();
      stuck.lent.id = "work-stuck";
      stuck.invoke.mockImplementation(() => new Promise(() => {}));
      const m = machine();
      const local = adb();
      const devices = new RemoteAndroidDevices({ machines: async () => [stuck.lent, m.lent], adb: local });
      const pass = devices.sync();
      await vi.advanceTimersByTimeAsync(ASK_TIMEOUT_MS);
      await pass;
      expect(local.connect).toHaveBeenCalledWith("127.0.0.1:52011", "redroid12 on ip-172-31-10-189");
      // Still answering the first ask: not asked again.
      const before = stuck.invoke.mock.calls.length;
      await devices.sync();
      expect(stuck.invoke.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the same local port for the same device on every run", () => {
    const first = preferredLocalPort("work-d7b83d6c", 5555);
    expect(preferredLocalPort("work-d7b83d6c", 5555)).toBe(first);
    expect(preferredLocalPort("work-d7b83d6c", 5557)).not.toBe(first);
    for (const port of [5555, 5557, 5585])
      for (const id of ["work-d7b83d6c", "ws-1", "a"]) {
        const local = preferredLocalPort(id, port);
        expect(local).toBeGreaterThanOrEqual(40_000);
        expect(local).toBeLessThan(49_000);
      }
  });

  it("backs off a device that will not attach instead of retrying it every pass", async () => {
    let now = 1_000;
    const m = machine();
    const local = adb();
    local.connect.mockRejectedValue(new Error("failed to connect to '127.0.0.1:52011'"));
    const devices = new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local, now: () => now });
    await devices.sync();
    now += 5_000;
    await devices.sync();
    expect(local.connect).toHaveBeenCalledTimes(1);
    now += 30_000;
    await devices.sync();
    expect(local.connect).toHaveBeenCalledTimes(2);
  });

  it("lets go of everything on stop", async () => {
    const m = machine();
    const local = adb();
    const devices = new RemoteAndroidDevices({ machines: async () => [m.lent], adb: local });
    await devices.sync();
    await devices.stop();
    expect(local.disconnect).toHaveBeenCalledWith("127.0.0.1:52011");
    expect(local.listed).toEqual([]);
  });
});
