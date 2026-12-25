import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://unused@localhost/unused';
process.env.APP_SECRET ??= 'test-secret-test-secret';

const { consoleAddressBlocked, listSites } = await import('../src/services/unifi.js');
const { connectionInput } = await import('../src/routes/consoles.js');

test('direct consoles may be on LAN, VPN and public addresses, never on this server or link-local', () => {
  for (const ok of ['192.168.1.1', '10.0.0.1', '172.16.5.4', '100.101.102.103', 'fd00::1', '[fd12::1]', '203.0.113.7', 'unifi.example.com']) assert.equal(consoleAddressBlocked(ok), false, ok);
  for (const bad of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '169.254.169.254', '::1', '[::1]', '::', 'fe80::1', '::ffff:127.0.0.1', 'localhost', 'x.localhost', '224.0.0.1']) assert.equal(consoleAddressBlocked(bad), true, bad);
});

test('the console address is a plain https host and port, nothing more', () => {
  const parse = (baseUrl: string) => connectionInput.safeParse({ connection: 'direct', baseUrl }).success;
  assert.ok(parse('https://192.168.1.1'));
  assert.ok(parse('https://10.0.0.2:11443/'));
  assert.ok(parse('https://unifi.example.com'));
  assert.ok(parse('https://[fd00::1]:443'));
  for (const bad of ['https://127.0.0.1:8080', 'https://169.254.169.254', 'https://localhost', 'https://x#', 'https://evil.com?a', 'https://user@host', 'http://192.168.1.1', 'https://host/path'])
    assert.equal(parse(bad), false, bad);
});

test('a console saved earlier on a blocked address is refused before any request', async () => {
  await assert.rejects(listSites({ connection: 'direct', hostId: null, baseUrl: 'https://127.0.0.1:11443', verifyTls: false, apiKey: 'k' }), /not allowed/);
});
