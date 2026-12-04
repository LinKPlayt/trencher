import './quiet.js';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { migrate, type Sql, type SqlValue } from './sql.js';

// Loaded lazily (after ./quiet.js runs): a static ESM import would trigger Node 22's
// "SQLite is experimental" warning before any of our code can filter it.
const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** node:sqlite implementation of the Sql interface (prepared statements cached per SQL text). */
export class NodeSql implements Sql {
  private cache = new Map<string, StatementSync>();
  private depth = 0;

  constructor(readonly db: DatabaseSync) {}

  private stmt(sql: string) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }

  run(sql: string, ...params: SqlValue[]) { this.stmt(sql).run(...params); }
  all<T>(sql: string, ...params: SqlValue[]) { return this.stmt(sql).all(...params) as T[]; }
  get<T>(sql: string, ...params: SqlValue[]) { return this.stmt(sql).get(...params) as T | undefined; }
  script(sql: string) { this.db.exec(sql); }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN');
    this.depth++;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth--;
    }
  }

  close() { this.cache.clear(); this.db.close(); }
}

/** Opens (and migrates) the SQLite database file. Use ':memory:' for tests. */
export function openDb(path: string): NodeSql {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new sqlite.DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  // Databases created before the _meta table tracked their version in user_version.
  const legacy = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const sql = new NodeSql(db);
  migrate(sql, legacy);
  return sql;
}
