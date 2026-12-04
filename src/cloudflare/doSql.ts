import type { Sql, SqlValue } from '../store/sql.js';
import type { DurableObjectStorage } from './types.js';

/** Durable Object SQLite (ctx.storage.sql) implementation of the Sql interface. */
export class DoSql implements Sql {
  private depth = 0;
  constructor(private storage: DurableObjectStorage) {}

  run(sql: string, ...params: SqlValue[]) { this.storage.sql.exec(sql, ...params).toArray(); }
  all<T>(sql: string, ...params: SqlValue[]) { return this.storage.sql.exec<T>(sql, ...params).toArray(); }
  get<T>(sql: string, ...params: SqlValue[]) { return this.storage.sql.exec<T>(sql, ...params).toArray()[0]; }
  script(sql: string) { this.storage.sql.exec(sql).toArray(); }

  transaction<T>(fn: () => T): T {
    // transactionSync can't nest; inner calls simply join the outer transaction.
    if (this.depth > 0) return fn();
    this.depth++;
    try { return this.storage.transactionSync(fn); } finally { this.depth--; }
  }
}
