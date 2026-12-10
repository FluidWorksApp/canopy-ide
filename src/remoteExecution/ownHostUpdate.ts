// Your own machines follow the app: when the app connects to a machine whose
// canopy-host is older than the app, it uploads the host it carries (packed at
// its own version, scripts/prepare-canopy-host.mjs) and the machine installs
// it (packages/remote-host/host-self-update.mjs). The other way round, a
// machine whose host is newer than this app means a newer app updated it, so
// this app updates itself (App.tsx, HOST_NEWER_EVENT).
//
// Cloud workspaces are not touched here: their hosts update through the
// control plane (WorkspaceUpdateNotice).
import { compareVersions } from '../../packages/remote-host/versions.mjs';

export interface HostPackage { version: string; size: number; sha256: string }
export interface HostUpdateStatus { version: string; ok: boolean; error?: string; at: number }
/** The parts of canopy-host's GET /v1/workspaces this needs. */
export interface HostListing { host?: string; hostVersion?: string; scope?: string; hostUpdate?: HostUpdateStatus | null }

export type OwnHostStep =
  | { kind: 'push'; from: string | null; to: string }
  | { kind: 'app-behind'; version: string }
  | { kind: 'failed'; version: string; error: string }
  | null;

/** Events App.tsx turns into notices and the app's own update. */
export const OWN_HOST_UPDATE_EVENT = 'canopy:own-host-update';
export const HOST_NEWER_EVENT = 'canopy:host-newer';
export type OwnHostUpdateDetail =
  | { phase: 'updating'; machine: string; version: string }
  | { phase: 'updated'; machine: string; version: string }
  | { phase: 'failed'; machine: string; version: string; error: string };

/** What to do for one machine. Only canopy-host machines (they name
 *  themselves) qualify; a host that reports no version predates this. */
export function ownHostStep(list: HostListing, appVersion: string, pkg: HostPackage | null): OwnHostStep {
  if (!list.host) return null;
  const current = list.hostVersion ?? null;
  if (current && compareVersions(current, appVersion) > 0) return { kind: 'app-behind', version: current };
  if (!pkg || compareVersions(pkg.version, appVersion) !== 0) return null;
  if (current && compareVersions(current, pkg.version) >= 0) return null;
  // Installing needs drive access; a viewer's app leaves the machine alone.
  if (list.scope !== 'drive' && list.scope !== 'admin') return null;
  // This version already failed there: say so once, never loop on it.
  if (list.hostUpdate && !list.hostUpdate.ok && list.hostUpdate.version === pkg.version) return { kind: 'failed', version: pkg.version, error: list.hostUpdate.error ?? 'The update did not finish' };
  return { kind: 'push', from: current, to: pkg.version };
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The shell line that hands the uploaded package to the machine's service
 *  manager (`systemd-run --user` on Linux, a one-shot LaunchAgent on macOS),
 *  outside the host's own service, which the install restarts. Runs in the
 *  workspace folder, where the package was uploaded. */
export function installCommand(file: string): string {
  if (!/^\.canopy-host-update-[\w.-]+\.tgz$/.test(file)) throw Error('Invalid host package name');
  const f = quote(file);
  const darwinWritePlist =
    `"$n" -e 'const fs=require("fs"),e=s=>String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");` +
    `const[node,script,from,home,out]=process.argv.slice(1);` +
    `fs.writeFileSync(out,\`<?xml version="1.0" encoding="UTF-8"?>` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
    `<plist version="1.0"><dict><key>Label</key><string>dev.canopyide.canopy-host-update</string>` +
    `<key>ProgramArguments</key><array><string>\${e(node)}</string><string>\${e(script)}</string>` +
    `<string>update</string><string>--from</string><string>\${e(from)}</string></array>` +
    `<key>WorkingDirectory</key><string>\${e(home)}</string><key>RunAtLoad</key><true/>` +
    `<key>StandardOutPath</key><string>\${e(home)}/.canopy-host/update.log</string>` +
    `<key>StandardErrorPath</key><string>\${e(home)}/.canopy-host/update.log</string></dict></plist>\\n\`);' ` +
    `"$n" "$d/package/canopy-host.mjs" "$PWD/"${f} "$HOME" "$d/update.plist"`;
  const darwinBranch = [
    `n=$(sed -n '/<key>ProgramArguments<\\/key>/,/<\\/array>/s/.*<string>\\([^<]*node\\)<\\/string>.*/\\1/p' "$HOME/Library/LaunchAgents/dev.canopyide.canopy-host.plist" 2>/dev/null | head -n 1)`,
    `{ [ -x "$n" ] || n=$(command -v node || echo /opt/homebrew/bin/node); }`,
    darwinWritePlist,
    `{ launchctl bootout "gui/$u/dev.canopyide.canopy-host-update" 2>/dev/null || true; }`,
    `{ launchctl bootstrap "gui/$u" "$d/update.plist" || launchctl load "$d/update.plist"; }`,
  ].join(' && ');
  const linuxBranch = [
    `export XDG_RUNTIME_DIR="/run/user/$u" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$u/bus"`,
    // The node the service runs already, else the one on PATH.
    `n=$(sed -n 's/^ExecStart=\\([^ ]*node\\) .*/\\1/p' "$HOME/.config/systemd/user/canopy-host.service" 2>/dev/null | head -n 1)`,
    `{ [ -x "$n" ] || n=$(command -v node || echo /usr/bin/node); }`,
    `systemd-run --user --collect --unit=canopy-host-update --working-directory="$HOME" "$n" "$d/package/canopy-host.mjs" update --from "$PWD/"${f}`,
  ].join(' && ');
  return [
    // A service's PATH can be bare; the tools below live in the standard places.
    `export PATH="/opt/homebrew/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"`,
    `d=$(mktemp -d "\${TMPDIR:-/tmp}/canopy-host-update.XXXXXXXX")`,
    `tar -xzf ${f} -C "$d"`,
    `u=$(id -u)`,
    `if [ "$(uname -s)" = Darwin ]; then ${darwinBranch}; else ${linuxBranch}; fi`,
  ].join(' && ') + ` || { rm -f ${f}; exit 1; }`;
}

export interface PushDeps {
  pkg: HostPackage;
  /** Base64 of the package's bytes at offset. */
  read: (offset: number, length: number) => Promise<string>;
  native: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
  /** Start a session running `command`; resolves to its exit code (null if it never finished). */
  run: (command: string) => Promise<number | null>;
  suffix?: string;
}

const CHUNK = 192 * 1024;

/** Upload the package into the workspace folder and start its install. */
export async function pushHostPackage({ pkg, read, native, run, suffix = Math.random().toString(36).slice(2, 10) }: PushDeps): Promise<void> {
  const file = `.canopy-host-update-${pkg.version}-${suffix}.tgz`;
  const { id } = await native<{ id: string }>('fs_upload_begin', { path: file, size: pkg.size, mode: 0o600 });
  try {
    for (let offset = 0; offset < pkg.size; offset += CHUNK) {
      await native('fs_upload_chunk', { id, offset, b64: await read(offset, Math.min(CHUNK, pkg.size - offset)) });
    }
    await native('fs_upload_finish', { id, sha256: pkg.sha256 });
  } catch (error) {
    await native('fs_upload_abort', { id }).catch(() => {});
    throw error;
  }
  const code = await run(installCommand(file));
  if (code !== 0) throw Error(code === null ? 'The machine did not start the update' : 'The machine could not start the update');
}

/** One try per machine and version, kept across launches: a host too old to
 *  report a failed update would otherwise be restarted by every launch. Tried
 *  again after a while, in case what failed was the network. */
const CLAIMS_KEY = 'canopy.ownHostUpdate.tried';
export const RETRY_AFTER_MS = 6 * 60 * 60_000;
const memory = new Map<string, number>();
const readClaims = (): Record<string, number> => {
  try { const value = JSON.parse(localStorage.getItem(CLAIMS_KEY) ?? '{}'); return value && typeof value === 'object' ? value : {}; }
  catch { return Object.fromEntries(memory); }
};
export function claimHostUpdate(endpoint: string, version: string, now = Date.now()): boolean {
  const key = `${endpoint}|${version}`;
  const claims = { ...readClaims(), ...Object.fromEntries(memory) };
  if (now - (claims[key] ?? -Infinity) < RETRY_AFTER_MS) return false;
  memory.set(key, now);
  const kept = Object.fromEntries(Object.entries({ ...claims, [key]: now }).filter(([, at]) => now - at < RETRY_AFTER_MS));
  try { localStorage.setItem(CLAIMS_KEY, JSON.stringify(kept)); } catch { /* Kept for this launch only. */ }
  return true;
}
export function resetHostUpdateClaims() { memory.clear(); try { localStorage.removeItem(CLAIMS_KEY); } catch { /* None kept. */ } }

/** After the install started: wait for the machine to report the new host,
 *  or its own account of why it did not take. */
export async function awaitHostUpdate(list: () => Promise<HostListing>, version: string, { every = 5000, timeout = 5 * 60_000, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms)), now = Date.now } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  const started = now();
  while (now() - started < timeout) {
    await sleep(every);
    let listed: HostListing;
    try { listed = await list(); } catch { continue; } // Restarting.
    if (listed.hostVersion && compareVersions(listed.hostVersion, version) >= 0) return { ok: true };
    const status = listed.hostUpdate;
    // ownHostStep never pushes over a failure already reported for this version, so one now is this try's.
    if (status && !status.ok && status.version === version) return { ok: false, error: status.error ?? 'The update did not finish' };
  }
  return { ok: false, error: 'The machine did not come back with the new host in 5 minutes' };
}

export interface FollowDeps extends Omit<PushDeps, 'pkg'> {
  endpoint: string;
  list: () => Promise<HostListing>;
  appVersion: string | null;
  pkg: HostPackage | null;
  emit?: (name: string, detail: unknown) => void;
  wait?: typeof awaitHostUpdate;
}

const dispatch = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }));

/** Bring one machine to this app's version, or tell the app it is behind. */
export async function followAppVersion({ endpoint, list, appVersion, pkg, emit = dispatch, wait = awaitHostUpdate, ...push }: FollowDeps): Promise<OwnHostStep> {
  if (!appVersion) return null;
  const listed = await list();
  const step = ownHostStep(listed, appVersion, pkg);
  const machine = listed.host ?? 'your machine';
  if (!step || !claimHostUpdate(endpoint, step.kind === 'push' ? step.to : step.version)) return step;
  if (step.kind === 'app-behind') { emit(HOST_NEWER_EVENT, { machine, version: step.version }); return step; }
  if (step.kind === 'failed') { emit(OWN_HOST_UPDATE_EVENT, { phase: 'failed', machine, version: step.version, error: step.error } satisfies OwnHostUpdateDetail); return step; }
  emit(OWN_HOST_UPDATE_EVENT, { phase: 'updating', machine, version: step.to } satisfies OwnHostUpdateDetail);
  try {
    await pushHostPackage({ pkg: pkg!, ...push });
    const result = await wait(list, step.to);
    emit(OWN_HOST_UPDATE_EVENT, (result.ok ? { phase: 'updated', machine, version: step.to } : { phase: 'failed', machine, version: step.to, error: result.error }) satisfies OwnHostUpdateDetail);
  } catch (error) {
    emit(OWN_HOST_UPDATE_EVENT, { phase: 'failed', machine, version: step.to, error: error instanceof Error ? error.message : String(error) } satisfies OwnHostUpdateDetail);
  }
  return step;
}
