const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const Store = require('../lib/session-store');

test('legacy sessions can update once, stale writes cannot replace or recreate sessions', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const cookie = { _expires: new Date(Date.now() + 60000) };
  const initial = { cookie };
  const next = { cookie, __fastifySessionMetadata: { generation: 'new' } };
  const stale = error => assert.equal(error.code, 'ENOENT');
  store.set('key', initial, assert.ifError);
  store.compareAndSet('key', 'key', next, assert.ifError);
  store.compareAndSet('key', 'key', initial, stale);
  store.compareAndSet('key', 'new', next, assert.ifError);
  store.destroy('key', assert.ifError);
  store.compareAndSet('key', 'new', next, stale);
  assert.equal(db.prepare('SELECT count(*) n FROM session').get().n, 0);
});
