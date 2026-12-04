import { MIGRATIONS, SCHEMA_VERSION } from './schema.js';

/**
 * Minimal synchronous SQL interface, implemented by:
 *   - Node:        node:sqlite DatabaseSync (src/store/db.ts)
 *   - Cloudflare:  Durable Object storage.sql (src/cloudflare/doSql.ts)
 * Everything stateful in the core talks to this, never to a concrete driver.
 */
export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface Sql {
  /** Execute one statement with bound parameters. */
  run(sql: string, ...params: SqlValue[]): void;
  /** All rows of a query. */
  all<T = Row>(sql: string, ...params: SqlValue[]): T[];
  /** First row of a query, or undefined. */
  get<T = Row>(sql: string, ...params: SqlValue[]): T | undefined;
  /** Execute a multi-statement script without parameters (migrations). */
  script(sql: string): void;
  /** Run fn atomically. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T;
}

/**
 * Brings the schema up to date. The version lives in a `_meta` table (Durable Objects don't allow
 * PRAGMA user_version); `legacyVersion` lets Node databases created before that be picked up.
 */
export function migrate(sql: Sql, legacyVersion = 0): number {
  sql.script('CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const row = sql.get<{ value: string }>("SELECT value FROM _meta WHERE key = 'schema_version'");
  let current = row ? Number(row.value) : legacyVersion;
  for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
    sql.transaction(() => {
      sql.script(MIGRATIONS[v]!);
      sql.run("INSERT INTO _meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(v));
    });
    current = v;
  }
  if (!row && legacyVersion === current) {
    sql.run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('schema_version', ?)", String(current));
  }
  return current;
}

export function schemaVersion(sql: Sql): number {
  return Number(sql.get<{ value: string }>("SELECT value FROM _meta WHERE key = 'schema_version'")?.value ?? 0);
}

/** Small typed key/value store on top of the `kv` table (controls, cash balance, counters). */
export class KeyValue {
  constructor(private sql: Sql) {}

  get<T>(key: string): T | undefined {
    const r = this.sql.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key);
    return r ? (JSON.parse(r.value) as T) : undefined;
  }

  set(key: string, value: unknown, now = Date.now()) {
    this.sql.run(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      key, JSON.stringify(value), now,
    );
  }

  delete(key: string) {
    this.sql.run('DELETE FROM kv WHERE key = ?', key);
  }
}
