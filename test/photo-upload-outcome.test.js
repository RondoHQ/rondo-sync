const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { photoEvents } = require('../lib/dashboard-metrics');
const { logPhotoEvent } = require('../lib/photo-sync-log');

test('HTTP 200 protected-photo skips do not count or log as changed; actual saves do', async () => {
  const originalLoad = Module._load;
  let responseBody = { success: true, skipped: true, reason: 'manual_photo_protected' };
  let deletion;
  let statusCode = 200;
  let state = 'downloaded';
  const lines = [];
  const logger = { log: line => lines.push(line), error: line => lines.push(line), verbose: () => {}, section: () => {} };
  const member = { knvb_id: 'TEST001', rondo_club_id: 123 };
  Module._load = function(request, parent, isMain) {
    if (parent?.filename.endsWith('upload-photos-to-rondo-club.js')) {
      if (request === '../lib/rondo-club-db') return {
        openDb: () => ({ close() {} }),
        getMembersByPhotoState: (_db, desired) => state === desired ? [member] : [],
        updatePhotoState: (_db, _id, next) => { state = next; },
        clearPhotoState: () => { state = 'no_photo'; }
      };
      if (request === '../lib/utils') return { readEnv: key => key === 'RONDO_URL' ? 'https://example.test' : 'test' };
      if (request === 'fs/promises') return { stat: async () => ({ isFile: () => true, mtimeMs: 1 }), unlink: async () => {} };
      if (request === 'fs') return { createReadStream: () => ({}) };
      if (request === 'form-data') return class { append() {} getHeaders() { return {}; } pipe(req) { req.end(); } };
      if (request === 'https') return {
        request: (_options, callback) => {
          const req = new EventEmitter();
          req.end = payload => queueMicrotask(() => {
            if (_options.method === 'DELETE') deletion = [_options.path, JSON.parse(payload)];
            const response = new EventEmitter();
            response.statusCode = statusCode;
            callback(response);
            response.emit('data', typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody));
            response.emit('end');
          });
          return req;
        }
      };
    }
    return originalLoad(request, parent, isMain);
  };
  const modulePath = require.resolve('../steps/upload-photos-to-rondo-club');
  delete require.cache[modulePath];
  try {
    const { runPhotoSync } = require(modulePath);
    const skipped = await runPhotoSync({ logger });
    assert.equal(skipped.upload.synced, 0);
    assert.equal(skipped.upload.skipped, 1);
    assert.equal(skipped.success, true);
    assert.equal(state, 'synced', 'a confirmed skip is processed and will not retry unchanged data');
    assert.equal(skipped.results[0].status, 'skipped');
    assert.match(lines.join('\n'), /Bron: Sportlink\/voetbal.nl.*Handmatige Rondo-foto behouden/);
    assert.ok(!lines.some(line => line.startsWith('Foto gewijzigd')));

    state = 'downloaded';
    responseBody = { success: true, attachment_id: 456 };
    const changed = await runPhotoSync({ logger });
    assert.equal(changed.upload.synced, 1);
    assert.equal(changed.upload.skipped, 0);
    assert.deepEqual(photoEvents(JSON.stringify({ photos: changed })), changed.results);
    assert.equal(changed.results[0].source, 'sportlink');
    assert.equal(changed.results[0].destination, 'rondo');
    assert.match(lines.at(-1), /No photos pending deletion/);
    assert.ok(lines.some(line => line.startsWith('Foto gewijzigd')));

    for (const body of ['invalid json', {}, { success: false }, { success: true }]) {
      responseBody = body;
      state = 'downloaded';
      const failed = await runPhotoSync({ logger });
      assert.equal(failed.upload.synced, 0);
      assert.equal(failed.success, false);
      assert.equal(failed.results[0].status, 'failed');
      assert.equal(state, 'downloaded', 'unconfirmed saves are not marked as processed');
    }

    member.rondo_club_id = null;
    const unmapped = await runPhotoSync({ logger });
    assert.equal(unmapped.upload.skipped, 0, 'failed uploads are not also counted as skipped');
    assert.equal(unmapped.upload.errors.length, 1);
    assert.equal(unmapped.results[0].status, 'failed');
    member.rondo_club_id = 123;

    state = 'pending_delete';
    for (const [status, body] of [
      [500, {}], [404, { code: 'rest_no_route' }], [404, { code: 'missing_person' }],
      [403, {}], [409, {}], [200, 'bad json'], [200, { success: true }],
      [200, { success: false, outcome: 'deleted' }], [200, { success: true, outcome: 'unknown' }]
    ]) {
      statusCode = status;
      responseBody = body;
      const failed = await runPhotoSync({ logger });
      assert.equal(failed.success, false);
      assert.equal(failed.delete.deleted, 0);
      assert.equal(failed.delete.skipped, 0);
      assert.equal(failed.results[0].status, 'failed');
      assert.equal(state, 'pending_delete');
      if (body.code === 'rest_no_route') assert.match(failed.delete.errors[0].message, /rest_no_route/);
    }
    assert.deepEqual(deletion, ['/wp-json/rondo/v1/people/123/photo', { knvb_id: 'TEST001' }]);
    statusCode = 200;
    for (const outcome of ['deleted', 'absent', 'manual_photo_protected', 'unverified_photo']) {
      state = 'pending_delete';
      responseBody = { success: true, outcome };
      const result = await runPhotoSync({ logger });
      assert.equal(result.success, true);
      assert.equal(result.delete.deleted, outcome === 'deleted' ? 1 : 0);
      assert.equal(result.delete.skipped, outcome === 'deleted' ? 0 : 1);
      assert.equal(result.results[0].status, outcome === 'deleted' ? 'deleted' : 'skipped');
      assert.equal(state, 'no_photo');
    }
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }
});

test('Rondo-origin changes keep their origin when delivered to Sportlink', () => {
  const lines = [];
  logPhotoEvent({ log: line => lines.push(line) }, { personId: 123, knvbId: 'TEST001', source: 'rondo', destination: 'sportlink', status: 'changed' });
  assert.match(lines[0], /Bron: Rondo \| Naar: Sportlink\/voetbal.nl/);
  assert.deepEqual(photoEvents('{}'), []);
  assert.deepEqual(photoEvents('invalid'), []);
});
