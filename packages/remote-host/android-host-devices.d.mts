export interface HostAndroidDevice {
  /** The adbd port on that machine's loopback. */
  port: number;
  /** That machine's own adb serial for it, when its adb knows the device. */
  serial: string | null;
  state: string | null;
  model: string;
}
export interface HostAndroidDevices {
  adbServer: boolean;
  devices: HostAndroidDevice[];
}
export const ADB_SERVER_PORT: number;
export function isEmulatorAdbPort(port: number): boolean;
export function parseAdbDevices(text: string): { serial: string; state: string; model: string }[];
export function loopbackAdbPort(serial: string): number | null;
export function parseListeningPorts(text: string): Set<number>;
export function androidHostDevices(input?: { adb?: string | null; listening?: Set<number> | null }): HostAndroidDevices;
export const DISCOVERY_SCRIPT: string;
export function parseDiscoveryOutput(stdout: string): HostAndroidDevices;
