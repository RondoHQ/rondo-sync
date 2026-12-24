const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { record, report } = require('../lib/sportlink-auth-log');

test('only completed sign-ins count on the local calendar day', t => {
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'auth-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  record('api-reuse', { dir, now: new Date('2026-12-23T22:59:59Z') });
  for (const event of ['api', 'browser', 'browser-failed', 'refresh', 'select', 'browser-reuse']) {
    record(event, { dir, now: new Date('2026-12-23T23:00:00Z') });
  }
  const [before, after] = report(dir);
  assert.equal(before.logins, 0);
  assert.deepEqual(after, { dag: '2026-12-24', logins: 2, api: 1, browser: 1,
    hergebruikt: 1, mislukt: 1, vernieuwd: 1, vernieuwenMislukt: 0, clubHersteld: 1, clubMislukt: 0 });
});
