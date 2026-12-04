import type { Config } from '../config.js';
import { log } from '../logger.js';
import { openDb } from '../store/db.js';
import { WatchlistStore } from '../store/watchlistStore.js';
import { CreatorRegistry } from './creators.js';
import { RugFeed } from './rugFeed.js';
import { DexScreenerPollSource } from './dexscreenerPoll.js';
import { DiscoveryHub } from './hub.js';
import { PumpFunChainSource } from './pumpfunChain.js';
import { PumpPortalSource } from './pumpportal.js';
import type { DiscoverySource } from './types.js';
import { Watchlist } from './watchlist.js';

export function createDiscovery(cfg: Config): DiscoveryHub {
  const sources: DiscoverySource[] = [];
  for (const id of cfg.discovery.sources) {
    if (id === 'pumpportal') sources.push(new PumpPortalSource(cfg.discovery.pumpPortalWsUrl));
    else if (id === 'chain') sources.push(new PumpFunChainSource(cfg.discovery.rpcWsUrl));
    else if (id === 'dexscreener') sources.push(new DexScreenerPollSource());
    else log.warn(`unknown discovery source "${id}" - ignored`);
  }
  if (sources.length === 0) throw new Error('DISCOVERY_SOURCES is empty');

  const maxAgeMs = cfg.safety.maxTokenAgeHours * 3_600_000;
  const watchlist = new Watchlist({
    entryOnBondingCurve: cfg.discovery.entryOnBondingCurve,
    minAgeMs: cfg.safety.minTokenAgeMinutes * 60_000,
    maxAgeMs,
    maxEntries: cfg.discovery.watchlistMaxEntries,
    maxChecks: 12,
  });

  const db = openDb(cfg.dbPath);
  const store = new WatchlistStore(db);
  watchlist.restore(store.load(maxAgeMs));
  const creators = new CreatorRegistry(db);
  const c = watchlist.counts();
  log.info(`store: restored ${watchlist.size} watchlist entries (${c.queued} queued), ${creators.size} recent creators, ${creators.rugCount} known rugs`, { db: cfg.dbPath });

  return new DiscoveryHub(sources, watchlist, {
    creators,
    store,
    maxAgeMs,
    rugFeed: cfg.discovery.rugFeed ? (onRug) => new RugFeed(onRug) : undefined,
  });
}
