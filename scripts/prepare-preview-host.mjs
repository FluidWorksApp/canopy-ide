// Stages the preview browser host (packages/remote-host/preview-host.mjs and
// its transitive local imports, data files, and two runtime dependencies) into
// src-tauri/preview-host, which tauri.conf.json bundles as a resource.
// src-tauri/src/preview_host.rs runs it with the user's Node.
import { realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(root, 'packages/remote-host');
const defaultTarget = resolve(root, 'src-tauri/preview-host');
const ENTRY = 'preview-host.mjs';
const DATA_FILES = ['browser-pins.json'];
const DEPENDENCIES = ['playwright-core', 'ws'];

const IMPORT_RE =
  /(?:^|[^\w$])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/gm;
const LOCAL_DATA_URL_RE =
  /new\s+URL\(\s*['"](\.[^'"]+\.json)['"]\s*,\s*import\.meta\.url\s*\)/g;

/**
 * Walks the transitive closure of local relative ESM imports and JSON URL
 * assets starting at `entry` inside `sourceDir`. Automatically picks up new
 * helper modules (such as `paths.mjs`) so the bundled resource can never ship
 * with a missing module.
 */
export async function collectPreviewHostFiles(sourceDir = source, entry = ENTRY) {
  const collected = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (collected.has(rel)) continue;
    collected.add(rel);
    if (!rel.endsWith('.mjs') && !rel.endsWith('.js')) continue;
    const text = await readFile(resolve(sourceDir, rel), 'utf8');
    // Strip block and single-line comments so JSDoc `import(...)` annotations
    // do not pull unrelated modules in.
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    const dir = posix.dirname(rel);
    for (const match of stripped.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      const next = posix.normalize(dir === '.' ? spec : posix.join(dir, spec));
      if (next.startsWith('..')) {
        throw new Error(`preview-host import escapes packages/remote-host: ${spec} (from ${rel})`);
      }
      if (!collected.has(next)) queue.push(next);
    }
    for (const match of stripped.matchAll(LOCAL_DATA_URL_RE)) {
      const spec = match[1];
      if (!spec) continue;
      const next = posix.normalize(dir === '.' ? spec : posix.join(dir, spec));
      if (!next.startsWith('..') && !collected.has(next)) collected.add(next);
    }
  }
  for (const data of DATA_FILES) collected.add(data);
  return [...collected].sort();
}

export const PREVIEW_HOST_FILES = await collectPreviewHostFiles();

export async function stagePreviewHost({
  sourceDir = source,
  targetDir = defaultTarget,
  pickerPath = resolve(root, 'src-tauri/src/preview_picker.js'),
} = {}) {
  const files = await collectPreviewHostFiles(sourceDir);
  const require = createRequire(resolve(sourceDir, 'package.json'));
  await mkdir(targetDir, { recursive: true });
  for (const entry of await readdir(targetDir)) {
    if (entry === '.gitkeep') continue;
    await rm(resolve(targetDir, entry), { recursive: true, force: true });
  }
  await mkdir(resolve(targetDir, 'node_modules'), { recursive: true });
  for (const file of files) {
    const dest = resolve(targetDir, file);
    await mkdir(dirname(dest), { recursive: true });
    await cp(resolve(sourceDir, file), dest);
  }
  await cp(pickerPath, resolve(targetDir, 'preview_picker.js'));
  await writeFile(
    resolve(targetDir, 'package.json'),
    `${JSON.stringify({ name: 'canopy-preview-host', private: true, type: 'module' }, null, 2)}\n`,
  );
  for (const dependency of DEPENDENCIES) {
    await cp(
      dirname(require.resolve(`${dependency}/package.json`)),
      resolve(targetDir, 'node_modules', dependency),
      { recursive: true },
    );
  }
  return files;
}

const isEntry = () => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isEntry()) {
  const files = await stagePreviewHost();
  console.log(`Preview browser host staged (${files.length} files).`);
}
