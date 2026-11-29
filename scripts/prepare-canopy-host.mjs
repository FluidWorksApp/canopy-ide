// Packs canopy-host at the app's own version into src-tauri/canopy-host, which
// tauri.conf.json bundles as a resource. When the app connects to one of your
// own machines whose host is older, it uploads this package and the machine
// installs it (packages/remote-host/host-self-update.mjs), so updating the app
// updates every machine it connects to.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(root, 'src-tauri/canopy-host');
const { version } = JSON.parse(await readFile(resolve(root, 'src-tauri/tauri.conf.json'), 'utf8'));

const work = await mkdtemp(join(os.tmpdir(), 'canopy-host-pack-'));
try {
  const folder = join(work, 'package');
  execFileSync(process.execPath, [resolve(root, 'packages/remote-host/pack-canopy-host.mjs'), folder, version], { stdio: 'inherit' });
  // Packed straight into the target: a rename from the temporary folder fails
  // across drives (Windows runners keep it on another one).
  await mkdir(target, { recursive: true });
  for (const name of await readdir(target)) if (name !== '.gitkeep') await rm(join(target, name), { force: true });
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', folder, '--pack-destination', target, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  const packed = (await readdir(target)).find(name => name.endsWith('.tgz'));
  if (!packed) throw Error('npm pack wrote no package');
  await rename(join(target, packed), join(target, 'canopy-host.tgz'));
  const bytes = await readFile(join(target, 'canopy-host.tgz'));
  await writeFile(join(target, 'canopy-host.json'), `${JSON.stringify({ version, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })}\n`);
  console.log(`canopy-host ${version} packed for the app (${Math.round(bytes.length / 1024)} KB).`);
} finally {
  await rm(work, { recursive: true, force: true });
}
