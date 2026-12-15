#!/usr/bin/env node
// canopy-host: run a Canopy host on any Linux or macOS machine as the current user.
//   up      check the machine, create a single-user config, install the user service
//   serve   run the gateway with process workspaces (what the service runs)
//   link    print the link to paste into the app (Add a workspace › Your own machine)
//   token   print the bare access token
//   status  show whether the service is running
//   update  --from <package.tgz>: replace the installed host (host-self-update.mjs)
import { execFileSync, spawn as childSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, access, rm } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, validateConfig } from './policy.mjs';
import { cgroupEnv, delegateHostCgroup } from './host-cgroup.mjs';
import { LAUNCHD_LABEL, parseLaunchctlRunning, readUpdateStatus, selfUpdate } from './host-self-update.mjs';
import { ensureHookHelper } from './hook-helper.mjs';
import { PairingManager, advertisedRoutes, isPrivateIp, lanAddresses } from './pairing.mjs';

export { LAUNCHD_LABEL };

const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PORT = 8787;

export function hostPaths(home = os.homedir()) {
  const dir = path.join(home, '.canopy-host');
  return { dir, config: path.join(dir, 'host.json'), key: path.join(dir, 'host.key'), token: path.join(dir, 'access-token'), pairing: path.join(dir, 'pairing-codes.json'), state: path.join(dir, 'state') };
}

/** Pick a sensible default projects folder when `--projects` is not given:
 *  prefer an existing `~/work`, `~/Documents/GitHub`, `~/code`, or `~/projects`
 *  before creating `~/work`. */
export function defaultProjectsDir(home = os.homedir(), exists = existsSync) {
  const candidates = [
    path.join(home, 'work'),
    path.join(home, 'Documents', 'GitHub'),
    path.join(home, 'code'),
    path.join(home, 'projects'),
  ];
  for (const dir of candidates) {
    if (exists(dir)) return dir;
  }
  return candidates[0];
}

/** One owner, one workspace rooted at `projects`. Never overwrites an existing setup. */
export async function initHost({ home = os.homedir(), projects = path.join(home, 'work') } = {}) {
  const paths = hostPaths(home);
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  try { await access(paths.config); return { ...paths, created: false }; } catch {}
  const token = randomBytes(32).toString('base64url');
  // Unique per machine: the app keys saved machines by address + workspace id, and every tunnel is 127.0.0.1:8787.
  const id = `work-${randomBytes(4).toString('hex')}`;
  const config = {
    workspaces: [{ id, name: path.basename(projects) || 'work', root: projects, memoryMiB: 512, cpus: 1, accounts: [] }],
    principals: [{ id: 'owner', tokenSha256: digest(token), scope: 'drive', workspaces: [id] }],
  };
  validateConfig(config);
  await writeFile(paths.token, token + '\n', { mode: 0o600, flag: 'wx' });
  await writeFile(paths.key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  await writeFile(paths.config, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' });
  await mkdir(projects, { recursive: true });
  return { ...paths, created: true };
}

/** This package's version when it is the published canopy-host (a repository checkout reports none). */
export async function ownVersion(dir = CODE_DIR, read = readFile) {
  try { const own = JSON.parse(await read(path.join(dir, 'package.json'), 'utf8')); return own.name === 'canopy-host' && typeof own.version === 'string' ? own.version : null; }
  catch { return null; }
}

const GIB = 1024 ** 3;

/** The whole service's memory ceiling: the machine less what the OS keeps
 *  (10%, at least 1 GiB), throttled a little before it. Agents' dev servers and
 *  builds hit it, and are throttled or stopped inside the service, before the
 *  machine runs out and locks up. */
export function serviceMemory(total = os.totalmem()) {
  const reserve = Math.max(GIB, Math.round(total * 0.1));
  const max = total - reserve >= GIB / 2 ? total - reserve : Math.round(total * 0.75);
  return { max, high: Math.round(max * 0.9) };
}

/** Standard user + system PATH carried by systemd (Linux) and launchd (macOS)
 *  so `which_check`, agent hooks, and terminals find CLIs installed under
 *  ~/.local/bin, nvm/fnm/volta, Homebrew, cargo, bun, etc. */
export function servicePathEnv({ node = process.execPath, home = os.homedir(), platform = process.platform, currentPath = process.env.PATH ?? '' } = {}) {
  const safeCurrent = String(currentPath ?? '')
    .split(':')
    .map(p => p.trim())
    .filter(p => p.startsWith('/') && !/[\r\n\0"']/.test(p));
  return [...new Set([
    path.dirname(node),
    path.join(home, '.local/bin'),
    path.join(home, '.cargo/bin'),
    path.join(home, '.bun/bin'),
    path.join(home, '.volta/bin'),
    path.join(home, '.opencode/bin'),
    path.join(home, '.antigravity/antigravity/bin'),
    path.join(home, '.npm-global/bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...safeCurrent,
  ].filter(Boolean))].join(':');
}

// OOMPolicy=continue: when the kernel kills one process for memory (a dev
// server), the rest of the service — the host, its runners, every agent —
// keeps running; systemd's default stops the whole unit. Delegate=yes gives the
// service its own cgroup to divide (host-cgroup.mjs): per-terminal memory
// groups the governor throttles, without root.
export function serviceUnit({ node = process.execPath, script = path.join(CODE_DIR, 'canopy-host.mjs'), port = DEFAULT_PORT, home = os.homedir(), totalMemory = os.totalmem() } = {}) {
  const memory = serviceMemory(totalMemory);
  const servicePath = servicePathEnv({ node, home, platform: 'linux' });
  return `[Unit]
Description=Canopy host
After=network-online.target

[Service]
ExecStart=${node} ${script} serve
Environment=PORT=${port} CANOPY_SERVICE_ADMIN_SOCKET=off CANOPY_CGROUP_DELEGATE=1
Environment="PATH=${servicePath}"
Restart=always
RestartSec=3
OOMPolicy=continue
Delegate=yes
MemoryAccounting=yes
MemoryHigh=${memory.high}
MemoryMax=${memory.max}

[Install]
WantedBy=default.target
`;
}

const xmlEscape = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** macOS LaunchAgent plist (`~/Library/LaunchAgents/dev.canopyide.canopy-host.plist`).
 *  Carries Homebrew + user CLI dirs because launchd starts with only /usr/bin:/bin. */
export function servicePlist({ node = process.execPath, script = path.join(CODE_DIR, 'canopy-host.mjs'), port = DEFAULT_PORT, home = os.homedir() } = {}) {
  const logFile = path.join(hostPaths(home).dir, 'host.log');
  const servicePath = servicePathEnv({ node, home, platform: 'darwin' });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(node)}</string>
    <string>${xmlEscape(script)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>${xmlEscape(port)}</string>
    <key>CANOPY_SERVICE_ADMIN_SOCKET</key>
    <string>off</string>
    <key>PATH</key>
    <string>${xmlEscape(servicePath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

export function servicePath(home = os.homedir(), platform = process.platform) {
  return platform === 'darwin'
    ? path.join(home, 'Library/LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    : path.join(home, '.config/systemd/user/canopy-host.service');
}

/** Where the service runs from. An npx copy sits in a cache npm may clear, so `up` installs the same version under ~/.canopy-host/app. */
export function installPlan({ codeDir = CODE_DIR, home = os.homedir(), name, version } = {}) {
  const prefix = path.join(hostPaths(home).dir, 'app');
  if (name !== 'canopy-host' || !version || !/[\\/]_npx[\\/]/.test(codeDir)) return { install: null, script: path.join(codeDir, 'canopy-host.mjs') };
  return { install: `canopy-host@${version}`, prefix, script: path.join(prefix, 'node_modules', 'canopy-host', 'canopy-host.mjs') };
}

export async function listening(port, { host = '127.0.0.1', timeoutMs = 15000 } = {}) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise(r => setTimeout(r, 300))) {
    const ok = await new Promise(resolve => { const s = net.connect(port, host); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
    if (ok) return true;
  }
  return false;
}

const run = (command, args) => { try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { return null; } };

/** Find `tailscale`, including the macOS app bundle binary when it isn't on PATH. */
export function runTailscale(args, { platform = process.platform, exec = run, exists = existsSync } = {}) {
  const candidates = platform === 'darwin'
    ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
    : ['tailscale'];
  for (const bin of candidates) {
    if (bin.startsWith('/') && !exists(bin)) continue;
    const out = exec(bin, args);
    if (out !== null) return out;
  }
  return null;
}

export function checks(platform = process.platform, exec = run) {
  const major = Number(process.versions.node.split('.')[0]);
  const claude = exec('claude', ['--version']);
  const serviceCheck = platform === 'darwin'
    ? { ok: exec('launchctl', ['help']) !== null, label: 'launchd (user)', fix: 'This needs launchctl.' }
    : { ok: !!exec('systemctl', ['--user', '--version']), label: 'systemd (user)', fix: 'This needs systemd.' };
  return [
    { ok: major >= 22, label: `Node ${process.versions.node}`, fix: 'Install Node.js 22 or newer.' },
    { ok: !!exec('git', ['--version']), label: 'git', fix: 'Install git.' },
    serviceCheck,
    { ok: !!exec('gh', ['--version']), optional: true, label: 'GitHub CLI (gh)', fix: 'Install gh so Canopy can clone your private repositories here.' },
    { ok: !!claude, optional: true, label: claude ? `claude ${claude.split(' ')[0]}` : 'claude not found', fix: 'Install Claude Code to run agents here.' },
    { ok: true, optional: true, label: exec('docker', ['--version']) ? 'Docker found, but workspaces run as you (no containers)' : 'No Docker needed: workspaces run as you' },
  ];
}

/** The tailnet IPv4 address, read only; canopy-host never runs `tailscale up` or `serve`. */
export function tailnetAddress(read = () => runTailscale(['ip', '-4'])) {
  const ip = (read() ?? '').split('\n')[0].trim();
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ip) ? ip : null;
}

/** This machine's MagicDNS name (box.tailnet.ts.net), which the app accepts over plain http. */
export function tailnetName(read = () => runTailscale(['status', '--json', '--self=true', '--peers=false'])) {
  try { const name = String(JSON.parse(read() ?? '').Self?.DNSName ?? '').replace(/\.$/, ''); return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/i.test(name) ? name : null; }
  catch { return null; }
}

function launchdStatus(home = os.homedir(), exec = run, exists = existsSync) {
  const plist = servicePath(home, 'darwin');
  if (!exists(plist)) return 'not installed';
  const uid = process.getuid?.() ?? 0;
  const printed = exec('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
  if (printed !== null) return parseLaunchctlRunning(printed) ? 'active' : 'inactive';
  const listed = exec('launchctl', ['list', LAUNCHD_LABEL]);
  return listed !== null && parseLaunchctlRunning(listed) ? 'active' : 'inactive';
}

function startLaunchd(plist, exec = run) {
  const uid = process.getuid?.() ?? 0;
  const domain = `gui/${uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  if (exec('launchctl', ['bootout', target]) === null) exec('launchctl', ['unload', plist]);
  if (exec('launchctl', ['bootstrap', domain, plist]) !== null) {
    exec('launchctl', ['kickstart', '-k', target]);
  } else {
    exec('launchctl', ['load', '-w', plist]);
  }
}

/** What the app's link field takes. The token stays in the #fragment. */
export function connectLink(host, token, port = DEFAULT_PORT) {
  return `http://${host}:${port}/connect#token=${encodeURIComponent(token)}`;
}

function printLink(token) {
  const name = tailnetAddress() && tailnetName();
  if (name) console.log(`\nPaste this into Canopy (Add a workspace › Your own machine), from any device on your tailnet:\n\n  ${connectLink(name, token)}\n`);
  else console.log(`\nNo Tailscale here, so connect over SSH. On your computer run:\n  ssh -N -L ${DEFAULT_PORT}:127.0.0.1:${DEFAULT_PORT} ${os.userInfo().username}@<this machine>\n\nthen paste this into Canopy (Add a workspace › Your own machine):\n\n  ${connectLink('127.0.0.1', token)}\n`);
  console.log('Show it again: npx canopy-host link');
}

async function up(argv) {
  const flag = argv.indexOf('--projects');
  const projects = path.resolve(flag >= 0 && argv[flag + 1] ? argv[flag + 1] : defaultProjectsDir(os.homedir()));
  console.log(`Canopy host · ${os.hostname()} (${process.platform} ${process.arch}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB)\n\nChecking this machine`);
  const results = checks();
  for (const c of results) console.log(`  ${c.ok ? '✓' : c.optional ? '·' : '✗'} ${c.label}${c.ok ? '' : ` (${c.fix})`}`);
  if (results.some(c => !c.ok && !c.optional)) process.exit(1);
  const setup = await initHost({ projects });
  const root = JSON.parse(await readFile(setup.config, 'utf8')).workspaces[0]?.root ?? projects;
  console.log(`\nProjects folder: ${root}${setup.created ? '' : ' (existing setup kept)'}`);
  const darwin = process.platform === 'darwin';
  const unitFile = servicePath(os.homedir(), process.platform);
  await mkdir(path.dirname(unitFile), { recursive: true });
  let own = {};
  try { own = JSON.parse(await readFile(path.join(CODE_DIR, 'package.json'), 'utf8')); } catch {}
  const plan = installPlan({ name: own.name, version: own.version });
  if (plan.install) {
    console.log(`Installing ${plan.install} in ${plan.prefix}`);
    try { execFileSync('npm', ['install', '--prefix', plan.prefix, '--no-audit', '--no-fund', '--omit=dev', plan.install], { stdio: 'inherit' }); }
    catch { console.log('✗ Could not install canopy-host for the service. Check npm can reach the registry, then run up again.'); process.exit(1); }
  }
  await writeFile(unitFile, darwin ? servicePlist({ script: plan.script }) : serviceUnit({ script: plan.script }));
  if (darwin) {
    startLaunchd(unitFile);
  } else {
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', 'canopy-host']);
    run('systemctl', ['--user', 'restart', 'canopy-host']);
  }
  if (!(await listening(DEFAULT_PORT))) {
    console.log(darwin ? `✗ The canopy-host service did not start. See: ${path.join(hostPaths().dir, 'host.log')}` : '✗ The canopy-host service did not start. See: journalctl --user -u canopy-host');
    process.exit(1);
  }
  const ip = tailnetAddress();
  console.log(`✓ Running, starts on login · listening on 127.0.0.1${ip ? ` and your tailnet (${ip})` : ''}, never on public addresses`);
  try {
    const hook = await ensureHookHelper({ home: os.homedir(), version: own.version ?? null, refresh: true });
    console.log(`✓ Agent hook helper ready (${hook})`);
  } catch (error) {
    console.log(`· Agent hook helper not installed yet (${error?.message ?? error})`);
  }
  if (!darwin && run('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value']) !== 'yes') {
    // Modern systemd allows users to enable linger on their own account without sudo.
    run('loginctl', ['enable-linger', os.userInfo().username]);
    if (run('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value']) !== 'yes') {
      console.log(`· To keep it running after you log out: sudo loginctl enable-linger ${os.userInfo().username}`);
    } else {
      console.log('✓ Enabled systemd linger so canopy-host stays running after logout');
    }
  }
  printLink((await readFile(setup.token, 'utf8')).trim());
}

/** Forward the tailnet address to the loopback gateway, following the address if it appears or changes. */
function tailnetForwarder(port, { every = 30000 } = {}) {
  let current = null, server = null;
  const refresh = () => {
    const ip = tailnetAddress();
    if (ip === current) return;
    server?.close(); server = null; current = ip;
    if (!ip) return;
    server = net.createServer(socket => { const upstream = net.connect(port, '127.0.0.1'); socket.pipe(upstream).pipe(socket); socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy()); });
    server.on('error', error => { console.warn(`Tailnet listener on ${ip}: ${error.message}`); server = null; current = null; });
    server.listen(port, ip, () => console.log(`Canopy host listening on tailnet ${ip}`));
  };
  refresh();
  const timer = setInterval(refresh, every); timer.unref();
  return () => { clearInterval(timer); server?.close(); };
}

/** Keep a macOS host awake while `canopy-host serve` runs, without blocking
 *  display sleep. `-w <pid>` ties the assertion to this process so even a
 *  SIGKILL releases it automatically. No-op off macOS. */
export function startKeepAwake({ platform = process.platform, pid = process.pid, spawn = childSpawn, log = console } = {}) {
  if (platform !== 'darwin') return () => {};
  try {
    const child = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(pid)], { stdio: 'ignore' });
    child.on?.('error', error => log.warn?.(`Keep-awake unavailable: ${error.message}`));
    child.unref?.();
    return () => { try { child.kill(); } catch {} };
  } catch (error) {
    log.warn?.(`Keep-awake unavailable: ${error?.message ?? error}`);
    return () => {};
  }
}

/** Forward private LAN interfaces to the loopback gateway, dropping any non-private peer IP. */
function lanForwarder(port) {
  const servers = [];
  for (const ip of lanAddresses()) {
    const server = net.createServer(socket => {
      if (!isPrivateIp(socket.remoteAddress)) return socket.destroy();
      const upstream = net.connect(port, '127.0.0.1');
      socket.pipe(upstream).pipe(socket);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
    });
    server.on('error', error => console.warn(`LAN listener on ${ip}: ${error.message}`));
    server.listen(port, ip, () => console.log(`Canopy host listening on LAN ${ip}`));
    servers.push(server);
  }
  return () => { for (const s of servers) s.close(); };
}

async function serve(argv = []) {
  const paths = hostPaths();
  const configPath = process.env.CANOPY_HOST_CONFIG ?? paths.config;
  const config = validateConfig(JSON.parse(await readFile(configPath, 'utf8')));
  const secret = (await readFile(paths.key, 'utf8')).trim();
  const stopKeepAwake = startKeepAwake();
  // Before any runner starts, so runners and terminals are born in host/.
  if (process.platform === 'linux') {
    const statusFile = path.join(paths.state, 'cgroup.json');
    const cgroup = await delegateHostCgroup({ statusFile });
    console.log(cgroup.ok ? 'Per-terminal memory limits on' : `Per-terminal memory limits off: ${cgroup.detail ?? `${cgroup.step}: ${cgroup.error}`}`);
    Object.assign(process.env, cgroupEnv(cgroup, statusFile));
  } else {
    console.log(`Per-terminal memory limits off (${process.platform})`);
  }
  const [{ createGateway }, { ProcessWorkspaces }, { SessionResume }] = await Promise.all([import('./gateway.mjs'), import('./process-workspaces.mjs'), import('./session-resume.mjs')]);
  const workspaces = new ProcessWorkspaces({ secret });
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const enableLan = argv.includes('--lan') || process.env.CANOPY_HOST_LAN === '1';
  const hostId = config.workspaces[0]?.id ?? os.hostname();
  const routes = advertisedRoutes({
    port,
    tailnetName: tailnetAddress() ? tailnetName() : null,
    lan: enableLan ? lanAddresses() : [],
  });
  const pairing = new PairingManager({ pairingFile: paths.pairing, configPath, config, hostId, hostName: os.hostname() });
  const server = createGateway({ config, workspaces, hostId, hostName: os.hostname(), hostVersion: await ownVersion(), routes, pairing, hostUpdateStatus: () => readUpdateStatus() });
  const resume = process.env.CANOPY_AGENT_RESUME === 'off' ? null : processResume({ config, workspaces, directory: path.join(paths.state, 'session-resume'), SessionResume });
  let stopTailnet = () => {}, stopLan = () => {}, reopenTimer = null;
  const stop = () => { stopKeepAwake(); stopTailnet(); stopLan(); clearInterval(reopenTimer); resume?.close(); workspaces.close(); server.close(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  server.listen(port, '127.0.0.1', () => {
    console.log('Canopy host listening on loopback');
    stopTailnet = tailnetForwarder(port);
    if (enableLan) stopLan = lanForwarder(port);
    if (!resume) return;
    // Now (the host restarted), and again whenever a runner died with terminals open.
    const reopen = () => void reopenWorkspaces({ config, workspaces, resume }).catch(error => console.warn(`Agent resume failed: ${error.message}`));
    reopen(); reopenTimer = setInterval(reopen, REOPEN_MS); reopenTimer.unref?.();
  });
}

/** Agents running when the host stopped come back with their conversation, as
 *  in a cloud workspace: session-resume.mjs on the user's own folders. */
export function processResume({ config, workspaces, directory, SessionResume, home = os.homedir() }) {
  const resume = new SessionResume({
    directory, host: workspaces, config, home,
    root: workspace => workspaces.root(workspace),
    inspect: workspace => workspaces.runnerState(workspace),
    listProcesses: async () => workspaces.listProcesses((await import('./session-resume.mjs')).processScriptFor(process.platform)),
  });
  resume.start();
  return resume;
}

const REOPEN_MS = 30000;

/** With no desktop connected: start the runner of every workspace that had
 *  live terminals when the host last saw it and has none running now (the host
 *  restarted, or its runner died), then resume what was interrupted.
 *  Returns the ids it started. */
export async function reopenWorkspaces({ config, workspaces, resume, read = file => readFile(file, 'utf8') }) {
  const opened = [];
  for (const workspace of config.workspaces ?? []) {
    if (!resume.eligible(workspace) || workspaces.runtimes.has(workspace.id)) continue;
    let state = null;
    try { state = JSON.parse(await read(resume.file(workspace.id))); } catch {}
    if (!state?.live || !Object.keys(state.live).length) continue;
    try { await workspaces.open(workspace); opened.push(workspace.id); }
    catch (error) { console.warn(`Workspace ${workspace.id} did not start: ${error.message}`); }
  }
  if (opened.length) await resume.checkAll();
  return opened;
}

async function update(argv) {
  const flag = argv.indexOf('--from');
  const from = flag >= 0 ? argv[flag + 1] : null;
  const version = await ownVersion();
  if (!from || !version) { console.error('Usage: canopy-host update --from <package.tgz> (run from the unpacked package)'); process.exit(2); }
  const result = await selfUpdate({
    from: path.resolve(from),
    version,
    serviceUnit,
    servicePlist,
    listening,
    defaultPort: DEFAULT_PORT,
    ensureHook: () => ensureHookHelper({ home: os.homedir(), version, refresh: true }),
  });
  // The app unpacks the package to a temporary folder named for this; nothing else is removed.
  const unpacked = path.dirname(CODE_DIR);
  if (/^canopy-host-update\.[A-Za-z0-9]+$/.test(path.basename(unpacked))) await rm(unpacked, { recursive: true, force: true });
  if (!result.ok) { console.error(result.error); process.exit(1); }
}

/** True when this file is the program being run, also through npx's node_modules/.bin symlink. */
export function isMain(argv1 = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(self); } catch { return path.resolve(argv1) === self; }
}

async function pairCommand() {
  const paths = hostPaths();
  const config = validateConfig(JSON.parse(await readFile(paths.config, 'utf8')));
  const hostId = config.workspaces[0]?.id ?? os.hostname();
  const manager = new PairingManager({ pairingFile: paths.pairing, configPath: paths.config, config, hostId, hostName: os.hostname() });
  const { code, expiresAt } = await manager.createCode();
  const host = (tailnetAddress() && tailnetName()) || lanAddresses()[0] || '127.0.0.1';
  const link = `http://${host}:${DEFAULT_PORT}/connect#pair=${code}`;
  console.log(`\nOne-time pairing code (expires in 10 minutes, ${new Date(expiresAt).toLocaleTimeString()}):\n\n  ${code}\n\nOr paste this link into Canopy (Add a workspace):\n\n  ${link}\n`);
}

async function sessionsCommand() {
  const paths = hostPaths();
  const config = validateConfig(JSON.parse(await readFile(paths.config, 'utf8')));
  const manager = new PairingManager({ pairingFile: paths.pairing, configPath: paths.config, config, hostId: config.workspaces[0]?.id ?? os.hostname() });
  const sessions = manager.listSessions();
  for (const s of sessions) {
    console.log(`${s.id}\t${s.scope}\t${s.label}${s.createdAt ? `\t(${s.createdAt})` : ''}`);
  }
}

async function revokeCommand(argv) {
  const id = argv[0];
  if (!id) { console.error('Usage: canopy-host revoke <session-id>'); process.exit(2); }
  const paths = hostPaths();
  const config = validateConfig(JSON.parse(await readFile(paths.config, 'utf8')));
  const manager = new PairingManager({ pairingFile: paths.pairing, configPath: paths.config, config, hostId: config.workspaces[0]?.id ?? os.hostname() });
  await manager.revoke(id);
  console.log(`✓ Revoked session ${id}. Restart canopy-host if it is already running to apply immediately.`);
}

if (isMain()) {
  const [command = 'up', ...argv] = process.argv.slice(2);
  if (command === 'up') await up(argv);
  else if (command === 'serve') await serve(argv);
  else if (command === 'pair') await pairCommand();
  else if (command === 'sessions') await sessionsCommand();
  else if (command === 'revoke') await revokeCommand(argv);
  else if (command === 'token') console.log((await readFile(hostPaths().token, 'utf8')).trim());
  else if (command === 'link') printLink((await readFile(hostPaths().token, 'utf8')).trim());
  else if (command === 'update') await update(argv);
  else if (command === 'status') console.log(process.platform === 'darwin' ? launchdStatus() : (run('systemctl', ['--user', 'is-active', 'canopy-host']) ?? 'not installed'));
  else { console.error('Usage: canopy-host [up [--projects <dir>] | pair | sessions | revoke <id> | link | serve [--lan] | token | status | update --from <package.tgz>]'); process.exit(2); }
}
