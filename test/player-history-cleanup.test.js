'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { needsPlayerHistoryCheck, reconcilePlayerLabels } = require('../lib/player-history-cleanup');
const { reconcilePlayerHistory } = require('../steps/submit-rondo-club-player-history');
const { findTeamWorkHistoryIndex } = require('../steps/submit-rondo-club-work-history');

const player = { team_id: 1, job_title: 'Teamspeler', start_date: '2024-07-01', end_date: null, is_current: true };
const sunday = { ...player, team_id: 2 };
const manager = { ...player, job_title: 'Teammanager' };
const ended = { ...player, end_date: '2026-07-01', is_current: false };
const base = 'Zaterdag Test 4';
const label = base + " (seizoen 2024/'25)";
const old = { ...player, team_id: null, team_name_text: label, entity_type: 'external_team' };

test('only the source-backed active player row survives, including on replay', () => {
  for (const start_date of [null, '2026-07-26', player.start_date]) {
    const history = [{ ...player, start_date }, sunday, manager, player];
    const result = reconcilePlayerHistory(history, [player]);
    assert.deepEqual(result.workHistory.filter(r => r.team_id === 1 && r.job_title === player.job_title), [player]);
    assert.ok(result.workHistory.some(r => r.team_id === 2));
    assert.ok(result.workHistory.some(r => r.job_title === manager.job_title));
    assert.equal(result.reconciled, 1);
    assert.equal(reconcilePlayerHistory(result.workHistory, [player]).reconciled, 0);
    assert.equal(history.length, 4);
  }
});

test('do not drop notes, closed periods, separate active periods or rows without source evidence', () => {
  const other = { ...player, start_date: '2026-08-01' };
  const note = { ...other, description: 'keep' };
  const historical = { ...ended, start_date: '2020-03-01' };
  const h = [player, historical, note];
  assert.deepEqual(reconcilePlayerHistory(h, [player]).workHistory, h);
  assert.deepEqual(reconcilePlayerHistory([player, other], []).workHistory, [player, other]);
  for (const source of [[player, other], [other, player]]) {
    const result = reconcilePlayerHistory([player], source);
    assert.deepEqual(result.workHistory, [player, other]);
    assert.equal(reconcilePlayerHistory(result.workHistory, source).reconciled, 0);
  }
});

test('a reopened source row replaces a temporary roster entry without duplicating it', () => {
  const result = reconcilePlayerHistory([ended, { ...player, start_date: ended.end_date }], [player]);
  assert.deepEqual(result.workHistory, [player]);
});

test('an older seasonal label is retired only for the matching day, role and start', () => {
  const variants = [
    { ...old, team_name_text: label.replace('Zaterdag', 'Zondag') },
    { ...old, job_title: 'Trainer' }, { ...old, start_date: '2023-07-01' },
    { ...old, description: 'manual note' }
  ];
  const memberships = [{ entry: ended, label: base + " (seizoen 2025/'26)", base }, { entry: ended, label, base }];
  const result = reconcilePlayerLabels([ended, old, ...variants], memberships, new Map());
  assert.deepEqual(result.rows, [ended, ...variants]);
  assert.equal(result.reconciled, 1);
  const converted = reconcilePlayerLabels([old], memberships, new Map());
  const saved = reconcilePlayerHistory(converted.rows, [ended]);
  assert.deepEqual(saved.workHistory, [{ ...ended, entity_type: '', team_name_text: '' }]);
  assert.equal(reconcilePlayerLabels(saved.workHistory, memberships, new Map()).reconciled, 0);
  const ambiguous = [...memberships, { entry: { ...ended, team_id: 2 }, label, base }];
  assert.deepEqual(reconcilePlayerLabels([old], ambiguous, new Map()).rows, [old]);
});

test('a retired club ID cannot recreate a fallback for a verified ended period', () => {
  const fallback = { ...old, is_current: false, end_date: ended.end_date };
  const memberships = [{ entry: fallback, label, base }];
  const labels = new Map([[base.toLowerCase(), 1]]);
  for (const history of [[old, ended], [ended]]) {
    const result = reconcilePlayerLabels(history, memberships, labels);
    assert.deepEqual(result.rows, [ended]);
    assert.ok(result.skip.has(fallback));
  }
  for (const history of [[old], [old, sunday], [old, { ...ended, end_date: '2025-01-01' }]]) {
    const plan = reconcilePlayerLabels(history, memberships, labels);
    assert.equal(plan.skip.size, 0);
    assert.deepEqual(plan.rows, history);
    const saved = reconcilePlayerHistory(plan.rows, [fallback]);
    assert.deepEqual(saved.workHistory[0], fallback);
  }
});

test('validate suspicious player rows even when the roster signature is unchanged', () => {
  const ids = new Set([1, 2]);
  assert.equal(needsPlayerHistoryCheck([old], ids), true);
  assert.equal(needsPlayerHistoryCheck([player, { ...player, start_date: null }], ids), true);
  assert.equal(needsPlayerHistoryCheck([player, manager, sunday, ended], ids), false);
  assert.equal(needsPlayerHistoryCheck([player, player], new Set([2])), false);
});

test('roster refresh prefers a matching role over a shifted index on the same team', () => {
  const h = [manager, player, sunday];
  assert.equal(findTeamWorkHistoryIndex(h, 0, 1, 'Teamspeler'), 1);
  assert.equal(findTeamWorkHistoryIndex(h, 1, 1, 'Teammanager'), 0);
  assert.equal(findTeamWorkHistoryIndex(h, 1, 2, 'Teamspeler'), 2);
});

test('two legacy season labels become a single dated period when a team becomes available', () => {
  const second = { ...old, team_name_text: base + " (seizoen 2025/'26)" };
  const memberships = [old, second].map(row => ({ entry: ended, label: row.team_name_text, base }));
  const plan = reconcilePlayerLabels([old, second], memberships, new Map());
  const result = reconcilePlayerHistory(plan.rows, [ended]);
  assert.deepEqual(result.workHistory, [{ ...ended, entity_type: '', team_name_text: '' }]);
});

test('current label and linked membership collapse without touching the namesake team', () => {
  const memberships = [{ entry: player, label, base }];
  const saved = reconcilePlayerLabels([old, player, sunday], memberships, new Map());
  assert.deepEqual(saved.rows, [player, sunday]);
  assert.equal(saved.reconciled, 1);
  assert.equal(reconcilePlayerLabels(saved.rows, memberships, new Map()).reconciled, 0);
});
