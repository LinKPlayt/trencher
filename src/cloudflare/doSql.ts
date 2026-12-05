import type { Sql, SqlValue } from '../store/sql.js';
import type { DurableObjectStorage, SqlCursor } from './types.js';

/** Sql adapter over Durable Object SQLite storage (synchronous, like node:sqlite). */
export class DoSql implements Sql {
  private depth = 0;
  /** Called with the billed rows of every statement (usage meter). */
  onRows?: (read: number, written: number) => void;
  /** Rows written per statement shape since start (diagnostics: what costs the most). */
  readonly writesBy = new Map<string, number>();
  constructor(private storage: DurableObjectStorage) {}

  private exec<T>(sql: string, params: SqlValue[]): T[] {
    const c: SqlCursor<T> = this.storage.sql.exec<T>(sql, ...params);
    const rows = c.toArray();
    const w = c.rowsWritten ?? 0;
    this.onRows?.(c.rowsRead ?? 0, w);
    if (w > 0) {
      const key = sql.replace(/\s+/g, ' ').trim().slice(0, 48);
      this.writesBy.set(key, (this.writesBy.get(key) ?? 0) + w);
    }
    return rows;
  }

  run(sql: string, ...params: SqlValue[]) { this.exec(sql, params); }
  all<T>(sql: string, ...params: SqlValue[]) { return this.exec<T>(sql, params); }
  get<T>(sql: string, ...params: SqlValue[]) { return this.exec<T>(sql, params)[0]; }
  script(sql: string) { this.exec(sql, []); }

  transaction<T>(fn: () => T): T {
    // transactionSync can't nest; inner calls simply join the outer transaction.
    if (this.depth > 0) return fn();
    this.depth++;
    try { return this.storage.transactionSync(fn); } finally { this.depth--; }
  }
}
