import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * The installer, updater and restore scripts run as root, while everything under the data
 * folder can be changed by the app. These checks keep root from trusting what lies there.
 */
const script = (name: string) => readFile(new URL(`../../install/${name}`, import.meta.url), 'utf8');
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

test('restore.sh feeds the app-writable dump to psql as the app user, never as root', async () => {
  const s = code(await script('restore.sh'));
  const psql = s.split('\n').filter((l) => /\bpsql\b/.test(l));
  assert.ok(psql.length > 0);
  for (const line of psql) assert.match(line, /as_app\b/, `psql as root: ${line.trim()}`);
});

test('update.sh restores the pre-update dump with psql as the app user', async () => {
  const s = code(await script('update.sh'));
  const restore = s.split('\n').filter((l) => /\|\s*(sudo\s+-u\s+\S+\s+)?psql\b/.test(l));
  assert.ok(restore.length > 0);
  for (const line of restore) assert.match(line, /sudo -u "\$APP_USER" psql/, `psql as root: ${line.trim()}`);
});

test('install.sh never chowns or writes inside the data folder as root', async () => {
  const s = code(await script('install.sh'));
  assert.doesNotMatch(s, /chown\s[^\n]*\$DATA_DIR\//, 'chown follows a link the app may have put in the data folder');
  assert.doesNotMatch(s, />\s*"\$DATA_DIR\//, 'root writes through a link the app may have put in the data folder');
  assert.doesNotMatch(s, /install -d -o[^\n]*"\$DATA_DIR\//, 'install -o chowns a link the app may have put in the data folder');
});
