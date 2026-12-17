// SQLite-backed Baileys auth state. One file per WhatsApp number, so the
// whole session travels as a single .sqlite file.
import { DatabaseSync } from 'node:sqlite';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

export function openAuth(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS wa (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));`);
  const get = db.prepare('SELECT data FROM wa WHERE kind=? AND id=?');
  const put = db.prepare('INSERT OR REPLACE INTO wa VALUES (?, ?, ?)');
  const del = db.prepare('DELETE FROM wa WHERE kind=? AND id=?');
  const clear = db.prepare("DELETE FROM wa WHERE kind!='creds'");
  const saved = get.get('creds', 'current');
  const creds = saved ? JSON.parse(saved.data, BufferJSON.reviver) : initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        async get(kind, ids) {
          const found = Object.create(null);
          for (const id of ids) {
            const row = get.get(kind, id);
            if (!row) continue;
            const value = JSON.parse(row.data, BufferJSON.reviver);
            found[id] = kind === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
          }
          return found;
        },
        async set(data) {
          db.exec('BEGIN IMMEDIATE');
          try {
            for (const [kind, entries] of Object.entries(data)) {
              for (const [id, value] of Object.entries(entries)) {
                if (value == null) del.run(kind, id);
                else put.run(kind, id, JSON.stringify(value, BufferJSON.replacer));
              }
            }
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
        },
        async clear() { clear.run(); },
      },
    },
    save() { put.run('creds', 'current', JSON.stringify(creds, BufferJSON.replacer)); },
    close() { db.close(); },
  };
}
