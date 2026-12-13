// T3 Connect-style multi-route failover (LAN -> Tailscale -> SSH -> Tunnel),
// host identity verification via `/.well-known/canopy/host`, and one-time
// pairing code redemption.
import { remoteEndpoint, type RemoteWorkspace } from './client';

export interface HostIdentity {
  hostId: string | null;
  hostName: string | null;
  hostVersion: string | null;
  platform: string | null;
  routes: string[];
  pairingSupported: boolean;
}

export type ConnectInput =
  | { kind: 'token'; endpoint: string; token: string }
  | { kind: 'pair'; endpoint: string; code: string };

/** Parse either a static `#token=<secret>` link or a one-time `#pair=<XXXX-XXXX>` link. */
export function parseConnectInput(value: string): ConnectInput {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("This isn't a canopy-host link. Paste a #token=… or #pair=… link.");
  }
  const params = new URLSearchParams(url.hash.slice(1));
  const token = params.get('token') ?? '';
  const pair = params.get('pair') ?? '';
  const endpoint = remoteEndpoint(url.origin);
  if (pair && /^[A-Za-z0-9-]{6,16}$/.test(pair)) {
    return { kind: 'pair', endpoint, code: pair };
  }
  if (token.length >= 16) {
    return { kind: 'token', endpoint, token };
  }
  throw new Error("This isn't a canopy-host link. Paste a #token=… or #pair=… link.");
}

function routePriority(endpoint: string): number {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 99;
  }
  const host = url.hostname.toLowerCase();
  // 0: Direct private LAN (lowest latency)
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return 0;
  // 1: Direct Tailscale (encrypted WireGuard mesh)
  if (host.endsWith('.ts.net') || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 1;
  // 2: Loopback / SSH tunnel
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return 2;
  // 3: HTTPS tunnel / public relay fallback
  return 3;
}

/** Deduplicate and order routes by preference: LAN -> Tailscale -> Loopback -> HTTPS tunnel. */
export function rankRoutes(routes: string[]): string[] {
  const valid: string[] = [];
  for (const raw of routes) {
    try {
      const normalized = remoteEndpoint(raw);
      if (!valid.includes(normalized)) valid.push(normalized);
    } catch {
      // Ignore invalid or non-private HTTP routes.
    }
  }
  return valid.sort((a, b) => routePriority(a) - routePriority(b));
}

export async function probeHostIdentity(
  endpoint: string,
  {
    fetchImpl = fetch,
    timeoutMs = 2500,
  }: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<HostIdentity | null> {
  try {
    const normalized = remoteEndpoint(endpoint);
    const res = await fetchImpl(`${normalized}/.well-known/canopy/host`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<HostIdentity>;
    return {
      hostId: typeof data.hostId === 'string' ? data.hostId : null,
      hostName: typeof data.hostName === 'string' ? data.hostName : null,
      hostVersion: typeof data.hostVersion === 'string' ? data.hostVersion : null,
      platform: typeof data.platform === 'string' ? data.platform : null,
      routes: Array.isArray(data.routes)
        ? data.routes.filter((r): r is string => typeof r === 'string')
        : [],
      pairingSupported: data.pairingSupported === true,
    };
  } catch {
    return null;
  }
}

/** Probe candidate routes in priority order and pick the highest-priority healthy
 *  route whose verified `hostId` matches `expectedHostId` (when known). */
export async function resolveBestRoute(
  routes: string[],
  {
    expectedHostId,
    fetchImpl = fetch,
    timeoutMs = 2500,
  }: { expectedHostId?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ endpoint: string; identity: HostIdentity } | null> {
  const ranked = rankRoutes(routes);
  if (!ranked.length) return null;
  const results = await Promise.all(
    ranked.map(async (endpoint) => ({
      endpoint,
      identity: await probeHostIdentity(endpoint, { fetchImpl, timeoutMs }),
    })),
  );
  for (const candidate of results) {
    if (!candidate.identity) continue;
    if (expectedHostId && candidate.identity.hostId && candidate.identity.hostId !== expectedHostId) {
      continue;
    }
    return { endpoint: candidate.endpoint, identity: candidate.identity };
  }
  return null;
}

export async function redeemPairingLink(
  endpoint: string,
  code: string,
  label = 'Canopy desktop',
  fetchImpl: typeof fetch = fetch,
): Promise<{
  endpoint: string;
  token: string;
  principalId: string;
  hostId: string | null;
  hostName: string | null;
  routes: string[];
  workspaces: RemoteWorkspace[];
}> {
  const normalized = remoteEndpoint(endpoint);
  const res = await fetchImpl(`${normalized}/v1/pair/redeem`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, label }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof body.error === 'string' ? body.error : `Pairing failed (${res.status})`);
  }
  if (typeof body.token !== 'string' || body.token.length < 16) {
    throw new Error('Host returned an invalid session token.');
  }
  return {
    endpoint: normalized,
    token: body.token,
    principalId: String(body.principalId ?? ''),
    hostId: typeof body.hostId === 'string' ? body.hostId : null,
    hostName: typeof body.hostName === 'string' ? body.hostName : null,
    routes: Array.isArray(body.routes)
      ? rankRoutes(body.routes.filter((r): r is string => typeof r === 'string'))
      : [normalized],
    workspaces: Array.isArray(body.workspaces) ? (body.workspaces as RemoteWorkspace[]) : [],
  };
}
