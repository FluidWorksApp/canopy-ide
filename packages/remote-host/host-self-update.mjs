// canopy-host update --from <package.tgz>: replace this machine's host with
// the one in the package, keeping the old one until the new one is up.
//
// The Canopy app carries the host of its own version. When it connects to a
// machine whose host is older, it uploads that package and starts this
// command with `systemd-run --user`, outside the host's own service: the
// restart below stops the service and everything in it, and this has to
// outlive that to check the new host and put the old one back if it fails.
//
// Runs from the NEW package (unpacked to a temporary folder), so the newest
// install logic always does the install.
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareVersions } from './versions.mjs';

const execFileP = promisify(execFile);

export { compareVersions };

export const LAUNCHD_LABEL = 'dev.canopyide.canopy-host';

/** True when `launchctl print` or `launchctl list` output shows the job running. */
export function parseLaunchctlRunning(output) {
  const text = String(output ?? '');
  if (/\bstate\s*=\s*running\b/i.test(text)) return true;
  if (/\bpid\s*=\s*[1-9]\d*\b/i.test(text)) return true;
  if (/"PID"\s*=\s*[1-9]\d*/.test(text)) return true;
  return /^[1-9]\d*\s+\S+\s+/m.test(text.trim());
}

/** The port an installed unit or LaunchAgent plist serves on, so an update keeps it. */
export function unitPort(text) {
  const systemd = /\bPORT=(\d{2,5})\b/.exec(text ?? '');
  if (systemd) return Number(systemd[1]);
  const plist = /<key>PORT<\/key>\s*<string>(\d{2,5})<\/string>/.exec(text ?? '');
  return plist ? Number(plist[1]) : null;
}

export function updatePaths(home = os.homedir(), platform = process.platform) {
  const dir = path.join(home, '.canopy-host');
  const app = path.join(dir, 'app');
  const unit = platform === 'darwin'
    ? path.join(home, 'Library/LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    : path.join(home, '.config/systemd/user/canopy-host.service');
  return {
    dir, app, next: path.join(dir, 'app.next'), previous: path.join(dir, 'app.previous'),
    status: path.join(dir, 'update.json'),
    unit,
    script: root => path.join(root, 'node_modules', 'canopy-host', 'canopy-host.mjs'),
  };
}

/** The last update's outcome, as the host reports it to the app. */
export async function readUpdateStatus(home = os.homedir(), read = readFile) {
  try {
    const value = JSON.parse(await read(updatePaths(home).status, 'utf8'));
    return value && typeof value === 'object' ? { version: String(value.version ?? ''), ok: value.ok === true, at: Number(value.at) || 0, ...(value.error ? { error: String(value.error).slice(0, 300) } : {}) } : null;
  } catch { return null; }
}

const exists = async file => { try { await access(file); return true; } catch { return false; } };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Install `from` as this machine's host and restart the service onto it.
 * Never installs an older or equal version. On any failure after the swap the
 * previous host and unit come back and the service is restarted onto them.
 */
export async function selfUpdate({
  from, version, home = os.homedir(), node = process.execPath, platform = process.platform,
  uid = process.getuid?.(), serviceUnit, servicePlist, listening, defaultPort,
  run = (command, args, options) => execFileP(command, args, { maxBuffer: 16 * 1024 * 1024, ...options }),
  ensureHook = null,
  log = console.log, settleMs = 5000, now = Date.now,
}) {
  const darwin = platform === 'darwin';
  const p = updatePaths(home, platform);
  await mkdir(p.dir, { recursive: true, mode: 0o700 });
  const status = async value => { await writeFile(p.status, JSON.stringify({ ...value, at: now() }) + '\n', { mode: 0o600 }); return value; };
  let installed = null;
  try { installed = JSON.parse(await readFile(path.join(p.app, 'node_modules', 'canopy-host', 'package.json'), 'utf8')).version ?? null; } catch {}
  if (installed && compareVersions(installed, version) >= 0) {
    log(`canopy-host ${installed} is installed; ${version} is not newer.`);
    await rm(from, { force: true });
    return status({ version: installed, ok: true, skipped: true });
  }
  // npm sits beside the node that runs the service; the caller's PATH may be empty.
  const env = { ...process.env, PATH: [path.dirname(node), ...(darwin ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []), '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH].filter(Boolean).join(':') };
  const systemctl = (...args) => run('systemctl', ['--user', ...args], { env });
  const launchctl = (...args) => run('launchctl', args, { env });
  const domain = `gui/${uid ?? 0}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const restartService = async () => {
    if (!darwin) {
      await systemctl('daemon-reload');
      await systemctl('restart', 'canopy-host');
      return;
    }
    await launchctl('bootout', target).catch(() => launchctl('unload', p.unit).catch(() => {}));
    try {
      await launchctl('bootstrap', domain, p.unit);
      await launchctl('kickstart', '-k', target).catch(() => {});
    } catch {
      await launchctl('load', '-w', p.unit);
    }
  };
  const serviceActive = async () => {
    if (!darwin) {
      const active = await systemctl('is-active', 'canopy-host').then(r => String(r.stdout).trim(), () => 'failed');
      return active === 'active';
    }
    const printed = await launchctl('print', target).then(r => String(r.stdout ?? ''), () => null);
    if (printed !== null) return parseLaunchctlRunning(printed);
    const listed = await launchctl('list', LAUNCHD_LABEL).then(r => String(r.stdout ?? ''), () => '');
    return parseLaunchctlRunning(listed);
  };
  let previousUnit = null;
  try { previousUnit = await readFile(p.unit, 'utf8'); } catch {}
  const port = unitPort(previousUnit) ?? defaultPort;

  log(`Installing canopy-host ${version}${installed ? ` over ${installed}` : ''}`);
  await rm(p.next, { recursive: true, force: true });
  try {
    await run(path.join(path.dirname(node), 'npm'), ['install', '--prefix', p.next, '--no-audit', '--no-fund', '--omit=dev', from], { env, cwd: p.dir });
    if (!(await exists(p.script(p.next)))) throw Error('the package has no canopy-host.mjs');
  } catch (error) {
    await rm(p.next, { recursive: true, force: true });
    await rm(from, { force: true });
    return status({ version, ok: false, error: `Install failed: ${String(error?.stderr || error?.message || error).trim().split('\n').slice(-3).join(' ')}` });
  }
  await rm(from, { force: true });

  // Swap: the old tree waits as app.previous until the new host is up.
  await rm(p.previous, { recursive: true, force: true });
  const hadApp = await exists(p.app);
  let swapped = false;
  const up = async () => {
    if (hadApp) await rename(p.app, p.previous);
    await rename(p.next, p.app);
    swapped = true;
    await mkdir(path.dirname(p.unit), { recursive: true });
    const config = darwin
      ? servicePlist({ node, script: p.script(p.app), port, home })
      : serviceUnit({ node, script: p.script(p.app), port });
    await writeFile(p.unit, config);
    await restartService();
    if (!(await listening(port, { timeoutMs: 30000 }))) return false;
    // A host that listens and then crashes is restarted in a loop: look again.
    await pause(settleMs);
    return (await serviceActive()) && listening(port, { timeoutMs: 10000 });
  };
  let ok = false, error = null;
  try { ok = await up(); } catch (e) { error = e; }
  if (ok) {
    await rm(p.previous, { recursive: true, force: true });
    if (ensureHook) {
      try { await ensureHook(); }
      catch (e) { log(`· Agent hook helper refresh skipped: ${e?.message ?? e}`); }
    }
    log(`✓ canopy-host ${version} is running`);
    return status({ version, ok: true, from: installed });
  }

  log('✗ The new host did not start; putting the previous one back.');
  const reason = error ? String(error?.stderr || error?.message || error).trim().split('\n').pop() : `canopy-host ${version} did not start`;
  try {
    if (hadApp && (swapped || !(await exists(p.app)))) {
      await rm(p.app, { recursive: true, force: true });
      await rename(p.previous, p.app);
    }
    await rm(p.next, { recursive: true, force: true });
    if (previousUnit !== null) await writeFile(p.unit, previousUnit);
    await restartService();
  } catch (e) {
    return status({ version, ok: false, error: `${reason}; restoring the previous host failed too: ${e?.message ?? e}` });
  }
  return status({ version, ok: false, error: reason });
}
