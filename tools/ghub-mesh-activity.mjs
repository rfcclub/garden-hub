// Who sent to whom, and when, from the local mesh daemon's database. Used by the
// paired client's live map. Metadata only: message content is never selected.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const FIRST_WINDOW_MS = 60_000;
const MAX_ROWS = 200;
const REPLY_TWIN_MS = 250;
const CURSOR = /^(\d{1,15})\.(\d{1,15})$/;
// The identity the mesh command line sends under; it is not an agent.
const NOT_AGENTS = new Set(['mesh-service@local']);

const SENT = `SELECT coalesce(origin_endpoint_id, sender_endpoint_id) AS "from",
  target_endpoint_id AS "to", created_at AS "at" FROM realtime_conversations`;
const REPLIED = `SELECT c.target_endpoint_id AS "from",
  coalesce(c.origin_endpoint_id, c.sender_endpoint_id) AS "to", e.created_at AS "at"
  FROM realtime_events e JOIN realtime_conversations c ON c.conversation_id = e.conversation_id
  WHERE e.type = 'replied'`;

/** Returns `null` when there is no readable mesh database. */
export function readMeshActivity(dbPath, since, now = Date.now()) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const top = table => Number(db.prepare(`SELECT coalesce(max(rowid), 0) AS n FROM ${table}`).get().n);
    const sentTop = top('realtime_conversations');
    const replyTop = top('realtime_events');
    const seen = CURSOR.exec(since ?? '');
    const from = new Date(now - FIRST_WINDOW_MS).toISOString();
    let sent;
    let replied;
    let cursor = `${sentTop}.${replyTop}`;
    if (seen) {
      // Oldest first, so a burst larger than one page continues on the next poll.
      sent = db.prepare(`${SENT.replace('SELECT', 'SELECT rowid AS "id",')} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ${MAX_ROWS}`)
        .all(Number(seen[1]), sentTop);
      replied = db.prepare(`${REPLIED.replace('SELECT', 'SELECT e.rowid AS "id",')} AND e.rowid > ? AND e.rowid <= ? ORDER BY e.rowid LIMIT ${MAX_ROWS}`)
        .all(Number(seen[2]), replyTop);
      cursor = `${sent.length ? sent.at(-1).id : seen[1]}.${replied.length ? replied.at(-1).id : seen[2]}`;
    } else {
      sent = db.prepare(`${SENT} WHERE created_at >= ? ORDER BY rowid DESC LIMIT ${MAX_ROWS}`).all(from);
      replied = db.prepare(`${REPLIED} AND e.created_at >= ? ORDER BY e.rowid DESC LIMIT ${MAX_ROWS}`).all(from);
    }
    // A reply is stored as an event and as a new conversation a few ms apart: report it once.
    // Each reply hides at most one conversation, so a separate exchange stays visible.
    const open = [...replied];
    const twins = new Set(sent.filter(row => {
      const i = open.findIndex(reply => reply.from === row.from && reply.to === row.to
        && Math.abs(Date.parse(reply.at) - Date.parse(row.at)) <= REPLY_TWIN_MS);
      if (i < 0) return false;
      open.splice(i, 1);
      return true;
    }));
    const events = [...sent.filter(row => !twins.has(row)), ...replied]
      .map(row => ({ from: row.from, to: row.to, at: row.at }))
      .filter(event => !NOT_AGENTS.has(event.from) && !NOT_AGENTS.has(event.to))
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(seen ? 0 : -MAX_ROWS);
    const agents = db.prepare(`SELECT address FROM realtime_endpoints
      WHERE enabled = 1 AND lease_expires_at > ? ORDER BY address LIMIT ${MAX_ROWS}`)
      .all(new Date(now).toISOString())
      .filter(row => !NOT_AGENTS.has(row.address))
      .map(row => ({ id: row.address, online: true }));
    return { cursor, agents, events };
  } catch {
    return null; // another schema, or the file is not a database
  } finally {
    db?.close();
  }
}
