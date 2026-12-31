import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    const rooms = Number(db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n);
    const messages = Number(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n);
    return { file, integrityOk: integrity.length === 1 && integrity[0] === 'ok', integrity, rooms, messages };
  } finally {
    db.close();
  }
}

try {
  const files = process.argv.slice(2).map((p) => path.resolve(p));
  if (files.length !== 2) throw new Error('usage: verify_agent_room_data.mjs <source-db> <target-db>');
  const source = inspect(files[0]);
  const target = inspect(files[1]);
  const countsMatch = source.rooms === target.rooms && source.messages === target.messages;
  const ok = source.integrityOk && target.integrityOk && countsMatch;
  console.log(JSON.stringify({ ok, countsMatch, source, target }));
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
}
