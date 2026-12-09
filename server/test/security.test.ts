import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://unused@localhost/unused';
process.env.APP_SECRET ??= 'test-secret-test-secret';
const { redactUrl } = await import('../src/lib/logging.js');
const { isPrivateAddress, webhookUrlProblem } = await import('../src/services/webhooks.js');
const { csvCell } = await import('../src/routes/marketing.js');

test('tokens in URLs are kept out of the log', () => {
  assert.equal(redactUrl('/reset-password?token=abc123&invite=1'), '/reset-password?token=…&invite=1');
  assert.equal(redactUrl('/portal/GUESTTOKEN/done?lang=en'), '/portal/…/done?lang=en');
  assert.equal(redactUrl('/billing/pay/PAYTOKEN/return?a=1'), '/billing/pay/…/return?a=…');
  assert.equal(redactUrl('/portal/approval/TOKEN'), '/portal/approval/…');
  assert.equal(redactUrl('/portal/privacy/confirm/TOKEN?lang=nl'), '/portal/privacy/confirm/…?lang=nl');
  assert.equal(redactUrl('/api/auth/entra/callback?code=X&state=Y'), '/api/auth/entra/callback?code=…&state=…');
  // Public paths stay readable
  assert.equal(redactUrl('/portal/media/0a1b'), '/portal/media/0a1b');
  assert.equal(redactUrl('/portal/privacy/acme'), '/portal/privacy/acme');
  assert.equal(redactUrl('/guest/s/default/?id=aa:bb:cc:dd:ee:ff'), '/guest/s/default/?id=aa:bb:cc:dd:ee:ff');
});

test('webhooks cannot reach IPv4-compatible or mapped IPv6 forms of private addresses', () => {
  for (const ip of ['::7f00:1', '::127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::']) assert.ok(isPrivateAddress(ip), ip);
  assert.equal(webhookUrlProblem('https://[::127.0.0.1]/in', 'tenant'), 'errors.webhookPrivate');
  assert.ok(!isPrivateAddress('2606:4700:4700::1111'));
});

test('CSV cells cannot start a formula', () => {
  for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1']) assert.ok(csvCell(v).startsWith(`"'`), JSON.stringify(v));
  assert.equal(csvCell('Sam "the" guest'), '"Sam ""the"" guest"');
});
