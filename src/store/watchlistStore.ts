import { originOf, type WatchEntry, type Watchlist } from '../discovery/watchlist.js';
import type { Sql } from './sql.js';

/** Persists the watchlist to SQLite: load on start, flush changed entries periodically and on shutdown. */
export class WatchlistStore {
  /** @param skipCurve lean storage: tokens still on the bonding curve stay in memory only (Cloudflare Free row budget). */
  private lastFlushAt = 0;
  /**
   * @param skipCurve lean storage: tokens still on the bonding curve stay in memory only (Cloudflare Free row budget).
   * @param minFlushMs batch changes: an entry re-checked several times in this window is written once.
   */
  constructor(private db: Sql, private skipCurve = false, private minFlushMs = 0) {}

  private static UPSERT = `INSERT INTO watchlist (mint, state, next_check_at, origin_at, data, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(mint) DO UPDATE SET state = excluded.state, next_check_at = excluded.next_check_at,
        origin_at = excluded.origin_at, data = excluded.data, updated_at = excluded.updated_at`;

  load(maxAgeMs: number, now = Date.now()): WatchEntry[] {
    const rows = this.db.all<{ data: string }>('SELECT data FROM watchlist WHERE origin_at >= ?', now - maxAgeMs);
    return rows.map((r) => {
      const e = JSON.parse(r.data) as WatchEntry;
      // JSON can't hold Infinity: it round-trips as null.
      if (e.nextCheckAt === null || e.nextCheckAt === undefined) e.nextCheckAt = Infinity;
      return e;
    });
  }

  /** Writes every entry changed since the last flush in one transaction. Returns rows written. */
  flush(w: Watchlist, now = Date.now(), force = false): number {
    if (!force && now - this.lastFlushAt < this.minFlushMs) return 0;
    this.lastFlushAt = now;
    const mints = w.takeDirty();
    if (mints.length === 0) return 0;
    this.db.transaction(() => {
      for (const m of mints) {
        const e = w.get(m);
        if (!e) { this.db.run('DELETE FROM watchlist WHERE mint = ?', m); continue; }
        if (this.skipCurve && e.state === 'curve') continue;
        const next = Number.isFinite(e.nextCheckAt) ? e.nextCheckAt : null;
        this.db.run(WatchlistStore.UPSERT, m, e.state, next, Math.round(originOf(e)), JSON.stringify(e), now);
      }
    });
    return mints.length;
  }

  deleteOlderThan(maxAgeMs: number, now = Date.now()) {
    this.db.run("DELETE FROM watchlist WHERE origin_at < ? AND state != 'queued'", now - maxAgeMs);
  }
}
