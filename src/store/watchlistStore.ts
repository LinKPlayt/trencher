import { originOf, type WatchEntry, type Watchlist } from '../discovery/watchlist.js';
import { tx, type DatabaseSync } from './db.js';

/** Persists the watchlist to SQLite: load on start, flush changed entries periodically and on shutdown. */
export class WatchlistStore {
  private upsert;
  private del;

  constructor(private db: DatabaseSync) {
    this.upsert = db.prepare(`INSERT INTO watchlist (mint, state, next_check_at, origin_at, data, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(mint) DO UPDATE SET state = excluded.state, next_check_at = excluded.next_check_at,
        origin_at = excluded.origin_at, data = excluded.data, updated_at = excluded.updated_at`);
    this.del = db.prepare('DELETE FROM watchlist WHERE mint = ?');
  }

  load(maxAgeMs: number, now = Date.now()): WatchEntry[] {
    const rows = this.db.prepare('SELECT data FROM watchlist WHERE origin_at >= ?').all(now - maxAgeMs) as { data: string }[];
    return rows.map((r) => {
      const e = JSON.parse(r.data) as WatchEntry;
      // JSON can't hold Infinity: it round-trips as null.
      if (e.nextCheckAt === null || e.nextCheckAt === undefined) e.nextCheckAt = Infinity;
      return e;
    });
  }

  /** Writes every entry changed since the last flush in one transaction. Returns rows written. */
  flush(w: Watchlist, now = Date.now()): number {
    const mints = w.takeDirty();
    if (mints.length === 0) return 0;
    tx(this.db, () => {
      for (const m of mints) {
        const e = w.get(m);
        if (!e) { this.del.run(m); continue; }
        const next = Number.isFinite(e.nextCheckAt) ? e.nextCheckAt : null;
        this.upsert.run(m, e.state, next, Math.round(originOf(e)), JSON.stringify(e), now);
      }
    });
    return mints.length;
  }

  deleteOlderThan(maxAgeMs: number, now = Date.now()) {
    this.db.prepare("DELETE FROM watchlist WHERE origin_at < ? AND state != 'queued'").run(now - maxAgeMs);
  }
}
