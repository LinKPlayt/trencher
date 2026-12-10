import type { EarlyActivity, FilterResult } from '../types.js';
import type { LaunchEvent, SourceId } from './types.js';

export type WatchState = 'curve' | 'queued' | 'dropped';

export interface WatchEntry {
  mint: string;
  symbol?: string;
  name?: string;
  platform: string;
  creator?: string;
  devBuySol?: number;
  tokenProgram?: string;
  pool?: string;
  launchedAt?: number;
  graduatedAt?: number;
  listedAt?: number;
  firstSeenAt: number;
  devWallets?: string[];
  /** Create transaction (pump.fun launch): lets early trades be rebuilt from blocks later. */
  createSignature?: string;
  createSlot?: number;
  /** First-blocks trading record (live chain stream, or rebuilt from blocks). */
  early?: EarlyActivity;
  sources: SourceId[];
  state: WatchState;
  nextCheckAt: number;
  checks: number;
  lastReason?: string;
}

export interface WatchlistOpts {
  /** Screen tokens while still on the bonding curve (default false: wait for graduation/listing). */
  entryOnBondingCurve: boolean;
  /** A pair must be at least this old before the first check (mirrors the token_age filter). */
  minAgeMs: number;
  /** Stop watching after this age. */
  maxAgeMs: number;
  /** Max entries kept; oldest bonding-curve entries are evicted first. */
  maxEntries: number;
  maxChecks: number;
}

/**
 * Filters whose failure is effectively permanent for a token. Everything else
 * (age, liquidity, holders, RugCheck "danger" items like low liquidity) can improve - retry later.
 */
export const PERMANENT_FAILURES = new Set([
  'not_rugged', 'mint_authority', 'freeze_authority', 'token_extensions', 'serial_creator',
  'creator_rugs', 'rug_feed', 'funding_cluster',
]);

/**
 * Drop reasons a graduation overrides: the token gets a new AMM pool, so being thin, slow or past its checks on the
 * bonding curve says nothing about it any more. Rugs, permanent filter failures and our own trades stay dropped.
 */
const REVIVED_BY_GRADUATION = /^(max checks|too old|dead pool)/;

const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;

export const originOf = (e: WatchEntry) => e.graduatedAt ?? e.listedAt ?? e.launchedAt ?? e.firstSeenAt;

export class Watchlist {
  private entries = new Map<string, WatchEntry>();
  /** Mints changed (or deleted) since the last persistence flush. */
  private dirty = new Set<string>();

  constructor(private o: WatchlistOpts) {}

  /** Restore entries (e.g. from the database). Entries past max age are skipped. */
  restore(entries: WatchEntry[], now = Date.now()) {
    for (const e of entries) {
      if (now - originOf(e) > this.o.maxAgeMs) continue;
      this.entries.set(e.mint, e);
    }
  }

  /** Returns and clears the set of changed mints. Missing from get() => deleted. */
  takeDirty(): string[] {
    const d = [...this.dirty];
    this.dirty.clear();
    return d;
  }

  private touch(mint: string) { this.dirty.add(mint); }

  get(mint: string) { return this.entries.get(mint); }
  get size() { return this.entries.size; }

  /** Merges a discovery event. Returns the entry and whether this mint was new. */
  ingest(e: LaunchEvent): { entry: WatchEntry; isNew: boolean } {
    const at = e.eventAt ?? e.detectedAt;
    let entry = this.entries.get(e.mint);
    const isNew = !entry;
    if (!entry) {
      entry = { mint: e.mint, platform: e.platform, firstSeenAt: e.detectedAt, sources: [], state: 'curve', nextCheckAt: Infinity, checks: 0 };
      this.entries.set(e.mint, entry);
      this.evictIfFull();
    }
    this.touch(e.mint);
    if (!entry.sources.includes(e.source)) entry.sources.push(e.source);
    entry.symbol ??= e.symbol;
    entry.name ??= e.name;
    entry.creator ??= e.creator;
    entry.devBuySol ??= e.devBuySol;
    entry.tokenProgram ??= e.tokenProgram;
    entry.pool ??= e.pool;
    if (e.devWallets?.length) entry.devWallets = [...new Set([...(entry.devWallets ?? []), ...e.devWallets])];
    if (entry.platform === 'dexscreener' && e.platform !== 'dexscreener') entry.platform = e.platform;
    if (entry.state === 'dropped') {
      if (!(e.kind === 'graduation' && entry.graduatedAt === undefined && REVIVED_BY_GRADUATION.test(entry.lastReason ?? ''))) {
        // Still remember when it graduated: a graduation play holding it (dropped as 'bought') sells on this.
        if (e.kind === 'graduation') entry.graduatedAt ??= at;
        return { entry, isNew };
      }
      entry.state = 'curve';
      entry.checks = 0;
    }

    // Only the FIRST sighting of each kind schedules a check. Repeats (a second source, a poller that
    // forgot what it saw after a restart) must not reset the backoff, or the same token gets re-screened
    // every tick, burning API rate limits and duplicating journal rows.
    switch (e.kind) {
      case 'launch': {
        const first = entry.launchedAt === undefined;
        entry.launchedAt ??= at;
        entry.createSignature ??= e.signature;
        entry.createSlot ??= e.slot;
        if (first && this.o.entryOnBondingCurve) this.queue(entry, at + this.o.minAgeMs);
        break;
      }
      case 'graduation': {
        const first = entry.graduatedAt === undefined;
        entry.graduatedAt ??= at;
        // The AMM pool is brand new: wait out the post-migration dump before the first check.
        if (first) this.queue(entry, entry.graduatedAt + this.o.minAgeMs);
        break;
      }
      case 'listing': {
        const first = entry.listedAt === undefined;
        entry.listedAt ??= at;
        if (first) this.queue(entry, e.detectedAt);
        break;
      }
    }
    return { entry, isNew };
  }

  private queue(entry: WatchEntry, at: number) {
    if (entry.state === 'queued') {
      // Before its first check, a new sighting may bring the check forward; after that, the backoff stands.
      if (entry.checks === 0) entry.nextCheckAt = Math.min(entry.nextCheckAt, at);
      return;
    }
    entry.state = 'queued';
    entry.nextCheckAt = at;
  }

  /** Queued entries whose check time has come. Graduations first (best entries), then oldest-due. */
  due(now = Date.now(), limit = 30): WatchEntry[] {
    const out: WatchEntry[] = [];
    for (const e of this.entries.values()) if (e.state === 'queued' && e.nextCheckAt <= now) out.push(e);
    const grad = (e: WatchEntry) => (e.graduatedAt !== undefined ? 1 : 0);
    out.sort((a, b) => grad(b) - grad(a) || a.nextCheckAt - b.nextCheckAt);
    return out.slice(0, limit);
  }

  /**
   * A token that is only too young: check again once it is old enough, without spending one of its limited checks
   * (a 90-minute age gate would otherwise use most of them on waiting). Returns false if the entry is gone or dropped.
   */
  deferUntil(mint: string, at: number, reason: string, now = Date.now()): boolean {
    const e = this.entries.get(mint);
    if (!e || e.state === 'dropped') return false;
    if (at - originOf(e) > this.o.maxAgeMs) { this.drop(e, 'too old'); return false; }
    this.touch(mint);
    e.lastReason = reason;
    e.state = 'queued';
    e.nextCheckAt = Math.max(at, now + 60_000);
    return true;
  }

  /** Record a screening outcome and decide what happens next. */
  recordCheck(mint: string, failed: FilterResult[], now = Date.now()): WatchState {
    const e = this.entries.get(mint);
    if (!e) return 'dropped';
    this.touch(mint);
    e.checks++;
    const hardFails = failed.filter((f) => f.severity === 'hard');
    e.lastReason = hardFails.map((f) => f.id).join(',') || 'passed';
    const origin = originOf(e);

    if (hardFails.some((f) => PERMANENT_FAILURES.has(f.id))) return this.drop(e, `permanent: ${e.lastReason}`);
    if (now - origin > this.o.maxAgeMs) return this.drop(e, 'too old');
    if (e.checks >= this.o.maxChecks) return this.drop(e, 'max checks');

    // Passed-but-not-bought and transient failures both get re-checked with backoff.
    e.nextCheckAt = now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (e.checks - 1));
    return e.state;
  }

  /** Stop watching (e.g. we bought it, or it failed permanently). */
  drop(e: WatchEntry | string, reason: string): WatchState {
    const entry = typeof e === 'string' ? this.entries.get(e) : e;
    if (!entry) return 'dropped';
    this.touch(entry.mint);
    entry.state = 'dropped';
    entry.lastReason = reason;
    entry.nextCheckAt = Infinity;
    return 'dropped';
  }

  /** Attach the early-trading record when its window closes. */
  setEarly(mint: string, early: EarlyActivity) {
    const e = this.entries.get(mint);
    if (!e) return;
    e.early = early;
    this.touch(mint);
  }

  /** Allow a dropped/curve token to be screened again at `at` (e.g. after a re-entry cooldown). */
  requeue(mint: string, at: number) {
    const e = this.entries.get(mint);
    if (!e) return;
    this.touch(mint);
    e.state = 'queued';
    e.nextCheckAt = at;
    e.checks = 0;
  }

  /** Remove stale entries. */
  prune(now = Date.now()) {
    for (const [m, e] of this.entries) {
      if (now - originOf(e) > this.o.maxAgeMs && e.state !== 'queued') { this.entries.delete(m); this.touch(m); }
    }
  }

  counts() {
    const c = { curve: 0, queued: 0, dropped: 0, graduated: 0 };
    for (const e of this.entries.values()) { c[e.state]++; if (e.graduatedAt !== undefined) c.graduated++; }
    return c;
  }

  private evictIfFull() {
    if (this.entries.size <= this.o.maxEntries) return;
    // Map preserves insertion order: evict the oldest non-queued entries first.
    for (const [m, e] of this.entries) {
      if (e.state !== 'queued') { this.entries.delete(m); this.touch(m); if (this.entries.size <= this.o.maxEntries) return; }
    }
    const first = this.entries.keys().next().value;
    if (first) { this.entries.delete(first); this.touch(first); }
  }
}
