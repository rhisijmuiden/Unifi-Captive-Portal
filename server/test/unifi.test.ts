import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://unused@localhost/unused';
process.env.APP_SECRET ??= 'test-secret-test-secret';

// A tiny stand-in for the UniFi Network Integration API, reached through the Site Manager path
const calls: { method: string; url: string; key: string; body: unknown }[] = [];
const clients = Array.from({ length: 250 }, (_, i) => ({ id: `client-${i}`, macAddress: `aa:bb:cc:00:${(i >> 8).toString(16).padStart(2, '0')}:${(i & 255).toString(16).padStart(2, '0')}` }));

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const raw = await readBody(req);
  calls.push({ method: req.method!, url: req.url!, key: String(req.headers['x-api-key']), body: raw ? JSON.parse(raw) : null });
  const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  // A Fabric key: 150 consoles over two pages
  if (req.headers['x-api-key'] === 'fabric-key-123' && url.pathname === '/v1/hosts') {
    const token = url.searchParams.get('nextToken');
    const ids = token === 'page-2' ? [100, 150] : [0, 100];
    const data = Array.from({ length: ids[1] - ids[0] }, (_, i) => ({ id: `fabric-host-${ids[0] + i}`, type: 'console', reportedState: { name: `Site ${ids[0] + i}` } }));
    return send(200, { data, nextToken: token === 'page-2' ? null : 'page-2' });
  }
  // A key of an invited admin, refused for consoles it does not own
  if (req.headers['x-api-key'] === 'invited-key-123') return send(403, { message: 'user is not the owner of this host' });
  if (req.headers['x-api-key'] !== 'good-key-123') return send(401, { message: 'unauthorized' });
  if (url.pathname === '/v1/hosts') return send(200, { data: [{ id: 'host-1', type: 'console', reportedState: { name: 'UDM Pro', hardware: { name: 'UniFi Dream Machine Pro' }, version: '4.3.6' } }] });
  const base = '/v1/connector/consoles/host-1/proxy/network/integration/v1';
  const page = <T>(items: T[]) => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 25);
    const data = items.slice(offset, offset + limit);
    return { offset, limit, count: data.length, totalCount: items.length, data };
  };
  if (url.pathname === `${base}/sites`) return send(200, page([{ id: 'site-uuid', internalReference: 'default', name: 'Default' }]));
  if (url.pathname === `${base}/sites/site-uuid/clients`) {
    // Behaves like an older version without filter support
    if (url.searchParams.has('filter')) return send(400, { message: 'unknown parameter filter' });
    return send(200, page(clients));
  }
  if (url.pathname === `${base}/sites/site-uuid/clients/client-249/actions` && req.method === 'POST') return send(200, { action: 'AUTHORIZE_GUEST_ACCESS' });
  return send(404, { message: 'not found' });
});

let unifi: typeof import('../src/services/unifi.js');
let target: import('../src/services/unifi.js').ConsoleTarget;

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.UNIFI_SITE_MANAGER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  unifi = await import('../src/services/unifi.js');
  target = { connection: 'site_manager', hostId: 'host-1', baseUrl: null, verifyTls: true, apiKey: 'good-key-123' };
});
after(() => server.close());

test('MAC addresses are normalised to lower case with colons', () => {
  assert.equal(unifi.normalizeMac('AA-BB-CC-11-22-33'), 'aa:bb:cc:11:22:33');
  assert.equal(unifi.normalizeMac('aabbcc112233'), 'aa:bb:cc:11:22:33');
});

test('Site Manager consoles are listed with a readable name', async () => {
  const hosts = await unifi.listSiteManagerHosts('good-key-123');
  assert.deepEqual(hosts, [{ id: 'host-1', name: 'UDM Pro', model: 'UniFi Dream Machine Pro', version: '4.3.6' }]);
});

test('every page of consoles is fetched for a large Fabric', async () => {
  const hosts = await unifi.listSiteManagerHosts('fabric-key-123');
  assert.equal(hosts.length, 150);
  assert.equal(hosts.at(-1)?.name, 'Site 149');
  assert.ok(calls.some((c) => c.url.includes('nextToken=page-2')), 'second page fetched');
});

test('a key that is not from the console owner is recognised', async () => {
  await assert.rejects(unifi.listSites({ ...target, apiKey: 'invited-key-123' }), (err: InstanceType<typeof unifi.UnifiError>) => err.reason === 'notOwner' && err.status === 403);
});

test('a rejected API key gives a clear error', async () => {
  await assert.rejects(unifi.listSites({ ...target, apiKey: 'wrong-key-000' }), /API key rejected \(401\)/);
});

test('clients are found across pages when the console does not support filters', async () => {
  const client = await unifi.findClient(target, 'site-uuid', 'AA:BB:CC:00:00:F9');
  assert.equal(client?.id, 'client-249');
  assert.ok(calls.some((c) => c.url.includes('offset=200')), 'second page fetched');
});

test('authorizing a guest sends the limits in UniFi terms', async () => {
  await unifi.authorizeGuest(target, 'site-uuid', 'client-249', { timeLimitMinutes: 60, dataLimitMb: 500, downKbps: 10000, upKbps: 2000 });
  const call = calls.at(-1)!;
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.body, { action: 'AUTHORIZE_GUEST_ACCESS', timeLimitMinutes: 60, dataUsageLimitMBytes: 500, rxRateLimitKbps: 10000, txRateLimitKbps: 2000 });
});

test('guest limits are clamped to what the UniFi Integration API accepts', async () => {
  const { guestAccessBody } = await import('../src/services/unifi.js');
  assert.deepEqual(guestAccessBody({ timeLimitMinutes: 2_000_000, dataLimitMb: 5_000_000, downKbps: 1_000_000, upKbps: 1 }), {
    action: 'AUTHORIZE_GUEST_ACCESS',
    timeLimitMinutes: 1_000_000,
    dataUsageLimitMBytes: 1_048_576,
    rxRateLimitKbps: 100_000,
    txRateLimitKbps: 2,
  });
  assert.deepEqual(guestAccessBody({ timeLimitMinutes: 60, dataLimitMb: null, downKbps: null, upKbps: null }), { action: 'AUTHORIZE_GUEST_ACCESS', timeLimitMinutes: 60 });
});

test('Retry-After is honoured but capped', async () => {
  const { retryAfterMs } = await import('../src/services/unifi.js');
  assert.equal(retryAfterMs('3'), 3000);
  assert.equal(retryAfterMs('600'), 10_000);
  assert.equal(retryAfterMs(null), 1000);
  assert.equal(retryAfterMs('garbage'), 1000);
});
