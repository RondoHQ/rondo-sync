'use strict';

const SqliteStore = require('fastify-session-better-sqlite3-store');

// @fastify/session 11.2 persists a generation with each session. Check and update in
// one SQL statement so an older request cannot undo logout or regeneration.
class SessionStore extends SqliteStore {
  constructor(db) {
    super(db);
    this.updateCurrent = db.prepare(`
      UPDATE session SET expires = ?, session = ?
      WHERE sid = ?
        AND coalesce(json_extract(session, '$.__fastifySessionMetadata.generation'), sid) = ?
        AND expires > ?
    `);
  }

  compareAndSet(id, generation, session, callback) {
    let error = null;
    try {
      const result = this.updateCurrent.run(
        session.cookie._expires.toISOString(), JSON.stringify(session),
        id, generation, new Date().toISOString()
      );
      if (!result.changes) {
        error = Object.assign(new Error('Missing or stale session'), { code: 'ENOENT' });
      }
    } catch (err) {
      error = err;
    }
    callback(error);
  }
}

module.exports = SessionStore;
