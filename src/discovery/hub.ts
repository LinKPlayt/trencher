import { log } from '../logger.js';
import type { EarlyTradeTracker } from '../bundles/earlyTracker.js';
import type { SniperRegistry } from '../bundles/snipers.js';
import type { WatchlistStore } from '../store/watchlistStore.js';
import { CreatorRegistry, type RugEvent } from './creators.js';
import type { RugFeed } from './rugFeed.js';
import type { DiscoverySource, LaunchEvent, SourceId, SourceStats } from './types.js';
import { Watchlist, type WatchEntry } from './watchlist.js';
import { type Timer, unref } from '../timers.js';

export interface HubStats {
  sources: Record<string, SourceStats & { firstSightings: number }>;
  rugFeed?: { connected: boolean; events: number; reconnects: number };
  watchlist: ReturnType<Watchlist['counts']> & { total: number };
  creatorsTracked: number;
  rugsKnown: number;
  earlyWindows?: { open: number; closed: number };
  launches: number;
  graduations: number;
}

export interface HubOptions {
  creators?: CreatorRegistry;
  rugFeed?: (onRug: (r: RugEvent) => void) => RugFeed;
  store?: WatchlistStore;
  flushIntervalMs?: number;
  maxAgeMs?: number;
  early?: EarlyTradeTracker;
  snipers?: SniperRegistry;
}

/**
 * Fans in every discovery source, de-duplicates sightings of the same event across sources,
 * tracks creator reputation (launches + rugs), feeds the watchlist, and persists it.
 */
export class DiscoveryHub {
  readonly creators: CreatorRegistry;
  private firstSightings = new Map<SourceId, number>();
  /** `${kind}:${mint}` -> first time any source reported it */
  private seenEvents = new Map<string, number>();
  private launches = 0;
  private graduations = 0;
  private timers: Timer[] = [];
  private listeners: ((e: LaunchEvent, entry: WatchEntry, first: boolean) => void)[] = [];
  private rugListeners: ((r: RugEvent, isNew: boolean) => void)[] = [];
  private rugFeed?: RugFeed;

  constructor(
    private sources: DiscoverySource[],
    readonly watchlist: Watchlist,
    private opts: HubOptions = {},
  ) {
    this.creators = opts.creators ?? new CreatorRegistry();
  }

  /** Every discovery event; `first` is true for the first source to report it. */
  onEvent(fn: (e: LaunchEvent, entry: WatchEntry, first: boolean) => void) { this.listeners.push(fn); }
  /** Every confirmed rug; `isNew` is false for ones already known (e.g. ticker backfill). */
  onRug(fn: (r: RugEvent, isNew: boolean) => void) { this.rugListeners.push(fn); }

  start() {
    for (const s of this.sources) {
      log.info(`discovery: starting ${s.id}`);
      s.start((e) => this.ingest(e));
    }
    if (this.opts.rugFeed) {
      this.rugFeed = this.opts.rugFeed((r) => this.ingestRug(r));
      this.rugFeed.start();
    }
    this.timers.push(setInterval(() => this.prune(), 10 * 60_000));
    if (this.opts.store) this.timers.push(setInterval(() => this.flush(), this.opts.flushIntervalMs ?? 30_000));
    for (const t of this.timers) unref(t);
  }

  stop() {
    for (const s of this.sources) s.stop();
    this.rugFeed?.stop();
    this.opts.early?.stop();
    for (const t of this.timers) clearInterval(t);
    this.flush(true);
  }

  /** Persist watchlist changes (batched by the store's minimum interval unless forced). */
  flush(force = false) {
    if (!this.opts.store) return;
    try {
      const n = this.opts.store.flush(this.watchlist, Date.now(), force);
      if (n) log.debug(`watchlist: persisted ${n} changes`);
    } catch (err) {
      log.error('watchlist flush failed', { err: String(err) });
    }
  }

  ingest(e: LaunchEvent) {
    const key = `${e.kind}:${e.mint}`;
    const first = !this.seenEvents.has(key);
    if (first) {
      this.seenEvents.set(key, e.detectedAt);
      this.firstSightings.set(e.source, (this.firstSightings.get(e.source) ?? 0) + 1);
      if (e.kind === 'launch') {
        this.launches++;
        if (e.creator) this.creators.recordLaunch(e.creator, e.mint, e.eventAt ?? e.detectedAt, 'observed');
      }
      if (e.kind === 'graduation') this.graduations++;
    }
    const { entry } = this.watchlist.ingest(e);
    // Open the early-trade window as soon as the chain reports the create (needs its slot).
    this.opts.early?.onLaunch(e);
    // Known-rugged tokens or creators never get queued.
    const rug = this.creators.isRugged(e.mint);
    if (rug && entry.state !== 'dropped') this.watchlist.drop(entry, 'rugged (rug feed)');

    if (first && e.kind === 'graduation') {
      log.info(`GRADUATED ${entry.symbol ?? e.mint.slice(0, 6) + '…'} via ${e.source}`, {
        mint: e.mint,
        minsOnCurve: entry.launchedAt !== undefined ? +(((e.eventAt ?? e.detectedAt) - entry.launchedAt) / 60_000).toFixed(1) : undefined,
      });
    }
    for (const fn of this.listeners) fn(e, entry, first);
  }

  ingestRug(r: RugEvent) {
    const isNew = this.creators.recordRug(r);
    const entry = this.watchlist.get(r.mint);
    if (entry && entry.state !== 'dropped') this.watchlist.drop(entry, 'rugged (rug feed)');
    if (isNew) log.debug(`rug: ${r.mint}`, { creator: r.creator, manyRugged: r.manyRugged, minsToRug: r.timeToRugMinutes });
    for (const fn of this.rugListeners) fn(r, isNew);
  }

  private prune(now = Date.now()) {
    this.watchlist.prune(now);
    this.creators.prune(now);
    this.opts.snipers?.prune(now);
    if (this.opts.store && this.opts.maxAgeMs) this.opts.store.deleteOlderThan(this.opts.maxAgeMs, now);
    for (const [k, t] of this.seenEvents) if (now - t > 24 * 3_600_000) this.seenEvents.delete(k);
  }

  stats(): HubStats {
    const sources: HubStats['sources'] = {};
    for (const s of this.sources) sources[s.id] = { ...s.stats(), firstSightings: this.firstSightings.get(s.id) ?? 0 };
    return {
      sources,
      rugFeed: this.rugFeed && { connected: this.rugFeed.connected, events: this.rugFeed.events, reconnects: this.rugFeed.reconnects },
      watchlist: { ...this.watchlist.counts(), total: this.watchlist.size },
      creatorsTracked: this.creators.size,
      rugsKnown: this.creators.rugCount,
      earlyWindows: this.opts.early && { open: this.opts.early.pendingCount, closed: this.opts.early.windowsClosed },
      launches: this.launches,
      graduations: this.graduations,
    };
  }
}
