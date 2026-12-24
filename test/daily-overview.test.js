'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cwd = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rondo-daily-web-'));
process.chdir(tmp);
process.env.SESSION_SECRET = 'synthetic-test-secret-at-least-32-characters';
process.env.NODE_ENV = 'test';
const { buildServer } = require('../lib/web-server');
const { overview } = require('../lib/daily-overview');
const { record } = require('../lib/sportlink-auth-log');
const { openDb } = require('../lib/dashboard-db');
process.on('exit', () => { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Amsterdam calendar days include both hours when clocks go back', () => {
  const now = new Date('2026-10-25T23:59:00Z');
  const load = () => ['2026-10-24T21:59Z', '2026-10-24T22:00Z', '2026-10-25T00:15Z',
    '2026-10-25T01:15Z', '2026-10-25T22:59Z', '2026-10-25T23:00Z']
    .map(started_at => ({ started_at, pipeline: 'reverse', outcome: 'success', summary_json: JSON.stringify({ sportlinkContact: true }) }));
  const result = overview('2026-10-25', { now, load, logs: () => [] });
  assert.equal(result.selected.runs, 4);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.groups[0].runs.map(r => r.time), ['00:00', '02:15', '02:15', '23:59']);
  assert.equal(result.days.length, 7);
  assert.equal(result.selected.auth, undefined);
  assert.equal(overview('2026-02-30', { now }), null);
  assert.equal(overview('2026-10-27', { now }), null);
});

test('daily page requires auth, scopes results to this club and links failed and successful runs', async t => {
  const app = await buildServer();
  t.after(() => app.close());
  app.get('/test-session', async request => {
    request.session.user = { username: 'test', displayName: 'Test' };
    return { ok: true };
  });
  assert.equal((await app.inject('/dagoverzicht')).statusCode, 302);
  const cookie = (await app.inject('/test-session')).headers['set-cookie'].split(';')[0];
  const db = openDb();
  const insert = db.prepare('INSERT INTO runs (club_slug,pipeline,started_at,outcome,summary_json) VALUES (?,?,?,?,?)');
  insert.run('rondo','teams','2025-01-01T23:15:00Z','partial','{}');
  insert.run('rondo','teams','2025-01-02T08:30:00Z','success',JSON.stringify({download:{teamCount:61,memberCount:1011}}));
  insert.run('other','private','2025-01-02T09:00:00Z','success','{}');
  db.close();
  record('browser', { now: new Date('2025-01-01T23:15Z'), dir: 'logs' });
  const get = date => app.inject({ url: '/dagoverzicht?datum=' + date, headers: { cookie } });
  const page = await get('2025-01-02');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /0 via API · 1 via browser/);
  assert.match(page.body, /1 met fouten/);
  assert.match(page.body, /61 teams opgehaald · 1.011 teamlidmaatschappen/);
  assert.match(page.body, /href="\/run\/1"/);
  assert.match(page.body, /href="\/run\/2"/);
  assert.doesNotMatch(page.body, /private/);
  assert.match((await get('2025-01-01')).body, /Geen registratie beschikbaar/);
  assert.equal((await get('ongeldig')).statusCode, 400);
});

test('day totals reflect earlier writes even when the last run was idle', () => {
  const load = () => [0, 3, 5].map(synced => ({
    started_at: '2025-01-02T10:00:00Z', pipeline: 'reverse', outcome: 'success',
    summary_json: JSON.stringify({ synced, sportlinkContact: true })
  }));
  const result = overview('2025-01-02', { load, logs: () => [] });
  assert.equal(result.groups[0].totals.get('wijzigingen verstuurd'), 8);
  assert.equal(result.groups[0].runs[0].text, '');
});

test('only reverse runs with Sportlink contact count in the week and daily details', () => {
  const load = () => [
    ['reverse', 'success', { synced: 0 }],
    ['reverse', 'success', { synced: 1 }],
    ['reverse', 'success', { sportlinkContact: false }],
    ['reverse', 'success', { sportlinkContact: true, synced: 0 }],
    ['reverse', 'failure', { sportlinkContact: true }],
    ['reverse', 'failure', { sportlinkContact: false }],
    ['reverse', 'running', null],
    ['people', 'success', {}]
  ].map(([pipeline, outcome, summary], id) => ({
    id, pipeline, outcome, summary_json: JSON.stringify(summary), started_at: '2025-01-02T10:00:00Z'
  }));
  const options = { load, logs: () => [], now: new Date('2025-01-03T12:00Z') };
  const day = overview('2025-01-02', options);
  assert.equal(day.selected.runs, 4);
  assert.equal(day.selected.issues, 1);
  assert.equal(day.selected.running, 0);
  assert.deepEqual(day.groups.flatMap(group => group.runs.map(r => r.id)), [1, 3, 4, 7]);
  assert.equal(overview('2025-01-03', options).days.at(-2).runs, 4);
});
