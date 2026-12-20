import { DatabaseSync } from 'node:sqlite';

// Store only public credential material, opaque identifiers and digests.
export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS owner (
      slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL,
      public_key TEXT NOT NULL, counter INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grants (
      authorization TEXT PRIMARY KEY, challenge TEXT UNIQUE NOT NULL,
      binding TEXT NOT NULL, nonce TEXT UNIQUE, spent INTEGER NOT NULL DEFAULT 0
    );
  `);
  return {
    close: () => db.close(),
    owner: () => db.prepare('SELECT id, public_key, counter FROM owner').get(),
    enroll: (id, key) => db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?,?,0)').run(id, key).changes === 1,
    pending: (challenge, binding) => db.prepare(
      'SELECT 1 FROM grants WHERE challenge=? AND binding=? AND nonce IS NULL'
    ).get(challenge, binding),
    begin: (authorization, challenge, binding) => db.prepare(
      'INSERT INTO grants(authorization,challenge,binding) VALUES(?,?,?)'
    ).run(authorization, challenge, binding),
    issue(authorization, challenge, binding, nonce, previous, next, fresh) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!fresh() || !db.prepare(
          'UPDATE grants SET nonce=? WHERE authorization=? AND challenge=? AND binding=? AND nonce IS NULL'
        ).run(nonce, authorization, challenge, binding).changes) throw Error('invalid grant');
        if (!db.prepare('UPDATE owner SET counter=? WHERE counter=?').run(next, previous).changes) {
          throw Error('stale credential');
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    consume(nonce, expires, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const used = now() < expires && db.prepare(
          'UPDATE grants SET spent=1 WHERE nonce=? AND spent=0'
        ).run(nonce).changes === 1;
        db.exec('COMMIT');
        return used;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
