// What the desktop and the agent browser need on a machine Canopy did not
// build. A cloud workspace's image ships both (Dockerfile); a person's own
// machine (`npx canopy-host up`) usually has neither, and opening them used to
// fail with a raw `spawn x11vnc ENOENT`, or sit on "Connecting…" forever.
//
// `status(feature)` answers what the panel should show, and starts the install
// the first time it finds something missing, when this machine can install
// without a person: root, or sudo that never prompts. The install runs in the
// background, one per feature; the panel asks again until it is ready. A
// machine that cannot install alone gets the command to run instead.
//
// The desktop's packages come from apt, the same list the image installs.
// The browser is Playwright's Chrome Headless Shell through browser-install.mjs
// (pinned and hash-checked), plus the system libraries it links against, which
// Playwright's `install-deps` installs with apt.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { BrowserInstaller } from './browser-install.mjs';

const require = createRequire(import.meta.url);

/** The desktop part of the image's apt list (Dockerfile). Keep the two together. */
export const DESKTOP_PACKAGES = [
  'dbus-x11', 'xvfb', 'x11vnc', 'xclip', 'pulseaudio', 'pulseaudio-utils', 'openbox', 'xterm',
  'xfce4', 'xfce4-session', 'xfce4-panel', 'xfdesktop4', 'xfwm4', 'xfce4-terminal', 'xfce4-settings', 'thunar',
  'adwaita-icon-theme', 'hicolor-icon-theme', 'tango-icon-theme', 'librsvg2-common',
];
/** What startDesktop (runner.mjs) and desktop_session (native.mjs) launch. */
export const DESKTOP_PROGRAMS = ['Xvfb', 'x11vnc', 'dbus-run-session', 'xfce4-session', 'xfwm4'];
/** A browser Canopy did not download, where one is installed the usual way. */
export const SYSTEM_BROWSERS = ['/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'];

const INSTALL_TIMEOUT_MS = 20 * 60_000;
const FEATURES = new Set(['desktop', 'browser']);

const runFile = (file, args, options = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
    else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

const executable = async file => {
  try { await access(file, constants.X_OK); return true; } catch { return false; }
};

/** The last line a failed command printed, for a message a person can act on. */
const lastLine = error => String(error?.stderr || error?.stdout || error?.message || error)
  .trim().split('\n').map(line => line.trim()).filter(Boolean).pop()?.slice(0, 300) ?? 'unknown error';

export class HostSetup {
  /**
   * @param {{ env?: NodeJS.ProcessEnv, platform?: string, root?: boolean, run?: typeof runFile,
   *   exists?: (file: string) => Promise<boolean>, browsersDir?: string, installer?: { executable(): string|null,
   *   install(): Promise<string>, status(): { state: string, received: number, total: number } } }} options
   */
  constructor({ env = process.env, platform = process.platform, root = process.getuid?.() === 0, run = runFile,
    exists = executable, browsersDir, installer } = {}) {
    Object.assign(this, { env, platform, root, run, exists });
    this.installer = installer ?? (browsersDir ? new BrowserInstaller({ browsersDir }) : null);
    /** feature -> { running: Promise|null, phase: string, failure: {message, command?}|null } */
    this.jobs = new Map();
  }

  /** The programs on PATH that `names` lacks. */
  async missingPrograms(names) {
    const dirs = String(this.env.PATH ?? '').split(delimiter).filter(Boolean);
    const found = await Promise.all(names.map(async name => {
      for (const dir of dirs) if (await this.exists(join(dir, name))) return true;
      return false;
    }));
    return names.filter((_, index) => !found[index]);
  }

  /** The Chromium the agent browser should launch, or null. */
  async browserExecutable() {
    const pinned = this.env.CANOPY_CHROMIUM_EXECUTABLE;
    if (pinned) return pinned;
    for (const file of SYSTEM_BROWSERS) if (await this.exists(file)) return file;
    return this.installer?.executable() ?? null;
  }

  /** Shared libraries `binary` needs that this machine lacks (empty when ldd can't tell). */
  async missingLibraries(binary) {
    try {
      const { stdout } = await this.run('ldd', [binary], { timeout: 15_000 });
      return stdout.split('\n').filter(line => /=>\s*not found/.test(line)).map(line => line.trim().split(/\s/)[0]);
    } catch { return []; }
  }

  /** `[]` as root, `['sudo', '-n']` where sudo never prompts, otherwise null. */
  async privilege() {
    if (this.root) return [];
    try { await this.run('sudo', ['-n', 'true'], { timeout: 10_000 }); return ['sudo', '-n']; } catch { return null; }
  }

  playwrightCli() {
    return join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
  }

  desktopCommand() {
    return `sudo apt-get install -y --no-install-recommends ${DESKTOP_PACKAGES.join(' ')}`;
  }

  browserLibrariesCommand() {
    return `sudo ${process.execPath} ${this.playwrightCli()} install-deps chromium-headless-shell`;
  }

  /** Nothing to do, or why not: `null` when the feature is ready. */
  async need(feature) {
    if (feature === 'desktop') {
      const missing = await this.missingPrograms(DESKTOP_PROGRAMS);
      return missing.length ? { missing } : null;
    }
    const binary = await this.browserExecutable();
    if (!binary) return { download: true };
    const libraries = await this.missingLibraries(binary);
    return libraries.length ? { binary, libraries } : null;
  }

  /**
   * What the panel shows for `feature`: `ready`, `installing` (ask again),
   * `manual` (a command for a person), `failed` (what went wrong, and the
   * command), or `unsupported`.
   */
  async status(feature, { retry = false } = {}) {
    if (!FEATURES.has(feature)) throw new Error('Unknown feature');
    const job = this.jobs.get(feature);
    if (job?.running) return { state: 'installing', message: this.progress(feature, job) };
    if (job?.failure && !retry) return { state: 'failed', ...job.failure };
    const need = await this.need(feature);
    if (!need) { this.jobs.delete(feature); return { state: 'ready' }; }
    return this.start(feature, need);
  }

  progress(feature, job) {
    if (feature === 'browser' && job.phase === 'download') {
      const { received = 0, total = 0 } = this.installer?.status() ?? {};
      const mb = bytes => Math.round(bytes / 1_000_000);
      return total ? `Downloading Chromium for the agent browser (${mb(received)} of ${mb(total)} MB)…` : 'Downloading Chromium for the agent browser…';
    }
    if (feature === 'browser') return 'Installing the libraries Chromium needs…';
    return 'Installing the desktop on this machine. This takes a minute or two, once.';
  }

  async start(feature, need) {
    const unsupported = message => ({ state: 'unsupported', message });
    if (this.platform !== 'linux') {
      return unsupported(feature === 'desktop' ? 'The desktop runs on Linux machines.' : 'The agent browser runs on Linux machines.');
    }
    const apt = (await this.missingPrograms(['apt-get'])).length === 0;
    if (feature === 'browser' && need.download && !this.installer) return unsupported('This machine has no Chromium to run the agent browser.');
    if (feature === 'browser' && need.download && this.installer?.status().state === 'unsupported') {
      return unsupported('Chromium is not published for this machine’s processor, so the agent browser can’t run here.');
    }
    const privilege = apt ? await this.privilege() : null;
    // Downloading Chromium needs no privilege; its libraries and the desktop do.
    const needsSystem = feature === 'desktop' || need.libraries?.length || need.download;
    if (needsSystem && !privilege && !(feature === 'browser' && need.download)) return this.manual(feature, need, apt);
    const job = { running: null, phase: feature === 'browser' && need.download ? 'download' : 'system', failure: null };
    this.jobs.set(feature, job);
    job.running = this.install(feature, need, privilege, apt, job)
      .then(async () => {
        const left = await this.need(feature);
        if (left) job.failure = await this.leftover(feature, left, apt);
      })
      .catch(error => {
        job.failure = {
          message: feature === 'desktop'
            ? `Installing the desktop failed: ${lastLine(error)}`
            : `Setting up the agent browser failed: ${lastLine(error)}`,
          ...(apt ? { command: feature === 'desktop' ? this.desktopCommand() : this.browserLibrariesCommand() } : {}),
        };
      })
      .finally(() => { job.running = null; });
    return { state: 'installing', message: this.progress(feature, job) };
  }

  async install(feature, need, privilege, apt, job) {
    const env = { ...this.env, DEBIAN_FRONTEND: 'noninteractive' };
    // sudo starts from a clean environment, so the frontend goes through env(1).
    const system = (args, timeout = INSTALL_TIMEOUT_MS) => {
      const [file, ...rest] = [...privilege, 'env', 'DEBIAN_FRONTEND=noninteractive', ...args];
      return this.run(file, rest, { timeout, env });
    };
    if (feature === 'desktop') {
      await system(['apt-get', 'update', '-qq'], 5 * 60_000);
      await system(['apt-get', 'install', '-y', '-qq', '--no-install-recommends', ...DESKTOP_PACKAGES]);
      return;
    }
    let binary = need.binary;
    if (need.download) { binary = await this.installer.install(); job.phase = 'system'; }
    const libraries = await this.missingLibraries(binary);
    if (!libraries.length) return;
    if (!privilege || !apt) return; // leftover() turns this into the command to run.
    await system([process.execPath, this.playwrightCli(), 'install-deps', 'chromium-headless-shell']);
  }

  async manual(feature, need, apt) {
    if (feature === 'desktop') {
      return apt
        ? { state: 'manual', message: `The desktop needs ${need.missing.join(', ')}, which this machine doesn’t have. Run this on the machine, then try again:`, command: this.desktopCommand() }
        : { state: 'manual', message: `The desktop needs Xvfb, x11vnc and the xfce4 desktop. Install them with this machine’s package manager, then try again.` };
    }
    return this.leftover(feature, need, apt).then(failure => ({ state: 'manual', ...failure }));
  }

  /** What is still missing after an install, as a message and the command that fixes it. */
  async leftover(feature, need, apt) {
    if (feature === 'desktop') {
      return { message: `The desktop still can’t start: ${need.missing.join(', ')} ${need.missing.length === 1 ? 'is' : 'are'} missing.`, ...(apt ? { command: this.desktopCommand() } : {}) };
    }
    if (need.download) return { message: 'Chromium for the agent browser couldn’t be downloaded.' };
    return apt
      ? { message: 'Chromium is here, but it needs system libraries this machine doesn’t have. Run this on the machine, then try again:', command: this.browserLibrariesCommand() }
      : { message: `Chromium needs system libraries this machine doesn’t have: ${need.libraries.slice(0, 6).join(', ')}.` };
  }
}
