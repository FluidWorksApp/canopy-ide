import test from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_PACKAGES, DESKTOP_PROGRAMS, HostSetup } from './host-setup.mjs';

const PATH = '/usr/local/bin:/usr/bin';

/** A Linux machine: `files` are the executables it has; `sudo` whether sudo never prompts. */
function machine({ files = [], sudo = true, root = false, platform = 'linux', ldd = () => '', failApt = null, installer = null, env = {} } = {}) {
  const have = new Set(['/usr/bin/apt-get', ...files]);
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push([file, ...args]);
    const argv = [file, ...args];
    if (file === 'sudo' && args[0] === '-n' && args[1] === 'true') {
      if (!sudo) throw Object.assign(new Error('sudo: a password is required'), { stderr: 'sudo: a password is required\n' });
      return { stdout: '', stderr: '' };
    }
    if (file === 'ldd') return { stdout: ldd(args[0]), stderr: '' };
    const apt = argv.indexOf('apt-get');
    if (apt >= 0) {
      assert.ok(argv.includes('DEBIAN_FRONTEND=noninteractive'), 'apt runs without prompts');
      assert.equal(options.env?.DEBIAN_FRONTEND, 'noninteractive');
      if (failApt) throw Object.assign(new Error('Command failed'), { stderr: `Reading package lists...\n${failApt}\n` });
      if (argv[apt + 1] === 'install') for (const name of DESKTOP_PROGRAMS) have.add(`/usr/bin/${name}`);
    }
    if (argv.includes('install-deps')) ldd = () => '';
    return { stdout: '', stderr: '' };
  };
  const setup = new HostSetup({ env: { PATH, ...env }, platform, root, run, exists: async file => have.has(file), installer });
  const settled = async feature => { await setup.jobs.get(feature)?.running; };
  return { setup, calls, have, settled };
}

const desktopTools = DESKTOP_PROGRAMS.map(name => `/usr/bin/${name}`);

test('a machine that has the desktop is ready without installing anything', async () => {
  const { setup, calls } = machine({ files: desktopTools });
  assert.deepEqual(await setup.status('desktop'), { state: 'ready' });
  assert.deepEqual(calls, []);
});

test('with sudo that never prompts, the desktop installs in the background, then is ready', async () => {
  const { setup, calls, settled } = machine({ files: ['/usr/bin/Xvfb'] });
  const first = await setup.status('desktop');
  assert.equal(first.state, 'installing');
  assert.match(first.message, /Installing the desktop/);
  // Asking again while it installs starts nothing new.
  assert.equal((await setup.status('desktop')).state, 'installing');
  await settled('desktop');
  assert.deepEqual(await setup.status('desktop'), { state: 'ready' });
  const apt = calls.filter(call => call.includes('apt-get'));
  assert.deepEqual(apt[0], ['sudo', '-n', 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'update', '-qq']);
  assert.deepEqual(apt[1], ['sudo', '-n', 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', '-qq', '--no-install-recommends', ...DESKTOP_PACKAGES]);
  assert.equal(apt.length, 2);
});

test('as root the install runs without sudo', async () => {
  const { setup, calls, settled } = machine({ root: true });
  await setup.status('desktop');
  await settled('desktop');
  assert.ok(calls.every(call => call[0] !== 'sudo'));
  assert.equal(calls.find(call => call.includes('install'))[0], 'env');
});

test('a machine where sudo asks for a password gets the command to run, and nothing is installed', async () => {
  const { setup, calls } = machine({ sudo: false, files: ['/usr/bin/Xvfb'] });
  const status = await setup.status('desktop');
  assert.equal(status.state, 'manual');
  assert.match(status.message, /x11vnc, dbus-run-session, xfce4-session, xfwm4/);
  assert.equal(status.command, `sudo apt-get install -y --no-install-recommends ${DESKTOP_PACKAGES.join(' ')}`);
  assert.ok(!calls.some(call => call.includes('apt-get')));
});

test('a failed install says why with apt’s last line and the command; Try again installs again', async () => {
  const { setup, settled, calls } = machine({ failApt: 'E: Unable to locate package xfce4' });
  await setup.status('desktop');
  await settled('desktop');
  const failed = await setup.status('desktop');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.message, 'Installing the desktop failed: E: Unable to locate package xfce4');
  assert.match(failed.command, /^sudo apt-get install/);
  // Without retry the failure stands; with it, the install starts over.
  const before = calls.length;
  assert.equal((await setup.status('desktop')).state, 'failed');
  assert.equal(calls.length, before);
  assert.equal((await setup.status('desktop', { retry: true })).state, 'installing');
});

test('the desktop and browser are unsupported off Linux, and an unknown feature is refused', async () => {
  const { setup } = machine({ platform: 'darwin' });
  assert.deepEqual(await setup.status('desktop'), { state: 'unsupported', message: 'The desktop runs on Linux machines.' });
  assert.equal((await setup.status('browser')).state, 'unsupported');
  await assert.rejects(setup.status('printer'), /Unknown feature/);
});

test('the browser uses a pinned or system Chromium before downloading one', async () => {
  const installer = { executable: () => '/home/agent/.canopy/browsers/chrome-headless-shell', status: () => ({ state: 'ready' }), install: async () => assert.fail('no download') };
  assert.equal(await machine({ installer, env: { CANOPY_CHROMIUM_EXECUTABLE: '/opt/chrome' } }).setup.browserExecutable(), '/opt/chrome');
  assert.equal(await machine({ installer, files: ['/usr/bin/google-chrome-stable'] }).setup.browserExecutable(), '/usr/bin/google-chrome-stable');
  assert.equal(await machine({ installer }).setup.browserExecutable(), '/home/agent/.canopy/browsers/chrome-headless-shell');
  assert.equal(await machine().setup.browserExecutable(), null);
});

test('the browser downloads Chromium, installs the libraries it lacks, then is ready', async () => {
  let downloaded = null;
  const installer = {
    executable: () => downloaded,
    status: () => ({ state: downloaded ? 'ready' : 'downloading', received: 40_000_000, total: 90_000_000 }),
    install: async () => { downloaded = '/browsers/chrome-headless-shell'; return downloaded; },
  };
  const { setup, calls, settled } = machine({ installer, ldd: () => '\tlibnss3.so => not found\n\tlibc.so.6 => /lib/libc.so.6\n' });
  const first = await setup.status('browser');
  assert.equal(first.state, 'installing');
  assert.equal(first.message, 'Downloading Chromium for the agent browser (40 of 90 MB)…');
  await settled('browser');
  assert.deepEqual(await setup.status('browser'), { state: 'ready' });
  const deps = calls.find(call => call.includes('install-deps'));
  assert.deepEqual(deps.slice(0, 4), ['sudo', '-n', 'env', 'DEBIAN_FRONTEND=noninteractive']);
  assert.match(deps[5], /playwright-core[/\\]cli\.js$/);
  assert.deepEqual(deps.slice(6), ['install-deps', 'chromium-headless-shell']);
});

test('without sudo the browser still downloads, then shows the command for its libraries', async () => {
  let downloaded = null;
  const installer = { executable: () => downloaded, status: () => ({ state: 'ready' }), install: async () => (downloaded = '/browsers/chrome-headless-shell') };
  const { setup, calls, settled } = machine({ installer, sudo: false, ldd: () => '\tlibnss3.so => not found\n' });
  assert.equal((await setup.status('browser')).state, 'installing');
  await settled('browser');
  const status = await setup.status('browser');
  assert.equal(status.state, 'failed');
  assert.match(status.message, /needs system libraries/);
  assert.match(status.command, /^sudo .+ install-deps chromium-headless-shell$/);
  assert.ok(!calls.some(call => call.includes('install-deps')));
});

test('a processor Chromium isn’t published for is unsupported, not a failed download', async () => {
  const installer = { executable: () => null, status: () => ({ state: 'unsupported' }), install: async () => assert.fail('no download') };
  const status = await machine({ installer }).setup.status('browser');
  assert.equal(status.state, 'unsupported');
  assert.match(status.message, /processor/);
});
