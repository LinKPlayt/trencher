import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CreatorRegistry, type RugEvent } from '../src/discovery/creators.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { withCreatorIntel } from '../src/discovery/launchInfo.js';
import { parseRug, SseParser } from '../src/discovery/rugFeed.js';
import type { LaunchEvent } from '../src/discovery/types.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { createRequire } from 'node:module';
import { openDb } from '../src/store/db.js';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/store/schema.js';
import { schemaVersion } from '../src/store/sql.js';
import { WatchlistStore } from '../src/store/watchlistStore.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;
const opts = { entryOnBondingCurve: false, minAgeMs: 10 * MIN, maxAgeMs: 72 * HOUR, maxEntries: 1000, maxChecks: 12 };
const ev = (kind: LaunchEvent['kind'], mint: string, at: number, extra: Partial<LaunchEvent> = {}): LaunchEvent =>
  ({ kind, mint, source: 'chain', platform: 'pump.fun', detectedAt: at, eventAt: at, ...extra });
const rug = (mint: string, creator: string | undefined, extra: Partial<RugEvent> = {}): RugEvent =>
  ({ mint, creator, ruggedAt: NOW, manyRugged: false, source: 'rugcheck-feed', ...extra });
const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'trencher-')), 'test.db');

describe('SQLite store', () => {
  it('migrates a fresh database and is idempotent on reopen', () => {
    const path = tmpDb();
    openDb(path).close();
    const db = openDb(path);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  });

  it('upgrades a database created before the _meta table (PRAGMA user_version 2)', () => {
    const path = tmpDb();
    const raw = new (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(path);
    raw.exec(MIGRATIONS[1]! + MIGRATIONS[2]! + 'PRAGMA user_version = 2;');
    raw.exec("INSERT INTO rugs (mint, rugged_at, many_rugged, source) VALUES ('R', 1, 0, 'rugcheck-feed')");
    raw.close();
    const db = openDb(path);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM rugs')!.n).toBe(1); // data kept
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM positions')!.n).toBe(0); // v3 tables exist
  });
});

describe('Watchlist persistence', () => {
  it('round-trips entries (incl. Infinity next-check) across a restart', () => {
    const path = tmpDb();
    const w1 = new Watchlist(opts);
    w1.ingest(ev('launch', 'A', NOW - HOUR, { creator: 'Dev', symbol: 'AAA', devBuySol: 1.5 }));
    w1.ingest(ev('graduation', 'A', NOW - 30 * MIN));
    w1.ingest(ev('launch', 'Curve', NOW - HOUR));
    w1.ingest(ev('listing', 'Dead', NOW - HOUR));
    w1.drop('Dead', 'permanent: freeze_authority');
    const store1 = new WatchlistStore(openDb(path));
    expect(store1.flush(w1, NOW)).toBe(3);
    expect(store1.flush(w1, NOW)).toBe(0); // nothing dirty

    const w2 = new Watchlist(opts);
    w2.restore(new WatchlistStore(openDb(path)).load(opts.maxAgeMs, NOW), NOW);
    expect(w2.size).toBe(3);
    expect(w2.get('A')).toMatchObject({ state: 'queued', creator: 'Dev', symbol: 'AAA', devBuySol: 1.5, graduatedAt: NOW - 30 * MIN });
    expect(w2.get('Curve')!.nextCheckAt).toBe(Infinity);
    expect(w2.get('Dead')).toMatchObject({ state: 'dropped', lastReason: 'permanent: freeze_authority' });
    expect(w2.due(NOW).map((e) => e.mint)).toEqual(['A']);
  });

  it('persists deletions and skips expired entries on load', () => {
    const path = tmpDb();
    const store = new WatchlistStore(openDb(path));
    const w = new Watchlist({ ...opts, maxEntries: 1 });
    w.ingest(ev('launch', 'Old', NOW - 100 * HOUR));
    w.ingest(ev('launch', 'New', NOW)); // evicts Old
    store.flush(w, NOW);
    expect(store.load(opts.maxAgeMs, NOW).map((e) => e.mint)).toEqual(['New']);
  });
});

describe('CreatorRegistry', () => {
  it('counts observed + RugCheck history, deduped by mint', () => {
    const c = new CreatorRegistry(undefined, NOW);
    c.recordLaunch('Dev', 'm1', NOW - HOUR);
    c.recordHistory('Dev', [
      { mint: 'm1', createdAt: new Date(NOW - HOUR).toISOString() }, // duplicate of observed
      { mint: 'm2', createdAt: new Date(NOW - 2 * HOUR).toISOString() },
      { mint: 'm3', createdAt: new Date(NOW - 30 * HOUR).toISOString() }, // outside 24h
      { mint: '', createdAt: 'garbage' },
    ]);
    expect(c.profile('Dev', NOW)).toMatchObject({ launches24h: 2, knownLaunches: 3, rugs: 0, manyRugged: false });
  });

  it('tracks rugs per creator, merging the manyRugged flag', () => {
    const c = new CreatorRegistry(undefined, NOW);
    expect(c.recordRug(rug('r1', 'Bad'))).toBe(true);
    expect(c.recordRug(rug('r1', 'Bad', { manyRugged: true }))).toBe(false); // same mint again
    c.recordRug(rug('r2', 'Bad'));
    c.recordRug(rug('r3', undefined)); // no creator: token still known as rugged
    expect(c.profile('Bad', NOW)).toMatchObject({ rugs: 2, manyRugged: true });
    expect(c.isRugged('r3')).toBeDefined();
    expect(c.isRugged('clean')).toBeUndefined();
  });

  it('survives a restart via SQLite', () => {
    const path = tmpDb();
    const c1 = new CreatorRegistry(openDb(path), NOW - 5 * HOUR);
    c1.recordLaunch('Dev', 'm1', NOW - 5 * HOUR);
    c1.recordHistory('Dev', [{ mint: 'm2', createdAt: new Date(NOW - HOUR).toISOString() }]);
    c1.recordRug(rug('m1', 'Dev', { manyRugged: true }));

    const c2 = new CreatorRegistry(openDb(path), NOW);
    expect(c2.profile('Dev', NOW)).toMatchObject({ launches24h: 2, knownLaunches: 2, rugs: 1, manyRugged: true });
    expect(c2.isRugged('m1')).toBeDefined();
    // Live-observation coverage resumes from the first persisted observed launch.
    expect(c2.observedHours(NOW)).toBeCloseTo(5);
  });
});

describe('launch context enrichment', () => {
  it('adds creator reputation and token rug status', () => {
    const c = new CreatorRegistry(undefined, NOW);
    c.recordLaunch('Dev', 'T', NOW);
    c.recordRug(rug('Old', 'Dev'));
    const info = withCreatorIntel({ platform: 'pump.fun', creator: 'Dev' }, 'T', c, NOW);
    expect(info).toMatchObject({ creatorLaunches24h: 1, creatorRugs: 1, creatorManyRugged: false, tokenRugged: false });
    expect(withCreatorIntel({ platform: 'x' }, 'Old', c, NOW).tokenRugged).toBe(true);
  });
});

describe('rug feed', () => {
  it('parses ticker / SSE items (unix seconds -> ms)', () => {
    expect(parseRug({ mint: 'M', creator: 'C', ruggedAt: 1796414630, timeToRugMinutes: 10, liquidityPulledUSD: 12931.3, manyRugged: false, platform: 'pump_fun' }))
      .toEqual({ mint: 'M', creator: 'C', ruggedAt: 1796414630000, timeToRugMinutes: 10, liquidityPulledUsd: 12931.3, manyRugged: false, platform: 'pump_fun', source: 'rugcheck-feed' });
    expect(parseRug({ mint: 'M' })).toBeNull();
  });

  it('SSE parser handles split chunks, heartbeats and multi-line data', () => {
    const p = new SseParser();
    expect(p.push('data: {"a":')).toEqual([]);
    expect(p.push('1}\n\n: heartbeat\n\ndata: {"b":\ndata: 2}\n\n')).toEqual(['{"a":1}', '{"b":\n2}']);
  });

  it('hub drops rugged tokens from the watchlist and never re-queues them', () => {
    const w = new Watchlist(opts);
    const hub = new DiscoveryHub([], w, { creators: new CreatorRegistry(undefined, NOW) });
    const seen: boolean[] = [];
    hub.onRug((_r, isNew) => seen.push(isNew));
    hub.ingest(ev('listing', 'X', NOW));
    hub.ingestRug(rug('X', 'Dev'));
    hub.ingestRug(rug('X', 'Dev'));
    expect(w.get('X')!.state).toBe('dropped');
    expect(seen).toEqual([true, false]);
    // A later graduation event for a known-rugged token must not revive it.
    hub.ingestRug(rug('Y', 'Dev'));
    hub.ingest(ev('graduation', 'Y', NOW));
    expect(w.get('Y')!.state).toBe('dropped');
  });
});
