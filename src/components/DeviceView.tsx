// A live device, streamed when the device tools are installed and shown as
// refreshing still frames when they are not, with the same annotate-and-hand-
// over flow the preview tab has for web pages.
//
// Streaming goes through expo-device-hub, run and proxied by
// src-tauri/src/devicehub.rs and decoded by src/devices/stream.ts — a port of
// T3 Code's device panel (MIT). The hub is optional: until the user installs it
// from the setup card (or after they decline), or whenever it cannot start,
// the tab falls back to adb screencap stills. Those need nothing beyond adb.
//
// Stills are pulled, never pushed: the loop asks for the next picture only once
// the last has arrived and only while the tab is on screen, so a slow device
// throttles itself and a hidden tab costs nothing. A stream exists only while
// the tab is visible, too.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  actionableFor,
  type DeviceNode,
  centerOf,
  deviceFeedbackContext,
  labelFor,
  nodeAt,
  parseUiDump,
  toDevicePoint,
  type DeviceAnnotation,
} from "../android";
import * as ipc from "../ipc";
import { activeWorkspace } from "../remoteExecution/workspace";
import {
  deviceHubAttach,
  deviceHubBoot,
  deviceHubDeclined,
  deviceHubDevices,
  deviceHubStart,
  deviceHubStatus,
  ensureDeviceHub,
  setDeviceHubDeclined,
  useDeviceHubAccess,
  type DeviceHubStatus,
  type HostDevice,
} from "../devices/deviceHub";
import { DeviceSetup } from "../devices/DeviceSetup";
import { DeviceStreamView } from "../devices/DeviceStreamView";
import type { DevicePlatform } from "../devices/stream";
import { AgentLaunchButton, type LaunchPlacement } from "./AgentLaunchButton";
import type { AgentTarget } from "./TicketsPanel";
import { Button } from "./ui";

/** How long to wait after a frame before asking for the next one. The request
 *  itself costs ~500ms, so this is a pause between frames, not a frame budget. */
const FRAME_GAP_MS = 250;

interface DeviceViewProps {
  serial: string;
  /** Absent on tabs saved before iOS Simulators could be picked. */
  platform?: DevicePlatform;
  projectDir: string;
  annotations: DeviceAnnotation[];
  visible: boolean;
  onPatch: (patch: {
    serial?: string;
    platform?: DevicePlatform;
    projectDir?: string;
    annotations?: DeviceAnnotation[];
  }) => void;
  agentTargets: AgentTarget[];
  installed: Record<string, boolean>;
  placement?: LaunchPlacement;
  onSendToAgent: (target: AgentTarget, text: string) => void;
  onStartNew: (
    agentId: string,
    text: string,
    cwd: string | null,
  ) => Promise<boolean>;
  /** This project's components. The chosen one resolves the SDK (its
   *  local.properties pins one) and is the codebase feedback names. */
  projects: { label: string; path: string }[];
  /** Pop this device out as a floating preview. */
  onFloat?: (device: { serial: string; label: string }) => void;
}

/** What to call an attached Android device: its machine's label when another
 *  machine lent it (the serial is then only a local tunnel port). */
const androidName = (devices: ipc.AndroidDevice[], serial: string) => {
  const device = devices.find((d) => d.serial === serial);
  return device?.label || device?.model || serial;
};

export default function DeviceView({
  serial,
  platform = "android",
  projectDir,
  annotations,
  visible,
  onPatch,
  agentTargets,
  installed,
  placement,
  onSendToAgent,
  onStartNew,
  projects,
  onFloat,
}: DeviceViewProps) {
  const [status, setStatus] = useState<ipc.AndroidSdkStatus | null>(null);
  const [devices, setDevices] = useState<ipc.AndroidDevice[]>([]);
  const [avds, setAvds] = useState<ipc.AndroidAvd[]>([]);
  const [frame, setFrame] = useState<string | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [booting, setBooting] = useState<string | null>(null);

  // ---- streaming (device hub) ----
  const [hub, setHub] = useState<DeviceHubStatus | null>(null);
  const [declined, setDeclined] = useState(deviceHubDeclined);
  const [hubStartError, setHubStartError] = useState<string | null>(null);
  const [simulators, setSimulators] = useState<HostDevice[]>([]);
  // Device pixels of the screen, for annotation on a stream (whose video may
  // be scaled); read off the accessibility tree's root.
  const [deviceSize, setDeviceSize] = useState<{ w: number; h: number } | null>(
    null,
  );
  // The user chose stills over a stream that is running (e.g. it cannot decode).
  const [preferStills, setPreferStills] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const frameUrl = useRef<string | null>(null);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  const dir = projectDir || undefined;

  // ---- discovery ----

  const refreshDevices = useCallback(async () => {
    try {
      const s = await ipc.androidSdkStatus(dir);
      setStatus(s);
      if (!s.sdk) return;
      setDevices(await ipc.androidDevices(dir));
      if (s.sdk.cli) setAvds(await ipc.androidAvds(dir).catch(() => []));
    } catch (e) {
      setError(String(e));
    }
  }, [dir]);

  useEffect(() => {
    if (visible) void refreshDevices();
  }, [visible, refreshDevices]);

  // The hub starts when a tab that can use it is on screen, as T3 starts its
  // host on demand. It is never installed from here: only the setup card does.
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void (async () => {
      try {
        let next = await deviceHubStatus();
        if (cancelled) return;
        setHub(next);
        // Missing: it is fetched automatically; the setup card shows only if that fails.
        if (!next.installed && !next.nodeError && !declined) {
          next = (await ensureDeviceHub()) ?? next;
          if (cancelled) return;
          setHub(next);
        }
        if (next.installed && !next.running && !next.nodeError && !declined) {
          next = await deviceHubStart();
          if (cancelled) return;
          setHub(next);
          setHubStartError(null);
        }
      } catch (e) {
        if (!cancelled) setHubStartError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, declined]);

  const hubRunning = !!hub?.running && !declined;
  const iosAvailable = !!hub?.platforms.some(
    (p) => p.platform === "ios" && p.available,
  );
  const streaming =
    hubRunning && !!serial && !(preferStills && platform === "android");
  const { access, refresh: refreshAccess } = useDeviceHubAccess(
    streaming && visible,
  );

  // iOS Simulators come from the hub; adb knows nothing about them.
  useEffect(() => {
    if (!visible || !hubRunning || !iosAvailable || serial) return;
    let cancelled = false;
    deviceHubDevices().then(
      (listing) => {
        if (!cancelled)
          setSimulators(listing.devices.filter((d) => d.platform === "ios"));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [visible, hubRunning, iosAvailable, serial]);

  // ---- frames ----

  useEffect(() => {
    if (!visible || !serial || streaming || platform !== "android") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (stopped) return;
      try {
        const bytes = await ipc.androidScreencap(serial, dir);
        if (stopped) return;
        const url = URL.createObjectURL(
          new Blob([bytes], { type: "image/png" }),
        );
        // Revoke the previous frame only after the next one exists, or the
        // <img> briefly has nothing to show and the tab flickers.
        const prev = frameUrl.current;
        frameUrl.current = url;
        setFrame(url);
        if (prev) URL.revokeObjectURL(prev);
        setError(null);
      } catch (e) {
        if (!stopped) setError(String(e));
      }
      if (!stopped) timer = setTimeout(() => void tick(), FRAME_GAP_MS);
    };
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [visible, serial, dir, streaming, platform]);

  // A remote workspace's servers are forwarded onto this computer's loopback
  // (workspace_forward.rs), so `adb reverse` is all a local device needs to open
  // them as localhost:<port>. Re-checked while the tab is open, because ports
  // appear as servers start; each is reversed once per device.
  const [reachable, setReachable] = useState<number[]>([]);
  const reversed = useRef(new Set<number>());
  useEffect(() => {
    if (!visible || !serial || platform !== "android") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const sync = async () => {
      const ports = activeWorkspace()?.forwardedLoopbackPorts() ?? [];
      const fresh = ports.filter((p) => !reversed.current.has(p));
      if (fresh.length > 0) {
        try {
          const ok = await ipc.androidReverse(serial, fresh, dir);
          for (const p of ok) reversed.current.add(p);
          failures = 0;
          if (!stopped)
            setReachable([...reversed.current].sort((a, b) => a - b));
        } catch {
          // adb refused (device offline or unauthorized): the tab already says
          // so. Ask less and less often rather than spawning adb every 5s.
          failures += 1;
        }
      }
      if (!stopped) {
        timer = setTimeout(
          () => void sync(),
          Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4)),
        );
      }
    };
    void sync();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [visible, serial, dir, platform]);
  // Undo the mappings when the device changes or the tab goes away, so nothing
  // is left reversed on a phone that is no longer being looked at.
  useEffect(() => {
    const done = reversed.current;
    return () => {
      const ports = [...done];
      done.clear();
      if (serial && ports.length > 0)
        void ipc.androidReverseRemove(serial, ports, dir).catch(() => {});
    };
  }, [serial, dir]);

  // Drop the last frame when the tab unmounts; nothing else owns this URL.
  useEffect(
    () => () => {
      if (frameUrl.current) URL.revokeObjectURL(frameUrl.current);
      frameUrl.current = null;
    },
    [],
  );

  // ---- annotate ----

  // While annotating, the accessibility tree is kept fresh in the background, so
  // the element under the pointer can be outlined as it moves and a click is
  // answered from memory instead of waiting on a fresh dump (a second or two).
  const treeRef = useRef<{ nodes: DeviceNode[]; at: number } | null>(null);
  const [hover, setHover] = useState<DeviceNode | null>(null);
  useEffect(() => {
    if (!picking || !visible || !serial || platform !== "android") {
      treeRef.current = null;
      setHover(null);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      if (stopped) return;
      try {
        const nodes = parseUiDump(await ipc.androidUiDump(serial, dir));
        if (!stopped && nodes.length)
          treeRef.current = { nodes, at: Date.now() };
      } catch {
        /* the next pull tries again; a click falls back to a fresh dump */
      }
      if (!stopped) timer = setTimeout(() => void pull(), 150);
    };
    void pull();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [picking, visible, serial, dir, platform]);

  // Marks describe an app screen. When that app leaves the front (minimised,
  // another app opened) its boxes would float over a different screen, so they
  // are hidden until it is back; the notes stay in the list.
  const [foreground, setForeground] = useState("");
  useEffect(() => {
    if (
      !visible ||
      !serial ||
      platform !== "android" ||
      annotations.length === 0
    )
      return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      try {
        const component = await ipc.androidForeground(serial, dir);
        if (!stopped && component) setForeground(component);
      } catch {
        /* keep the last answer */
      }
      if (!stopped) timer = setTimeout(() => void look(), 1000);
    };
    void look();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [visible, serial, dir, platform, annotations.length]);
  const pkg = (c: string) => c.split("/")[0];
  const shown = annotations.filter(
    (a) => !foreground || !a.component || pkg(a.component) === pkg(foreground),
  );

  /** The element a click at `point` would select, from the cached tree. */
  const targetAt = (point: { x: number; y: number }) => {
    const tree = treeRef.current;
    if (!tree) return null;
    const hit = nodeAt(tree.nodes, point.x, point.y);
    return hit ? actionableFor(tree.nodes, hit) : null;
  };
  const hoverAt = (point: { x: number; y: number } | null) => {
    const next = point ? targetAt(point) : null;
    setHover((prev) =>
      prev === next ||
      (prev &&
        next &&
        prev.bounds.x1 === next.bounds.x1 &&
        prev.bounds.y1 === next.bounds.y1 &&
        prev.bounds.x2 === next.bounds.x2 &&
        prev.bounds.y2 === next.bounds.y2)
        ? prev
        : next,
    );
  };

  /** Resolve a click at `point` (device pixels) to an annotation. */
  const annotateAt = async (point: { x: number; y: number }) => {
    setResolving(true);
    try {
      // The background tree when it is recent (it is refreshed continuously
      // while annotating); a fresh dump when it is missing or stale, because an
      // agent may have moved the app on since.
      const tree = treeRef.current;
      const nodes =
        tree && Date.now() - tree.at < 6000
          ? tree.nodes
          : parseUiDump(await ipc.androidUiDump(serial, dir));
      const hit = nodes.length ? nodeAt(nodes, point.x, point.y) : null;
      if (!hit) {
        setError("Nothing in the app's accessibility tree covers that point.");
        return;
      }
      const target = actionableFor(nodes, hit);
      const component = await ipc
        .androidForeground(serial, dir)
        .catch(() => "");
      const next: DeviceAnnotation = {
        n: annotationsRef.current.length + 1,
        serial,
        component,
        resourceId: target.resourceId,
        className: target.className,
        // The label the user aimed at, which on a Compose button is never on
        // the node that responds — see actionableFor.
        text: labelFor(nodes, target) || hit.text,
        contentDesc: target.contentDesc,
        clickable: target.clickable,
        bounds: target.bounds,
        comment: "",
      };
      onPatch({ annotations: [...annotationsRef.current, next] });
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setResolving(false);
    }
  };

  const onFrameClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (!picking || !imgRef.current || !size || resolving) return;
    const rect = imgRef.current.getBoundingClientRect();
    const point = toDevicePoint(e.clientX, e.clientY, rect, size.w, size.h);
    if (!point) return;
    await annotateAt(point);
  };

  /** The screen's size in device pixels: the accessibility tree's extent. */
  const readDeviceSize = useCallback(async () => {
    const nodes = parseUiDump(await ipc.androidUiDump(serial, dir));
    let w = 0;
    let h = 0;
    for (const n of nodes) {
      if (n.parent >= 0) continue;
      w = Math.max(w, n.bounds.x2);
      h = Math.max(h, n.bounds.y2);
    }
    const next = w > 0 && h > 0 ? { w, h } : null;
    setDeviceSize(next);
    return next;
  }, [serial, dir]);

  useEffect(() => {
    if (!streaming || platform !== "android" || !visible) return;
    if (!picking && annotations.length === 0) return;
    void readDeviceSize().catch(() => {});
  }, [
    streaming,
    platform,
    visible,
    picking,
    annotations.length,
    readDeviceSize,
  ]);

  const onStreamClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!picking || resolving) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const known = deviceSize ?? (await readDeviceSize().catch(() => null));
    if (!known) {
      setError("Could not read the device's screen size.");
      return;
    }
    const point = toDevicePoint(e.clientX, e.clientY, rect, known.w, known.h);
    if (point) await annotateAt(point);
  };

  const setComment = (n: number, comment: string) =>
    onPatch({
      annotations: annotationsRef.current.map((a) =>
        a.n === n ? { ...a, comment } : a,
      ),
    });

  const removeAnnotation = (n: number) =>
    onPatch({
      annotations: annotationsRef.current
        .filter((a) => a.n !== n)
        .map((a, i) => ({ ...a, n: i + 1 })),
    });

  const feedback = () =>
    deviceFeedbackContext(annotationsRef.current, serial, projectDir || null);

  const startEmulator = async (name: string) => {
    setBooting(name);
    setError(null);
    try {
      const started = await ipc.androidEmulatorStart(name, dir);
      onPatch({ serial: started, platform: "android" });
      await refreshDevices();
    } catch (e) {
      setError(String(e));
    } finally {
      setBooting(null);
    }
  };

  const openSimulator = async (sim: HostDevice) => {
    setBooting(sim.id);
    setError(null);
    try {
      // DeviceHubOperations: boot attaches serve-sim's helper; a running
      // simulator only needs the attach.
      const id = sim.booted
        ? (await deviceHubAttach(sim), sim.id)
        : await deviceHubBoot(sim);
      onPatch({ serial: id, platform: "ios" });
    } catch (e) {
      setError(String(e));
    } finally {
      setBooting(null);
    }
  };

  // ---- render ----

  const missing = status?.missing ?? [];

  if (!serial) {
    const running = devices.filter((d) => d.state === "device");
    const notReady = devices.filter((d) => d.state !== "device");
    return (
      <div className="preview-view">
        <div className="device-picker">
          <div className="device-picker-card">
            <h3>Pick a device to watch</h3>
            {hub && !hub.installed && !declined && (
              <DeviceSetup
                status={hub}
                onChange={setHub}
                onDecline={() => setDeclined(true)}
              />
            )}
            {hub && !hub.installed && declined && (
              <Button
                size="sm"
                onClick={() => {
                  setDeviceHubDeclined(false);
                  setDeclined(false);
                }}
              >
                Set up live streaming
              </Button>
            )}
            {hubStartError && !declined && (
              <p
                className="preview-error device-picker-error"
                title={hubStartError}
              >
                Streaming is unavailable, so this tab will show screenshots:{" "}
                {hubStartError}
              </p>
            )}
            {missing.length > 0 && (
              <div className="device-block device-block-warn">
                <h4>Install these first</h4>
                <ul>
                  {missing.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              </div>
            )}

            {projects.length > 1 && (
              <label className="device-project-pick">
                <span>Android project</span>
                <select
                  value={projectDir}
                  onChange={(e) => onPatch({ projectDir: e.target.value })}
                >
                  {projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {running.length > 0 && (
              <div className="device-block">
                <h4>Running now</h4>
                <ul className="device-list">
                  {running.map((d) => (
                    <li key={d.serial}>
                      <button
                        className="device-row"
                        onClick={() =>
                          onPatch({ serial: d.serial, platform: "android" })
                        }
                      >
                        <span className="device-row-name">
                          {d.label || d.model || d.serial}
                        </span>
                        <span className="device-row-sub">
                          {d.emulator
                            ? "emulator"
                            : d.label
                              ? "on another machine"
                              : "connected device"}{" "}
                          ·{" "}
                          {d.serial}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {avds.length > 0 && (
              <div className="device-block">
                <h4>
                  {running.length
                    ? "Or start another emulator"
                    : "Start an emulator"}
                </h4>
                <ul className="device-list">
                  {avds.map((avd) => (
                    <li key={avd.name}>
                      <button
                        className="device-row"
                        // A broken AVD stays visible but unclickable: hiding it
                        // would leave the user hunting for a device they know
                        // they created, and the reason is the useful part.
                        disabled={!avd.ready || booting !== null}
                        onClick={() => void startEmulator(avd.name)}
                      >
                        <span className="device-row-name">
                          {booting === avd.name
                            ? `Starting ${avd.name}…`
                            : avd.name}
                        </span>
                        <span className="device-row-sub">
                          {avd.problem ??
                            (booting === avd.name
                              ? "this takes about half a minute"
                              : "not running — click to boot it")}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {simulators.length > 0 && (
              <div className="device-block">
                <h4>iOS Simulators</h4>
                <ul className="device-list">
                  {simulators.map((sim) => (
                    <li key={sim.id}>
                      <button
                        className="device-row"
                        disabled={booting !== null}
                        onClick={() => void openSimulator(sim)}
                      >
                        <span className="device-row-name">
                          {booting === sim.id
                            ? `Starting ${sim.name}…`
                            : sim.name}
                        </span>
                        <span className="device-row-sub">
                          {sim.version} ·{" "}
                          {sim.booted
                            ? "running"
                            : "not running — click to boot it"}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {notReady.length > 0 && (
              <div className="device-block">
                <h4>Not usable yet</h4>
                <ul className="device-list">
                  {notReady.map((d) => (
                    <li key={d.serial} className="device-row device-row-dead">
                      <span className="device-row-name">
                        {d.label || d.model || d.serial}
                      </span>
                      <span className="device-row-sub">
                        {d.state === "unauthorized"
                          ? "accept the USB debugging prompt on the device"
                          : `adb reports it as ${d.state}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {devices.length === 0 &&
              avds.length === 0 &&
              missing.length === 0 && (
                <div className="device-block">
                  <p title="Create an emulator in Android Studio, or plug in a phone with USB debugging on.">
                    No devices.
                  </p>
                </div>
              )}

            {error && (
              <p className="preview-error device-picker-error">{error}</p>
            )}

            <Button size="sm" onClick={() => void refreshDevices()}>
              Refresh
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="preview-view">
      <div className="preview-head">
        <span
          className="preview-component-badge"
          title={
            platform === "ios" ? `Simulator ${serial}` : `adb serial ${serial}`
          }
        >
          {platform === "ios"
            ? simulators.find((d) => d.id === serial)?.name || serial
            : androidName(devices, serial)}
        </span>
        <Button size="sm" onClick={() => onPatch({ serial: "" })}>
          Change device
        </Button>
        {platform === "android" && onFloat && (
          <Button
            size="sm"
            title="Keep this phone in view in a floating window"
            onClick={() =>
              onFloat({
                serial,
                label:
                  androidName(devices, serial),
              })
            }
          >
            ⧉ Float
          </Button>
        )}
        {platform === "android" && (
          <Button
            size="sm"
            className={`preview-annotate-toggle ${picking ? "preview-annotate-on" : ""}`}
            title="Annotate: click anything on the device to attach feedback to it"
            onClick={() => setPicking((p) => !p)}
          >
            ◎ Annotate{annotations.length > 0 ? ` (${annotations.length})` : ""}
          </Button>
        )}
        {hubRunning && platform === "android" && (
          <Button
            size="sm"
            title="Switch between the live stream and refreshing screenshots"
            onClick={() => setPreferStills((p) => !p)}
          >
            {preferStills ? "Live stream" : "Screenshots"}
          </Button>
        )}
        {!streaming &&
          hub &&
          !hub.installed &&
          !declined &&
          platform === "android" && (
            <span
              className="device-row-sub"
              title="Install the device tools from the device picker"
            >
              Screenshots only. Change device to set up live streaming.
            </span>
          )}
        {reachable.length > 0 && (
          <span
            className="device-row-sub"
            title="Servers in your remote workspace, reachable from this device as localhost:<port> through adb reverse"
          >
            Workspace ports on this device: {reachable.join(", ")}
          </span>
        )}
        {resolving && <span className="device-busy">Reading the screen…</span>}
      </div>
      <div className="preview-body">
        <div className="preview-frame-wrap device-frame-wrap">
          {streaming ? (
            <DeviceStreamView
              platform={platform}
              deviceId={serial}
              deviceName={
                platform === "ios"
                  ? simulators.find((d) => d.id === serial)?.name
                  : androidName(devices, serial)
              }
              visible={visible}
              access={access}
              onUnauthorized={refreshAccess}
              inputSuspended={picking}
              renderControls={(handle) => (
                <div className="dsv-controls">
                  {(platform === "android"
                    ? ([
                        ["back", "◁ Back"],
                        ["home", "○ Home"],
                        ["recents", "▢ Recents"],
                      ] as const)
                    : ([
                        ["home", "Home"],
                        ["appSwitcher", "App switcher"],
                      ] as const)
                  ).map(([button, label]) => (
                    <Button
                      key={button}
                      size="sm"
                      disabled={!handle?.inputConnected}
                      onClick={() => handle?.pressButton(button)}
                    >
                      {label}
                    </Button>
                  ))}
                  {platform === "ios" && (
                    <Button
                      size="sm"
                      disabled={!handle?.inputConnected}
                      onClick={() => handle?.rotate()}
                    >
                      Rotate
                    </Button>
                  )}
                </div>
              )}
              overlay={
                platform === "android" &&
                (picking || annotations.length > 0) ? (
                  <div
                    className={`dsv-overlay ${picking ? "dsv-picking" : ""}`}
                    style={picking ? undefined : { pointerEvents: "none" }}
                    onClick={(e) => void onStreamClick(e)}
                    onMouseMove={(e) => {
                      if (!picking || !deviceSize) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      hoverAt(
                        toDevicePoint(
                          e.clientX,
                          e.clientY,
                          rect,
                          deviceSize.w,
                          deviceSize.h,
                        ),
                      );
                    }}
                    onMouseLeave={() => hoverAt(null)}
                  >
                    {deviceSize && picking && hover && (
                      <span
                        className="device-hover"
                        style={{
                          left: `${(hover.bounds.x1 / deviceSize.w) * 100}%`,
                          top: `${(hover.bounds.y1 / deviceSize.h) * 100}%`,
                          width: `${((hover.bounds.x2 - hover.bounds.x1) / deviceSize.w) * 100}%`,
                          height: `${((hover.bounds.y2 - hover.bounds.y1) / deviceSize.h) * 100}%`,
                        }}
                      />
                    )}
                    {deviceSize &&
                      shown.map((a) => (
                        <span
                          key={a.n}
                          className="device-mark"
                          style={{
                            left: `${(a.bounds.x1 / deviceSize.w) * 100}%`,
                            top: `${(a.bounds.y1 / deviceSize.h) * 100}%`,
                            width: `${((a.bounds.x2 - a.bounds.x1) / deviceSize.w) * 100}%`,
                            height: `${((a.bounds.y2 - a.bounds.y1) / deviceSize.h) * 100}%`,
                          }}
                        >
                          <b>{a.n}</b>
                        </span>
                      ))}
                  </div>
                ) : null
              }
            />
          ) : platform === "ios" ? (
            <p className="preview-panel-hint">
              iOS Simulators stream through the device hub, which is not
              running.
            </p>
          ) : frame ? (
            // The box is given the device's aspect ratio and told to fit the
            // pane; the image then fills it exactly. Sizing the image by
            // `max-height: 100%` instead does nothing, because its parent has
            // no definite height to resolve the percentage against — which is
            // how the frame ended up overflowing the pane.
            <div
              className="device-screen"
              style={
                size ? { aspectRatio: `${size.w} / ${size.h}` } : undefined
              }
            >
              <img
                ref={imgRef}
                src={frame}
                alt={`Screen of ${serial}`}
                className={picking ? "device-picking" : ""}
                onClick={(e) => void onFrameClick(e)}
                onMouseMove={(e) => {
                  if (!picking || !size) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  hoverAt(
                    toDevicePoint(e.clientX, e.clientY, rect, size.w, size.h),
                  );
                }}
                onMouseLeave={() => hoverAt(null)}
                onLoad={(e) =>
                  setSize({
                    w: e.currentTarget.naturalWidth,
                    h: e.currentTarget.naturalHeight,
                  })
                }
              />
              {size && picking && hover && (
                <span
                  className="device-hover"
                  style={{
                    left: `${(hover.bounds.x1 / size.w) * 100}%`,
                    top: `${(hover.bounds.y1 / size.h) * 100}%`,
                    width: `${((hover.bounds.x2 - hover.bounds.x1) / size.w) * 100}%`,
                    height: `${((hover.bounds.y2 - hover.bounds.y1) / size.h) * 100}%`,
                  }}
                />
              )}
              {size &&
                shown.map((a) => (
                  <span
                    key={a.n}
                    className="device-mark"
                    // Percentages of the frame, not scaled pixels: correct at
                    // any pane size, and no layout read during render.
                    style={{
                      left: `${(a.bounds.x1 / size.w) * 100}%`,
                      top: `${(a.bounds.y1 / size.h) * 100}%`,
                      width: `${((a.bounds.x2 - a.bounds.x1) / size.w) * 100}%`,
                      height: `${((a.bounds.y2 - a.bounds.y1) / size.h) * 100}%`,
                    }}
                  >
                    <b>{a.n}</b>
                  </span>
                ))}
            </div>
          ) : (
            <p className="preview-panel-hint">Waiting for the first frame…</p>
          )}
          {error && <p className="preview-error">{error}</p>}
        </div>
        {(annotations.length > 0 || picking) && (
          <div className="preview-panel">
            <div className="preview-panel-head">
              <span>Feedback</span>
              {annotations.length > 0 && (
                <Button size="sm" onClick={() => onPatch({ annotations: [] })}>
                  Clear all
                </Button>
              )}
            </div>
            {annotations.length === 0 && (
              <p className="preview-panel-hint">Click to tag.</p>
            )}
            <div className="preview-panel-list">
              {annotations.map((a) => (
                <div className="preview-note" key={a.n}>
                  <div className="preview-note-head">
                    <span className="preview-note-badge">{a.n}</span>
                    <span
                      className="preview-note-what"
                      title={`${a.className}\n${
                        a.resourceId || "no resource id (normal for Compose)"
                      }`}
                    >
                      {a.resourceId
                        ? a.resourceId.replace(/^.*:id\//, "#")
                        : shortClass(a.className)}
                    </span>
                    <Button
                      icon
                      className="preview-note-remove"
                      title="Remove"
                      onClick={() => removeAnnotation(a.n)}
                    >
                      ✕
                    </Button>
                  </div>
                  {a.text && (
                    <div className="preview-note-text">
                      “{a.text.slice(0, 120)}”
                    </div>
                  )}
                  {a.clickable && (
                    <Button
                      size="sm"
                      className="device-tap"
                      title="Tap this element on the device"
                      onClick={() => {
                        const c = centerOf(a.bounds);
                        void ipc
                          .androidTap(serial, c.x, c.y, dir)
                          .catch((e) => setError(String(e)));
                      }}
                    >
                      Tap it
                    </Button>
                  )}
                  <textarea
                    className="preview-note-comment"
                    placeholder="What should change here?"
                    value={a.comment}
                    onChange={(e) => setComment(a.n, e.target.value)}
                  />
                </div>
              ))}
            </div>
            {annotations.length > 0 && (
              <div className="preview-panel-foot">
                <AgentLaunchButton
                  label="Send feedback"
                  agentTargets={agentTargets}
                  installed={installed}
                  placement={placement}
                  newAgentLabel="New agent on this feedback"
                  primaryTitle={(cli) => `Start ${cli} on this feedback`}
                  onStart={(agentId) =>
                    onStartNew(agentId, feedback(), projectDir || null)
                  }
                  onSend={(target) => onSendToAgent(target, feedback())}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** `androidx.compose.ui.platform.ComposeView` reads as `ComposeView` in a chip. */
const shortClass = (cls: string) => cls.split(".").pop() || cls || "element";
