import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://unused@localhost/unused';
process.env.APP_SECRET ??= 'test-secret-test-secret';
const { guestQuery, searchTerms, fullMac, escapeLike, encodeCursor, decodeCursor, dateRange, displayStatus, csvRow, toCsv, CSV_HEADER, GUEST_PAGE_DEFAULT, GUEST_PAGE_MAX } = await import('../src/services/guestSearch.js');
const { portalInput } = await import('../src/routes/portal.js');
const { defaultPortalAuth, guestSearchText, guestSessions } = await import('../src/db/schema.js');
const { PgDialect } = await import('drizzle-orm/pg-core');
const { readFileSync } = await import('node:fs');
const { guestStrings } = await import('../src/shared/guestStrings.js');
const { mailKinds } = await import('../src/shared/mailDesign.js');

test('MAC addresses in any notation become bare hex for the search', () => {
  for (const q of ['AA:BB:CC:DD:EE:FF', 'aa-bb-cc-dd-ee-ff', 'aabb.ccdd.eeff']) {
    assert.deepEqual(searchTerms(q), { text: q.toLowerCase(), hex: 'aabbccddeeff' }, q);
    assert.equal(fullMac(q), 'aa:bb:cc:dd:ee:ff', q);
  }
  assert.equal(fullMac('aabbccddeeff'), 'aa:bb:cc:dd:ee:ff');
  assert.deepEqual(searchTerms('dd:ee:ff'), { text: 'dd:ee:ff', hex: 'ddeeff' });
  // Already bare hex: searched as typed
  assert.deepEqual(searchTerms('ddeeff'), { text: 'ddeeff', hex: null });
  // Fewer than 4 hex digits is no MAC fragment
  assert.deepEqual(searchTerms('d:e'), { text: 'd:e', hex: null });
  assert.equal(fullMac('aa:bb:cc'), null);
  assert.equal(fullMac('Sam aabbccddeeff'), null);
});

test('free text is trimmed and lower-cased; empty is no search', () => {
  assert.equal(searchTerms(undefined), null);
  assert.equal(searchTerms('   '), null);
  assert.deepEqual(searchTerms('  Sam@Example.COM '), { text: 'sam@example.com', hex: null });
});

test('LIKE wildcards in user input are escaped', () => {
  assert.equal(escapeLike('50%_off\\'), '50\\%\\_off\\\\');
  assert.equal(escapeLike('plain'), 'plain');
});

test('cursors round-trip and reject garbage', () => {
  const id = '3f1c2a7e-1b2c-4d5e-8f90-123456789abc';
  const c = encodeCursor('2026-12-24T10:11:12.123456Z', id);
  assert.deepEqual(decodeCursor(c), { createdAt: '2026-12-24T10:11:12.123456Z', id });
  assert.equal(decodeCursor(undefined), null);
  assert.equal(decodeCursor('zzz'), null);
  assert.equal(decodeCursor(Buffer.from("2026-12-24T10:11:12Z|1' or 1=1").toString('base64url')), null);
});

test('cursors carry the total of the first page, capped or not', () => {
  const id = '3f1c2a7e-1b2c-4d5e-8f90-123456789abc';
  const at = '2026-12-24T10:11:12.123456Z';
  assert.deepEqual(decodeCursor(encodeCursor(at, id, { value: 1234, capped: false })), { createdAt: at, id, total: 1234, capped: false });
  assert.deepEqual(decodeCursor(encodeCursor(at, id, { value: 10000, capped: true })), { createdAt: at, id, total: 10000, capped: true });
  // Garbage after the id is still refused
  assert.equal(decodeCursor(Buffer.from(`${at}|${id}|12x`).toString('base64url')), null);
  assert.equal(decodeCursor(Buffer.from(`${at}|${id}|-1`).toString('base64url')), null);
});

test('the search expression is the one of the trigram index (one source of truth)', () => {
  const dialect = new PgDialect();
  // As drizzle-kit writes it into the index: unqualified columns
  const forIndex = dialect.sqlToQuery(guestSearchText(guestSessions), 'indexes').sql;
  const migration = readFileSync(new URL('../drizzle/0016_guest_lookup.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes(`USING gin (${forIndex} gin_trgm_ops)`), forIndex);
  // In a query: the same expression with qualified columns (the joined tables have a "name" too)
  const forQuery = dialect.sqlToQuery(guestSearchText(guestSessions)).sql;
  assert.equal(forQuery, forIndex.replace(/"(name|email|phone|client_mac)"/g, '"guest_sessions"."$1"'));
});

test('query parameters are validated with defaults', () => {
  assert.deepEqual(guestQuery.parse({}), { status: 'all', limit: GUEST_PAGE_DEFAULT });
  assert.equal(GUEST_PAGE_DEFAULT, 100);
  assert.equal(guestQuery.parse({ limit: '50' }).limit, 50);
  // Older API clients: up to 500 as before, more is cut to the maximum, nonsense gives the default — never a 400
  assert.equal(guestQuery.parse({ limit: '500' }).limit, 500);
  assert.equal(guestQuery.parse({ limit: '5000' }).limit, GUEST_PAGE_MAX);
  assert.equal(guestQuery.parse({ limit: '12.7' }).limit, 12);
  for (const odd of ['0', '-3', 'abc', '']) assert.equal(guestQuery.parse({ limit: odd }).limit, GUEST_PAGE_DEFAULT, odd);
  for (const bad of [{ status: 'x' }, { from: '2026-1-1' }, { from: '2026-13-01' }, { q: 'a'.repeat(121) }, { format: 'xlsx' }]) {
    assert.equal(guestQuery.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const { start, end } = dateRange('2026-12-01', '2026-12-24');
  assert.equal(start?.getDate(), 1);
  assert.equal(end?.getDate(), 25);
});

test('status buckets match the filter', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const base = { status: 'pending', accessUntil: null, emailVerifyUntil: null, emailVerifiedAt: null };
  assert.equal(displayStatus(base, now), 'pending');
  assert.equal(displayStatus({ ...base, emailVerifyUntil: now }, now), 'unverified');
  assert.equal(displayStatus({ ...base, emailVerifyUntil: now, emailVerifiedAt: now }, now), 'pending');
  assert.equal(displayStatus({ ...base, status: 'failed' }, now), 'failed');
  assert.equal(displayStatus({ ...base, status: 'authorized', accessUntil: new Date('2026-12-24T13:00:00Z') }, now), 'online');
  assert.equal(displayStatus({ ...base, status: 'authorized', accessUntil: new Date('2026-12-24T11:00:00Z') }, now), 'expired');
});

test('CSV rows are quoted and formulas neutralised', () => {
  const row = {
    createdAt: new Date('2026-12-24T10:00:00Z'),
    status: 'authorized',
    accessUntil: new Date('2026-12-24T18:00:00Z'),
    emailVerifyUntil: null,
    emailVerifiedAt: null,
    method: 'email',
    name: '=HYPERLINK("x")',
    email: 'sam@example.com',
    phone: '+31612345678',
    marketingOptIn: true,
    voucherCode: null,
    packageName: null,
    clientMac: 'aa:bb:cc:dd:ee:ff',
    siteName: 'Lobby, "main"',
  };
  const line = csvRow(row, new Date('2026-12-24T12:00:00Z'));
  assert.equal(
    line,
    `"2026-12-24T10:00:00.000Z","online","email","'=HYPERLINK(""x"")","sam@example.com","","'+31612345678","yes","","","aa:bb:cc:dd:ee:ff","Lobby, ""main""","2026-12-24T18:00:00.000Z"`,
  );
  const file = toCsv([row]);
  assert.ok(file.startsWith(`\uFEFF${CSV_HEADER.join(',')}\r\n`));
  assert.equal(CSV_HEADER.length, line.split('","').length);
});

const validPortal = {
  title: {},
  welcome: {},
  terms: {},
  accentColor: '#FF6B57',
  requireTerms: true,
  timeLimitMinutes: 480,
  dataLimitMb: null,
  downKbps: null,
  upKbps: null,
  successUrl: null,
  auth: { methods: ['email'], emailName: 'optional', emailPhone: 'off', marketingOptIn: false, welcomeMail: false, paymentEmail: 'required' },
  languages: ['en'],
};

test('portal settings: e-mail confirmation is off by default and limited to 2-60 minutes', () => {
  assert.equal(defaultPortalAuth.emailVerify, false);
  assert.equal(defaultPortalAuth.emailVerifyMinutes, 10);
  const old = portalInput.parse(validPortal);
  assert.equal(old.auth.emailVerify, false);
  assert.equal(old.auth.emailVerifyMinutes, 10);
  const on = portalInput.parse({ ...validPortal, auth: { ...validPortal.auth, emailVerify: true, emailVerifyMinutes: 5 } });
  assert.equal(on.auth.emailVerify, true);
  assert.equal(on.auth.emailVerifyMinutes, 5);
  for (const m of [1, 61, 2.5]) assert.equal(portalInput.safeParse({ ...validPortal, auth: { ...validPortal.auth, emailVerifyMinutes: m } }).success, false, String(m));
});

test('the confirmation mail and pages have their texts', () => {
  assert.deepEqual(mailKinds.guestVerify.vars, ['name', 'email', 'minutes', 'networkName', 'actionUrl']);
  for (const [lang, s] of Object.entries(guestStrings)) {
    for (const key of ['verifyPendingTitle', 'verifyPendingBody', 'verifyResend', 'verifyConfirm', 'verifyDoneTitle', 'verifyReconnectBody', 'verifyExpiredTitle'] as const) {
      assert.ok(s[key], `${lang}.${key}`);
    }
    assert.match(s.verifyPendingBody, /\{\{minutes\}\}/);
  }
});

test('e-mail confirmation: the device must be on the network before a mail goes out, and mails are capped per device', () => {
  const src = readFileSync(new URL('../src/routes/guestPortal.ts', import.meta.url), 'utf8');
  const start = src.indexOf('if (p.auth.emailVerify && !(await emailConfirmedBefore(');
  assert.ok(start > 0);
  const block = src.slice(start, src.indexOf("return reply.redirect(`${path}/verify", start));
  const cap = block.indexOf('verifyMailsByDevice(s)) >= VERIFY_DEVICE_MAX_MAILS');
  const grace = block.indexOf('authorizeSession(s, { temporary: true');
  const mail = block.indexOf('sendVerifyMail(');
  assert.ok(cap >= 0 && grace > cap && mail > grace, 'cap, then short access, then the mail');
  // The per-page count is claimed in one statement (parallel submits cannot slip past it)
  assert.ok(block.indexOf('lt(gs.emailVerifySentCount, VERIFY_MAX_MAILS)') > grace && block.indexOf('lt(gs.emailVerifySentCount, VERIFY_MAX_MAILS)') < mail);
  // The resend button is capped per device too
  const resend = src.slice(src.indexOf("'/portal/:token/verify/resend'"));
  assert.ok(resend.indexOf('verifyMailsByDevice(s)') < resend.indexOf('sendVerifyMail('));
});

test('e-mail confirmation: one short window per device per day, and a confirmed address is trusted for 30 days', () => {
  const src = readFileSync(new URL('../src/routes/guestPortal.ts', import.meta.url), 'utf8');
  const connect = src.slice(src.indexOf('if (p.auth.emailVerify &&'));
  // Signing up again only gets what is left of the first window
  assert.ok(connect.indexOf('shortAccessDeadline(') < connect.indexOf('authorizeSession('));
  assert.match(connect, /if \(minutes < 1\) return fail\(g\.verifyTimeUsed/);
  assert.match(connect, /emailVerifyUntil: deadline/);
  assert.match(src, /VERIFY_WINDOW_RESET_MS = 24 \* 60 \* 60_000/);
  assert.match(src, /gt\(g\.emailVerifiedAt, new Date\(Date\.now\(\) - VERIFY_REMEMBER_MS\)\)/);
});

test('CSV exports of personal data need a customer admin or a write key', async () => {
  const { tenantExportScope } = await import('../src/lib/auth.js');
  const req = (role: string, apiKey: { scopes: string[] } | null = null) => ({ user: { id: 'u', role, tenantId: 't1', isActive: true }, apiKey }) as never;
  assert.equal(tenantExportScope(req('tenant_admin'), 'guests'), 't1');
  assert.throws(() => tenantExportScope(req('tenant_user'), 'guests'));
  assert.throws(() => tenantExportScope(req('tenant_admin', { scopes: ['guests:read'] }), 'guests'));
  assert.equal(tenantExportScope(req('tenant_admin', { scopes: ['guests:write'] }), 'guests'), 't1');
  for (const [file, resource] of [['portal.ts', 'guests'], ['marketing.ts', 'marketing']]) {
    const src = readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
    assert.match(src, new RegExp(`format === 'csv' \\? tenantExportScope\\(req, '${resource}'\\)`));
  }
});
