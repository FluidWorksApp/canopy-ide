// T3 Connect-style one-time short pairing codes, scoped device sessions,
// private-LAN filtering, and multi-route host identity discovery for canopy-host.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { digest, validateConfig } from './policy.mjs';

export const PAIRING_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_CODES = 16;
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX_ATTEMPTS = 10;
// Excludes visually ambiguous characters (0/O, 1/I/L).
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export function normalizePairingCode(raw) {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatPairingCode(raw) {
  const clean = normalizePairingCode(raw);
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

export function generatePairingCode() {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** True for loopback, RFC1918 LAN, and Tailscale CGNAT (100.64.0.0/10) peers. */
export function isPrivateIp(rawIp) {
  const ip = String(rawIp ?? '').replace(/^::ffff:/i, '');
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** Non-loopback private LAN IPv4 addresses on this machine (excludes Tailscale CGNAT). */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const ip = entry.address;
      if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip) && !out.includes(ip)) {
        out.push(ip);
      }
    }
  }
  return out;
}

export function advertisedRoutes({ port = 8787, tailnetName = null, lan = [], httpsEndpoint = null } = {}) {
  const routes = [];
  for (const ip of lan) routes.push(`http://${ip}:${port}`);
  if (tailnetName) {
    routes.push(`http://${tailnetName}:${port}`);
  }
  if (httpsEndpoint) routes.push(httpsEndpoint);
  routes.push(`http://127.0.0.1:${port}`);
  return [...new Set(routes)];
}

async function atomicWriteJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
}

export class PairingManager {
  constructor({ pairingFile, configPath, config, hostId, hostName = os.hostname(), now = Date.now }) {
    this.pairingFile = pairingFile;
    this.configPath = configPath;
    this.config = config;
    this.hostId = hostId;
    this.hostName = hostName;
    this.now = now;
    this.attempts = new Map();
  }

  async readCodes() {
    let raw = [];
    try { raw = JSON.parse(await readFile(this.pairingFile, 'utf8')); } catch { return []; }
    if (!Array.isArray(raw)) return [];
    const t = this.now();
    return raw.filter(entry => entry && typeof entry.codeSha256 === 'string' && Number.isFinite(entry.expiresAt) && entry.expiresAt > t);
  }

  async createCode({ ttlMs = PAIRING_TTL_MS } = {}) {
    const code = generatePairingCode();
    const expiresAt = this.now() + Math.max(60_000, Math.min(ttlMs, 60 * 60_000));
    const existing = await this.readCodes();
    const next = [...existing.slice(-(MAX_ACTIVE_CODES - 1)), { codeSha256: digest(normalizePairingCode(code)), expiresAt }];
    await atomicWriteJson(this.pairingFile, next);
    return { code, expiresAt };
  }

  checkRateLimit(peerIp) {
    const key = String(peerIp || 'local');
    const t = this.now();
    const recent = (this.attempts.get(key) ?? []).filter(at => t - at < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX_ATTEMPTS) {
      throw Object.assign(new Error('Too many pairing attempts. Try again in a few minutes.'), { status: 429 });
    }
    recent.push(t);
    this.attempts.set(key, recent);
  }

  async redeem(rawCode, { label = 'Canopy desktop', peerIp = '127.0.0.1' } = {}) {
    this.checkRateLimit(peerIp);
    const normalized = normalizePairingCode(rawCode);
    if (normalized.length < 6) {
      throw Object.assign(new Error('Invalid pairing code.'), { status: 400 });
    }
    const hash = digest(normalized);
    const codes = await this.readCodes();
    const idx = codes.findIndex(entry => entry.codeSha256 === hash);
    if (idx < 0) {
      throw Object.assign(new Error('Pairing code is invalid or expired. Run `npx -y canopy-host@latest pair` on the host.'), { status: 401 });
    }
    // Single-use: remove immediately before minting.
    const remaining = [...codes.slice(0, idx), ...codes.slice(idx + 1)];
    await atomicWriteJson(this.pairingFile, remaining);

    const token = randomBytes(32).toString('base64url');
    const principalId = `device-${randomBytes(4).toString('hex')}`;
    const workspaceIds = this.config.workspaces.map(w => w.id);
    const cleanLabel = String(label ?? 'Canopy desktop').trim().slice(0, 64) || 'Canopy desktop';
    const principal = {
      id: principalId,
      tokenSha256: digest(token),
      scope: 'drive',
      workspaces: workspaceIds,
      label: cleanLabel,
      createdAt: new Date(this.now()).toISOString(),
    };
    const nextConfig = {
      ...this.config,
      principals: [...this.config.principals, principal],
    };
    validateConfig(nextConfig);
    if (this.configPath) {
      await atomicWriteJson(this.configPath, nextConfig);
    }
    this.config.principals.push(principal);
    return {
      token,
      principalId,
      hostId: this.hostId,
      hostName: this.hostName,
      workspaces: this.config.workspaces.map(w => ({ id: w.id, name: w.name ?? w.id, ...(w.root ? { root: w.root } : {}) })),
    };
  }

  listSessions() {
    return this.config.principals.map(p => ({
      id: p.id,
      scope: p.scope,
      label: p.label ?? (p.id === 'owner' ? 'Primary owner token' : p.id),
      createdAt: p.createdAt ?? null,
      workspaces: [...p.workspaces],
    }));
  }

  async revoke(principalId) {
    const id = String(principalId ?? '').trim();
    if (!id || id === 'owner') {
      throw new Error('Cannot revoke the primary owner token. Specify a paired device id from `canopy-host sessions`.');
    }
    const idx = this.config.principals.findIndex(p => p.id === id);
    if (idx < 0) throw new Error(`No paired session found with id "${id}".`);
    const nextPrincipals = this.config.principals.filter(p => p.id !== id);
    const nextConfig = { ...this.config, principals: nextPrincipals };
    validateConfig(nextConfig);
    if (this.configPath) {
      await atomicWriteJson(this.configPath, nextConfig);
    }
    this.config.principals.splice(idx, 1);
    return { revoked: id };
  }
}
