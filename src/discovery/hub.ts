import { log } from '../logger.js';
import { CreatorRegistry } from './creators.js';
import type { DiscoverySource, LaunchEvent, SourceId, SourceStats } from './types.js';
import { Watchlist, type WatchEntry } from './watchlist.js';

export interface HubStats {
  sources: Record<string, SourceStats & { firstSightings: number }>;
  watchlist: ReturnType<Watchlist['counts']> & { total: number };
  creatorsTracked: number;
  launches: number;
  graduations: number;
}

/**
 * Fans in every discovery source, de-duplicates sightings of the same event across sources,
 * tracks creators, and feeds the watchlist.
 */
export class DiscoveryHub {
  private firstSightings = new Map<SourceId, number>();
  /** `${kind}:${mint}` -> first time any source reported it */
  private seenEvents = new Map<string, number>();
  private launches = 0;
  private graduations = 0;
  private pruneTimer: NodeJS.Timeout | null = null;
  private listeners: ((e: LaunchEvent, entry: WatchEntry, first: boolean) => void)[] = [];

  constructor(
    private sources: DiscoverySource[],
    readonly watchlist: Watchlist,
    readonly creators = new CreatorRegistry(),
  ) {}

  /** Subscribe to every (deduped-or-not) event; `first` is true for the first source to report it. */
  onEvent(fn: (e: LaunchEvent, entry: WatchEntry, first: boolean) => void) { this.listeners.push(fn); }

  start() {
    for (const s of this.sources) {
      log.info(`discovery: starting ${s.id}`);
      s.start((e) => this.ingest(e));
    }
    this.pruneTimer = setInterval(() => this.prune(), 10 * 60_000);
    this.pruneTimer.unref();
  }

  stop() {
    for (const s of this.sources) s.stop();
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }

  ingest(e: LaunchEvent) {
    const key = `${e.kind}:${e.mint}`;
    const first = !this.seenEvents.has(key);
    if (first) {
      this.seenEvents.set(key, e.detectedAt);
      this.firstSightings.set(e.source, (this.firstSightings.get(e.source) ?? 0) + 1);
      if (e.kind === 'launch') {
        this.launches++;
        if (e.creator) this.creators.record(e.creator, e.eventAt ?? e.detectedAt);
      }
      if (e.kind === 'graduation') this.graduations++;
    }
    const { entry } = this.watchlist.ingest(e);
    if (first && e.kind === 'graduation') {
      log.info(`GRADUATED ${entry.symbol ?? '?'} via ${e.source}`, {
        mint: e.mint,
        minsOnCurve: entry.launchedAt !== undefined ? +(((e.eventAt ?? e.detectedAt) - entry.launchedAt) / 60_000).toFixed(1) : undefined,
      });
    }
    for (const fn of this.listeners) fn(e, entry, first);
  }

  private prune(now = Date.now()) {
    this.watchlist.prune(now);
    this.creators.prune(now);
    for (const [k, t] of this.seenEvents) if (now - t > 24 * 3_600_000) this.seenEvents.delete(k);
  }

  stats(): HubStats {
    const sources: HubStats['sources'] = {};
    for (const s of this.sources) sources[s.id] = { ...s.stats(), firstSightings: this.firstSightings.get(s.id) ?? 0 };
    return {
      sources,
      watchlist: { ...this.watchlist.counts(), total: this.watchlist.size },
      creatorsTracked: this.creators.size,
      launches: this.launches,
      graduations: this.graduations,
    };
  }
}
