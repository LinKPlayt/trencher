import './quiet.js';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncT } from 'node:sqlite';

// Loaded lazily (after ./quiet.js runs): a static ESM import would trigger Node 22's
// "SQLite is experimental" warning before any of our code can filter it.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = DatabaseSyncT;

const SCHEMA_VERSION = 2;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE watchlist (
      mint          TEXT PRIMARY KEY,
      state         TEXT NOT NULL,
      next_check_at REAL,
      origin_at     INTEGER NOT NULL,
      data          TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX watchlist_due ON watchlist(state, next_check_at);

    -- Every launch we know of, per creator: observed live, or learned from RugCheck creatorTokens.
    CREATE TABLE creator_launches (
      creator     TEXT NOT NULL,
      mint        TEXT NOT NULL,
      launched_at INTEGER NOT NULL,
      source      TEXT NOT NULL,
      PRIMARY KEY (creator, mint)
    );
    CREATE INDEX creator_launches_time ON creator_launches(launched_at);

    -- Confirmed rugs (RugCheck live rug feed, or reports flagged rugged).
    CREATE TABLE rugs (
      mint                 TEXT PRIMARY KEY,
      creator              TEXT,
      rugged_at            INTEGER NOT NULL,
      platform             TEXT,
      time_to_rug_min      REAL,
      liquidity_pulled_usd REAL,
      many_rugged          INTEGER NOT NULL DEFAULT 0,
      source               TEXT NOT NULL
    );
    CREATE INDEX rugs_creator ON rugs(creator);
  `,
  2: `
    -- Who funded each wallet (first SOL inflow), cached: a wallet's funder never changes.
    CREATE TABLE wallets (
      address         TEXT PRIMARY KEY,
      funder          TEXT,
      funded_at       INTEGER,
      funded_lamports INTEGER,
      tx_count        INTEGER NOT NULL,
      first_seen_at   INTEGER,
      checked_at      INTEGER NOT NULL
    );
    CREATE INDEX wallets_funder ON wallets(funder);

    -- Early (first-blocks) buyers per launch: used to spot generic sniper bots across creators.
    CREATE TABLE early_buys (
      wallet  TEXT NOT NULL,
      mint    TEXT NOT NULL,
      creator TEXT,
      at      INTEGER NOT NULL,
      PRIMARY KEY (wallet, mint)
    );
    CREATE INDEX early_buys_at ON early_buys(at);
  `,
};

/** Opens (and migrates) the SQLite database. Use ':memory:' for tests. */
export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export type { DatabaseSync };
