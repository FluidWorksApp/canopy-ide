import { describe, expect, it, vi } from 'vitest';
import {
  parseConnectInput,
  rankRoutes,
  redeemPairingLink,
  resolveBestRoute,
} from './multiRoute';

describe('multiRoute & pairing', () => {
  it('parses both #token and #pair links and rejects junk', () => {
    expect(
      parseConnectInput('http://box.tail1234.ts.net:8787/connect#pair=ABCD-EFGH'),
    ).toEqual({
      kind: 'pair',
      endpoint: 'http://box.tail1234.ts.net:8787',
      code: 'ABCD-EFGH',
    });
    const sampleToken = 't'.repeat(24);
    expect(
      parseConnectInput(`http://192.168.1.40:8787/connect#token=${sampleToken}`),
    ).toEqual({
      kind: 'token',
      endpoint: 'http://192.168.1.40:8787',
      token: sampleToken,
    });
    expect(() => parseConnectInput('http://public.example.com:8787/connect#pair=ABCD-EFGH')).toThrow();
  });

  it('ranks routes LAN -> Tailscale -> Loopback -> HTTPS tunnel', () => {
    const ranked = rankRoutes([
      'https://tunnel.example.dev',
      'http://127.0.0.1:8787',
      'http://mac-mini.tail.ts.net:8787',
      'http://192.168.1.40:8787',
      'http://public-plain.example.com:8787', // dropped
    ]);
    expect(ranked).toEqual([
      'http://192.168.1.40:8787',
      'http://mac-mini.tail.ts.net:8787',
      'http://127.0.0.1:8787',
      'https://tunnel.example.dev',
    ]);
  });

  it('fails over from unreachable LAN to Tailscale and verifies hostId', async () => {
    const fakeFetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.startsWith('http://192.168.1.40:8787')) {
        throw new Error('EHOSTUNREACH');
      }
      if (href.startsWith('http://mac-mini.tail.ts.net:8787')) {
        return new Response(
          JSON.stringify({
            hostId: 'work-abc1',
            hostName: 'mac-mini',
            hostVersion: '0.5.29',
            platform: 'darwin',
            routes: ['http://192.168.1.40:8787', 'http://mac-mini.tail.ts.net:8787'],
            pairingSupported: true,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ hostId: 'wrong-host' }), { status: 200 });
    }) as unknown as typeof fetch;

    const best = await resolveBestRoute(
      ['https://tunnel.example.dev', 'http://192.168.1.40:8787', 'http://mac-mini.tail.ts.net:8787'],
      { expectedHostId: 'work-abc1', fetchImpl: fakeFetch },
    );
    expect(best?.endpoint).toBe('http://mac-mini.tail.ts.net:8787');
    expect(best?.identity.hostId).toBe('work-abc1');
  });

  it('redeems a one-time pairing code for a scoped token', async () => {
    const mintedToken = 'm'.repeat(32);
    const fakeFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          token: mintedToken,
          principalId: 'device-aaaaaaaa',
          hostId: 'work-abc1',
          hostName: 'mac-mini',
          routes: ['http://192.168.1.40:8787', 'http://mac-mini.tail.ts.net:8787'],
          workspaces: [{ id: 'work-abc1', name: 'work' }],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const result = await redeemPairingLink(
      'http://mac-mini.tail.ts.net:8787',
      'ABCD-EFGH',
      'Shoaib MacBook',
      fakeFetch,
    );
    expect(result.token).toBe(mintedToken);
    expect(result.principalId).toBe('device-aaaaaaaa');
    expect(result.routes[0]).toBe('http://192.168.1.40:8787');
  });
});
