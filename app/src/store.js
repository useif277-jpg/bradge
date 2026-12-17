// Send bookkeeping: spacing, daily cap, per-number limits, and a short
// duplicate window so a retried request cannot send twice.
import { DatabaseSync } from 'node:sqlite';

export const LIMITS = Object.freeze({
  spacingSeconds: 8,
  perNumberSeconds: 60,
  perNumberHour: 5,
  globalDay: 60,
  duplicateSeconds: 120,
});

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, at INTEGER NOT NULL, phone TEXT NOT NULL, code TEXT NOT NULL, sender TEXT, acked INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS sends_at ON sends(at);
    CREATE INDEX IF NOT EXISTS sends_phone ON sends(phone, at);`);
  const count = db.prepare('SELECT count(*) AS n FROM sends WHERE at > ?');
  const countPhone = db.prepare('SELECT count(*) AS n FROM sends WHERE phone = ? AND at > ?');
  const lastGlobal = db.prepare('SELECT max(at) AS t FROM sends');
  const dup = db.prepare('SELECT id FROM sends WHERE phone = ? AND code = ? AND at > ? ORDER BY at DESC LIMIT 1');
  const insert = db.prepare('INSERT OR REPLACE INTO sends VALUES (?, ?, ?, ?, ?, 0)');
  const markAcked = db.prepare('UPDATE sends SET acked = 1 WHERE id = ?');
  const purge = db.prepare('DELETE FROM sends WHERE at <= ?');

  return {
    // Returns { wait } in seconds when the request must be refused, or { duplicate }.
    reserve({ phone, code, id, now }) {
      const seen = dup.get(phone, code, now - LIMITS.duplicateSeconds * 1000);
      if (seen) return { duplicate: seen.id };
      const since = now - DAY;
      if (count.get(since).n >= LIMITS.globalDay) return { wait: Math.ceil(LIMITS.spacingSeconds) };
      const last = lastGlobal.get().t;
      if (last != null && now - last < LIMITS.spacingSeconds * 1000) {
        return { wait: Math.ceil((LIMITS.spacingSeconds * 1000 - (now - last)) / 1000) };
      }
      if (countPhone.get(phone, now - LIMITS.perNumberSeconds * 1000).n >= 1) {
        return { wait: Math.ceil(LIMITS.perNumberSeconds) };
      }
      if (countPhone.get(phone, now - HOUR).n >= LIMITS.perNumberHour) {
        return { wait: Math.ceil(HOUR / 1000) };
      }
      insert.run(id, now, phone, code, null);
      return {};
    },
    setSender(id, sender) { db.prepare('UPDATE sends SET sender = ? WHERE id = ?').run(sender, id); },
    acked(id) { markAcked.run(id); },
    cleanup(now) { purge.run(now - 2 * DAY); },
    close() { db.close(); },
  };
}
