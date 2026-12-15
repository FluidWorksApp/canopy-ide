// Locates or provisions the `canopy-hook` helper binary for remote hosts.
//
// In Docker workspace images, `canopy-hook` is baked into /usr/local/bin/canopy-hook.
// On bring-your-own machines (macOS or Linux running `canopy-host`), that path
// usually does not exist: the desktop app installs to ~/.canopy/bin/canopy-hook,
// or on a headless machine `canopy-hook` may not be present at all yet. This
// module resolves existing installations first and, when missing, downloads the
// signed release binary for the current OS/arch into ~/.canopy/bin/canopy-hook.
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HOOK_PATH = '/usr/local/bin/canopy-hook';
const DEFAULT_REPO = 'FluidWorksApp/canopy-ide';
const MAX_HELPER_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export function userHookPath(home = os.homedir()) {
  return path.join(home, '.canopy', 'bin', 'canopy-hook');
}

function versionMarkerPath(home = os.homedir()) {
  return path.join(home, '.canopy', 'bin', 'canopy-hook.version');
}

export function hookAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'canopy-hook-darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'canopy-hook-darwin-x64';
  if (platform === 'linux' && arch === 'x64') return 'canopy-hook-linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'canopy-hook-linux-arm64';
  return null;
}

/** Reject HTML error pages or truncated downloads before installing a binary. */
export function isValidExecutableHeader(bytes, platform = process.platform) {
  if (!bytes || bytes.length < 4) return false;
  if (platform === 'linux') {
    return bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  }
  if (platform === 'darwin') {
    const magic = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    // 64-bit Mach-O (LE/BE) and universal fat binary (BE/LE)
    return magic === 0xcffaedfe || magic === 0xfeedfacf || magic === 0xcafebabe || magic === 0xbebafeca;
  }
  return false;
}

export function candidateHookPaths({
  home = os.homedir(),
  env = process.env,
  searchPath = env?.PATH ?? '',
  platform = process.platform,
} = {}) {
  const candidates = [];
  const add = value => {
    if (typeof value === 'string' && value.trim() && !candidates.includes(value.trim())) {
      candidates.push(value.trim());
    }
  };
  add(env?.CANOPY_HOOK_BIN);
  if (home) add(userHookPath(home));
  add(DEFAULT_HOOK_PATH);
  if (platform === 'darwin') {
    add('/opt/homebrew/bin/canopy-hook');
    add('/Applications/Canopy.app/Contents/MacOS/canopy-hook');
    if (home) add(path.join(home, 'Applications', 'Canopy.app', 'Contents', 'MacOS', 'canopy-hook'));
  } else if (platform === 'linux') {
    add('/usr/bin/canopy-hook');
  }
  for (const dir of String(searchPath ?? '').split(path.delimiter).filter(p => path.isAbsolute(p))) {
    add(path.join(dir, 'canopy-hook'));
  }
  return candidates;
}

async function isExecutableFile(file) {
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Fast local lookup (never touches the network). Returns the first executable
 *  `canopy-hook` path on this machine, or null if none is installed yet. */
export async function resolveHookHelper(options = {}) {
  for (const candidate of candidateHookPaths(options)) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isMacBundleBinary(file) {
  return typeof file === 'string' && /\.app\/Contents\/MacOS\/canopy-hook$/.test(file);
}

async function atomicInstallBytes(dest, bytes) {
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
  const temp = `${dest}.${randomUUID()}.next`;
  try {
    await writeFile(temp, bytes, { mode: 0o755, flag: 'wx' });
    await chmod(temp, 0o755);
    await rename(temp, dest);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function stageFromBundle(bundleBinary, home) {
  const dest = userHookPath(home);
  const temp = `${dest}.${randomUUID()}.next`;
  try {
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
    await copyFile(bundleBinary, temp);
    await chmod(temp, 0o755);
    await rename(temp, dest);
    return dest;
  } catch {
    await unlink(temp).catch(() => {});
    return bundleBinary;
  }
}

export function downloadUrls({ version, asset, repo = DEFAULT_REPO }) {
  const urls = [];
  if (typeof version === 'string' && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version) && version !== '0.1.0') {
    urls.push(`https://github.com/${repo}/releases/download/v${version}/${asset}`);
  }
  urls.push(`https://github.com/${repo}/releases/latest/download/${asset}`);
  return urls;
}

async function readOwnVersion() {
  try {
    const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

async function downloadAndVerify(url, { platform, fetchImpl }) {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw Error(`HTTP ${response.status} from ${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_HELPER_BYTES) {
    throw Error(`Unexpected canopy-hook size (${buffer.length} bytes) from ${url}`);
  }
  if (!isValidExecutableHeader(buffer, platform)) {
    throw Error(`Downloaded canopy-hook from ${url} is not a valid ${platform} executable`);
  }
  // Verify sha256 when a checksum asset sits beside the binary.
  try {
    const shaResp = await fetchImpl(`${url}.sha256`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });
    if (shaResp.ok) {
      const text = (await shaResp.text()).trim();
      const match = /^([a-f0-9]{64})\s+\S+$/i.exec(text);
      if (!match) throw Error(`Malformed checksum file at ${url}.sha256`);
      const actual = createHash('sha256').update(buffer).digest('hex');
      if (actual !== match[1].toLowerCase()) {
        throw Error(`Checksum mismatch for ${url}: expected ${match[1].toLowerCase()}, got ${actual}`);
      }
    }
  } catch (error) {
    if (/Checksum mismatch|Malformed checksum/.test(String(error?.message ?? error))) throw error;
  }
  return buffer;
}

/** Resolve an existing `canopy-hook`, stage it from Canopy.app if present, or
 *  download the release binary into ~/.canopy/bin/canopy-hook. */
export async function ensureHookHelper({
  home = os.homedir(),
  version = null,
  env = process.env,
  searchPath = env?.PATH ?? '',
  platform = process.platform,
  arch = process.arch,
  fetchImpl = fetch,
  repo = DEFAULT_REPO,
  refresh = false,
  resolve = resolveHookHelper,
} = {}) {
  const targetVersion = version ?? await readOwnVersion();
  const existing = await resolve({ home, env, searchPath, platform });
  if (existing) {
    if (isMacBundleBinary(existing)) return stageFromBundle(existing, home);
    const dest = userHookPath(home);
    if (!refresh || existing !== dest) return existing;
    if (targetVersion) {
      const installedVersion = await readFile(versionMarkerPath(home), 'utf8').then(s => s.trim(), () => null);
      if (installedVersion === targetVersion) return existing;
    }
  }

  const asset = hookAssetName(platform, arch);
  if (!asset) {
    if (existing) return existing;
    throw Error(`No prebuilt canopy-hook binary is available for ${platform}/${arch}. Set CANOPY_HOOK_BIN or install the Canopy app on this machine.`);
  }

  const urls = downloadUrls({ version: targetVersion, asset, repo });
  let lastError = null;
  for (const url of urls) {
    try {
      const bytes = await downloadAndVerify(url, { platform, fetchImpl });
      const dest = userHookPath(home);
      await atomicInstallBytes(dest, bytes);
      if (targetVersion) {
        await writeFile(versionMarkerPath(home), `${targetVersion}\n`, { mode: 0o644 }).catch(() => {});
      }
      return dest;
    } catch (error) {
      lastError = error;
    }
  }

  if (existing) return existing;
  const reason = String(lastError?.message ?? lastError ?? 'download failed');
  throw Error(
    `canopy-hook is not installed at ${userHookPath(home)} and could not be downloaded (${reason}). ` +
    `Install the Canopy desktop app on this machine or set CANOPY_HOOK_BIN to an executable canopy-hook binary.`,
  );
}
