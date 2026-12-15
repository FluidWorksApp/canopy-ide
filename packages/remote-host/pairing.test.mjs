import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PairingManager, isPrivateIp, advertisedRoutes } from './pairing.mjs';
import { createGateway } from './gateway.mjs';
import { digest } from './policy.mjs';

function makeConfig() {
  return {
    workspaces: [{ id: 'work-abc1', name: 'work', root: '/tmp/work', memoryMiB: 512, cpus: 1, accounts: [] }],
    principals: [{ id: 'owner', tokenSha256: digest('x'.repeat(32)), scope: 'drive', workspaces: ['work-abc1'] }],
  };
}

test('private IP filter accepts loopback, RFC1918 LAN, and Tailscale CGNAT, and rejects public IPs', () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:192.168.1.25'), true);
  assert.equal(isPrivateIp('10.0.0.4'), true);
  assert.equal(isPrivateIp('172.16.4.2'), true);
  assert.equal(isPrivateIp('100.64.12.9'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('172.32.0.1'), false);
  assert.equal(isPrivateIp('100.128.0.1'), false);
});

test('PairingManager creates single-use codes, mints scoped sessions, lists and revokes them', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'canopy-pair-'));
  try {
    const configPath = path.join(dir, 'host.json');
    const pairingFile = path.join(dir, 'pairing-codes.json');
    const config = makeConfig();
    await writeFile(configPath, JSON.stringify(config, null, 2));
    const manager = new PairingManager({ pairingFile, configPath, config, hostId: 'work-abc1', hostName: 'mac-mini' });

    const { code } = await manager.createCode();
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const redeemed = await manager.redeem(code.toLowerCase().replace('-', ''), { label: 'MacBook Pro' });
    assert.equal(redeemed.hostId, 'work-abc1');
    assert.equal(redeemed.hostName, 'mac-mini');
    assert.match(redeemed.principalId, /^device-[a-f0-9]{8}$/);
    assert.ok(redeemed.token.length >= 32);

    // Code is single-use: second attempt fails.
    await assert.rejects(manager.redeem(code), /invalid or expired/i);

    const persisted = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(persisted.principals.length, 2);
    assert.equal(persisted.principals[1].label, 'MacBook Pro');
    assert.equal(persisted.principals[1].tokenSha256, digest(redeemed.token));

    const sessions = manager.listSessions();
    assert.equal(sessions.length, 2);

    await manager.revoke(redeemed.principalId);
    assert.equal(manager.listSessions().length, 1);
    await assert.rejects(manager.revoke('owner'), /Cannot revoke/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('gateway exposes /.well-known/canopy/host, /v1/pair/redeem, and /v1/preview/tunnel/:port', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'canopy-gw-pair-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'host.json');
  const pairingFile = path.join(dir, 'pairing-codes.json');
  const config = makeConfig();
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const pairing = new PairingManager({ pairingFile, configPath, config, hostId: 'work-abc1', hostName: 'dev-box' });
  const routes = advertisedRoutes({ port: 8787, tailnetName: 'dev-box.tail.ts.net', lan: ['192.168.1.50'] });

  // Local dev server on loopback to test /v1/preview/tunnel/:port
  const devApp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`hello:${req.url}`);
  });
  await new Promise(resolve => devApp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => devApp.close(resolve)));
  const devPort = devApp.address().port;

  const gw = createGateway({ config, workspaces: { open() {} }, hostId: 'work-abc1', hostName: 'dev-box', hostVersion: '0.5.29', routes, pairing });
  await new Promise(resolve => gw.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => gw.close(resolve)));
  const base = `http://127.0.0.1:${gw.address().port}`;

  // 1. Unauthenticated discovery
  const wellKnown = await fetch(`${base}/.well-known/canopy/host`).then(r => r.json());
  assert.equal(wellKnown.hostId, 'work-abc1');
  assert.equal(wellKnown.pairingSupported, true);
  assert.deepEqual(wellKnown.routes, routes);

  // 2. Redeem pairing code and authenticate with the minted token
  const { code } = await pairing.createCode();
  const redeemed = await fetch(`${base}/v1/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, label: 'Test Mac' }),
  }).then(r => r.json());
  assert.ok(redeemed.token);

  const wsList = await fetch(`${base}/v1/workspaces`, {
    headers: { authorization: `Bearer ${redeemed.token}` },
  }).then(r => r.json());
  assert.equal(wsList.principal, redeemed.principalId);
  assert.equal(wsList.hostId, 'work-abc1');

  // 3. Authenticated preview tunnel reaches loopback dev server
  const tunneled = await fetch(`${base}/v1/preview/tunnel/${devPort}/app?x=1`, {
    headers: { authorization: `Bearer ${redeemed.token}` },
  });
  assert.equal(tunneled.status, 200);
  assert.equal(await tunneled.text(), 'hello:/app?x=1');
});
