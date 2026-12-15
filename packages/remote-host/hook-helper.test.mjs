import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  candidateHookPaths,
  downloadUrls,
  ensureHookHelper,
  hookAssetName,
  isValidExecutableHeader,
  resolveHookHelper,
  userHookPath,
} from './hook-helper.mjs';

const MACHO_BYTES = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]);
const ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('hookAssetName maps supported macOS and Linux architectures', () => {
  assert.equal(hookAssetName('darwin', 'arm64'), 'canopy-hook-darwin-arm64');
  assert.equal(hookAssetName('darwin', 'x64'), 'canopy-hook-darwin-x64');
  assert.equal(hookAssetName('linux', 'x64'), 'canopy-hook-linux-x64');
  assert.equal(hookAssetName('linux', 'arm64'), 'canopy-hook-linux-arm64');
  assert.equal(hookAssetName('win32', 'x64'), null);
});

test('isValidExecutableHeader validates ELF and Mach-O headers and rejects HTML/garbage', () => {
  assert.equal(isValidExecutableHeader(ELF_BYTES, 'linux'), true);
  assert.equal(isValidExecutableHeader(MACHO_BYTES, 'darwin'), true);
  assert.equal(isValidExecutableHeader(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0]), 'darwin'), true);
  assert.equal(isValidExecutableHeader(Buffer.from('<html>404</html>'), 'darwin'), false);
  assert.equal(isValidExecutableHeader(Buffer.from('<html>404</html>'), 'linux'), false);
  assert.equal(isValidExecutableHeader(MACHO_BYTES, 'linux'), false);
  assert.equal(isValidExecutableHeader(ELF_BYTES, 'darwin'), false);
});

test('candidateHookPaths prioritizes CANOPY_HOOK_BIN, user home, /usr/local/bin, OS paths, then PATH', () => {
  const mac = candidateHookPaths({ home: '/Users/alice', env: { CANOPY_HOOK_BIN: '/custom/canopy-hook' }, searchPath: '/opt/extra/bin', platform: 'darwin' });
  assert.equal(mac[0], '/custom/canopy-hook');
  assert.equal(mac[1], '/Users/alice/.canopy/bin/canopy-hook');
  assert.equal(mac[2], '/usr/local/bin/canopy-hook');
  assert.ok(mac.includes('/Applications/Canopy.app/Contents/MacOS/canopy-hook'));
  assert.ok(mac.includes('/opt/extra/bin/canopy-hook'));

  const linux = candidateHookPaths({ home: '/home/alice', env: {}, searchPath: '/home/alice/.local/bin', platform: 'linux' });
  assert.equal(linux[0], '/home/alice/.canopy/bin/canopy-hook');
  assert.equal(linux[1], '/usr/local/bin/canopy-hook');
  assert.ok(linux.includes('/usr/bin/canopy-hook'));
  assert.ok(linux.includes('/home/alice/.local/bin/canopy-hook'));
});

test('resolveHookHelper finds an executable ~/.canopy/bin/canopy-hook and skips non-executables', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'canopy-hook-resolve-'));
  try {
    const dest = userHookPath(home);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, ELF_BYTES, { mode: 0o600 });
    // Non-executable file must not be returned (unless /usr/local/bin/canopy-hook happens to exist on host).
    const first = await resolveHookHelper({ home, env: {}, searchPath: '', platform: 'linux' });
    assert.notEqual(first, dest);

    await chmod(dest, 0o755);
    assert.equal(await resolveHookHelper({ home, env: {}, searchPath: '', platform: 'linux' }), dest);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureHookHelper stages a macOS app bundle binary into ~/.canopy/bin/canopy-hook', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'canopy-hook-bundle-'));
  try {
    const bundleBin = path.join(home, 'Applications', 'Canopy.app', 'Contents', 'MacOS', 'canopy-hook');
    await mkdir(path.dirname(bundleBin), { recursive: true });
    await writeFile(bundleBin, MACHO_BYTES, { mode: 0o755 });
    const resolved = await ensureHookHelper({
      home,
      env: { CANOPY_HOOK_BIN: bundleBin },
      searchPath: '',
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(resolved, userHookPath(home));
    assert.deepEqual(await readFile(resolved), MACHO_BYTES);
    assert.ok(((await stat(resolved)).mode & 0o111) !== 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureHookHelper downloads, verifies sha256, and installs to ~/.canopy/bin/canopy-hook with latest fallback', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'canopy-hook-dl-'));
  const seen = [];
  try {
    const asset = 'canopy-hook-darwin-arm64';
    const latestUrl = `https://github.com/FluidWorksApp/canopy-ide/releases/latest/download/${asset}`;
    const fakeFetch = async url => {
      seen.push(url);
      if (url === latestUrl) {
        return { ok: true, status: 200, arrayBuffer: async () => MACHO_BYTES };
      }
      if (url === `${latestUrl}.sha256`) {
        return { ok: true, status: 200, text: async () => `${sha256(MACHO_BYTES)}  ${asset}\n` };
      }
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
    };

    const dest = await ensureHookHelper({
      home,
      version: '0.5.30',
      env: {},
      searchPath: '',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: fakeFetch,
      resolve: async () => null,
    });
    assert.equal(dest, userHookPath(home));
    assert.deepEqual(await readFile(dest), MACHO_BYTES);
    assert.ok(seen.some(u => u.includes('/releases/download/v0.5.30/')));
    assert.ok(seen.includes(latestUrl));
    assert.equal((await readFile(path.join(home, '.canopy', 'bin', 'canopy-hook.version'), 'utf8')).trim(), '0.5.30');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureHookHelper rejects checksum mismatches and falls back to existing binary on refresh failure', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'canopy-hook-bad-'));
  try {
    const badFetch = async url => {
      if (url.endsWith('.sha256')) {
        return { ok: true, status: 200, text: async () => `${'0'.repeat(64)}  canopy-hook-linux-x64\n` };
      }
      return { ok: true, status: 200, arrayBuffer: async () => ELF_BYTES };
    };
    await assert.rejects(
      ensureHookHelper({
        home,
        version: '0.5.30',
        env: {},
        searchPath: '',
        platform: 'linux',
        arch: 'x64',
        fetchImpl: badFetch,
        resolve: async () => null,
      }),
      /Checksum mismatch/,
    );

    // Pre-existing ~/.canopy/bin/canopy-hook is preserved if refresh fails offline.
    const existing = userHookPath(home);
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, ELF_BYTES, { mode: 0o755 });
    const kept = await ensureHookHelper({
      home,
      version: '0.5.31',
      env: {},
      searchPath: '',
      platform: 'linux',
      arch: 'x64',
      fetchImpl: async () => { throw Error('offline'); },
      resolve: async () => existing,
      refresh: true,
    });
    assert.equal(kept, existing);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('downloadUrls skips dev placeholder 0.1.0 and always appends latest fallback', () => {
  assert.deepEqual(downloadUrls({ version: '0.1.0', asset: 'canopy-hook-darwin-arm64' }), [
    'https://github.com/FluidWorksApp/canopy-ide/releases/latest/download/canopy-hook-darwin-arm64',
  ]);
  assert.deepEqual(downloadUrls({ version: '0.5.30', asset: 'canopy-hook-darwin-arm64' }), [
    'https://github.com/FluidWorksApp/canopy-ide/releases/download/v0.5.30/canopy-hook-darwin-arm64',
    'https://github.com/FluidWorksApp/canopy-ide/releases/latest/download/canopy-hook-darwin-arm64',
  ]);
});
