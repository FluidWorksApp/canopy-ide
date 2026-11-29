import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, readUpdateStatus, selfUpdate, unitPort, updatePaths } from './host-self-update.mjs';

const exists = async file => { try { await access(file); return true; } catch { return false; } };

test('compareVersions orders releases numerically, and a prerelease before its release', () => {
  assert.equal(compareVersions('0.5.24', '0.1.2'), 1);
  assert.equal(compareVersions('0.5.9', '0.5.10'), -1);
  assert.equal(compareVersions('0.5.24', '0.5.24'), 0);
  assert.equal(compareVersions('0.0.0-stage', '0.0.0'), -1);
  assert.equal(compareVersions(null, '0.1.0'), -1);
});

test('unitPort reads the port an installed unit serves on', () => {
  assert.equal(unitPort('[Service]\nEnvironment=PORT=9911 CANOPY_SERVICE_ADMIN_SOCKET=off\n'), 9911);
  assert.equal(unitPort(null), null);
});

/** A home with an installed host, a fake npm and a fake systemctl. */
async function machine({ installed = '0.1.2', starts = true, npmFails = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'host-update-'));
  const p = updatePaths(home);
  const put = async (root, version) => {
    await mkdir(path.join(root, 'node_modules', 'canopy-host'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'canopy-host', 'package.json'), JSON.stringify({ name: 'canopy-host', version }));
    await writeFile(p.script(root), '// host');
  };
  if (installed) await put(p.app, installed);
  await mkdir(path.dirname(p.unit), { recursive: true });
  await writeFile(p.unit, '[Service]\nExecStart=/usr/bin/node old serve\nEnvironment=PORT=8790\n');
  const from = path.join(home, 'canopy-host-0.5.24.tgz');
  await writeFile(from, 'tgz');
  const calls = [];
  const run = async (command, args) => {
    calls.push([path.basename(command), ...args].join(' '));
    if (path.basename(command) === 'npm') {
      if (npmFails) throw Object.assign(Error('npm failed'), { stderr: 'npm ERR! network' });
      await put(args[args.indexOf('--prefix') + 1], '0.5.24');
    }
    if (args.includes('is-active')) return { stdout: starts ? 'active\n' : 'activating\n' };
    return { stdout: '' };
  };
  const options = {
    from, version: '0.5.24', home, node: '/usr/bin/node', run, log: () => {}, settleMs: 0, now: () => 1000, defaultPort: 8787,
    serviceUnit: ({ script, port }) => `[Service]\nExecStart=/usr/bin/node ${script} serve\nEnvironment=PORT=${port}\n`,
    listening: async () => starts,
  };
  return { home, p, from, calls, options };
}

test('installs the new host beside the old one, swaps, and restarts onto it', async () => {
  const m = await machine();
  const result = await selfUpdate(m.options);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(await readFile(path.join(m.p.app, 'node_modules/canopy-host/package.json'), 'utf8')).version, '0.5.24');
  assert.equal(await exists(m.p.previous), false);
  assert.equal(await exists(m.from), false);
  // The unit points at the new tree and keeps the port it had.
  const unit = await readFile(m.p.unit, 'utf8');
  assert.match(unit, /app\/node_modules\/canopy-host\/canopy-host\.mjs serve/);
  assert.match(unit, /PORT=8790/);
  assert.deepEqual(m.calls.filter(c => c.startsWith('systemctl')), ['systemctl --user daemon-reload', 'systemctl --user restart canopy-host', 'systemctl --user is-active canopy-host']);
  assert.deepEqual(await readUpdateStatus(m.home), { version: '0.5.24', ok: true, at: 1000 });
});

test('puts the previous host and unit back when the new one does not start', async () => {
  const m = await machine({ starts: false });
  const before = await readFile(m.p.unit, 'utf8');
  const result = await selfUpdate(m.options);
  assert.equal(result.ok, false);
  assert.equal(JSON.parse(await readFile(path.join(m.p.app, 'node_modules/canopy-host/package.json'), 'utf8')).version, '0.1.2');
  assert.equal(await readFile(m.p.unit, 'utf8'), before);
  assert.equal(m.calls.filter(c => c === 'systemctl --user restart canopy-host').length, 2);
  assert.equal((await readUpdateStatus(m.home)).ok, false);
});

test('a failed install leaves the running host alone', async () => {
  const m = await machine({ npmFails: true });
  const result = await selfUpdate(m.options);
  assert.equal(result.ok, false);
  assert.match(result.error, /network/);
  assert.equal(m.calls.some(c => c.startsWith('systemctl')), false);
  assert.equal(await exists(m.p.next), false);
  assert.equal(JSON.parse(await readFile(path.join(m.p.app, 'node_modules/canopy-host/package.json'), 'utf8')).version, '0.1.2');
});

test('never installs an older or equal version', async () => {
  const m = await machine({ installed: '0.5.24' });
  const result = await selfUpdate(m.options);
  assert.equal(result.skipped, true);
  assert.equal(m.calls.length, 0);
});

test('installs where nothing was installed by up before (a checkout or npx copy)', async () => {
  const m = await machine({ installed: null });
  const result = await selfUpdate(m.options);
  assert.equal(result.ok, true);
  assert.equal(await exists(m.p.script(m.p.app)), true);
});

test('puts the previous host back when writing the new unit fails', async () => {
  const m = await machine();
  const result = await selfUpdate({ ...m.options, serviceUnit: () => { throw Error('disk full'); } });
  assert.equal(result.ok, false);
  assert.match(result.error, /disk full/);
  assert.equal(JSON.parse(await readFile(path.join(m.p.app, 'node_modules/canopy-host/package.json'), 'utf8')).version, '0.1.2');
  assert.equal(await exists(m.p.previous), false);
  assert.equal(await exists(m.p.next), false);
});
