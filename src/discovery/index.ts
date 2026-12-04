import type { Config } from '../config.js';
import { BundleAnalyzer } from '../bundles/analysis.js';
import { EarlyTradeTracker } from '../bundles/earlyTracker.js';
import { SniperRegistry } from '../bundles/snipers.js';
import { WalletIntel } from '../bundles/walletIntel.js';
import { SolanaRpc } from '../data/rpc.js';
import { log } from '../logger.js';
import { openDb, type DatabaseSync } from '../store/db.js';
import { WatchlistStore } from '../store/watchlistStore.js';
import { CreatorRegistry } from './creators.js';
import { RugFeed } from './rugFeed.js';
import { DexScreenerPollSource } from './dexscreenerPoll.js';
import { DiscoveryHub } from './hub.js';
import { PumpFunChainSource } from './pumpfunChain.js';
import { PumpPortalSource } from './pumpportal.js';
import type { DiscoverySource } from './types.js';
import { Watchlist } from './watchlist.js';

export interface Discovery {
  hub: DiscoveryHub;
  db: DatabaseSync;
  snipers: SniperRegistry;
  early?: EarlyTradeTracker;
  /** Present when BUNDLE_ANALYSIS=true. */
  bundles?: BundleAnalyzer;
}

export function createDiscovery(cfg: Config): Discovery {
  const sources: DiscoverySource[] = [];
  let chain: PumpFunChainSource | undefined;
  for (const id of cfg.discovery.sources) {
    if (id === 'pumpportal') sources.push(new PumpPortalSource(cfg.discovery.pumpPortalWsUrl));
    else if (id === 'chain') sources.push((chain = new PumpFunChainSource(cfg.discovery.rpcWsUrl)));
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
  const snipers = new SniperRegistry(db, cfg.bundles.genericSniperCreators);
  const c = watchlist.counts();
  log.info(`store: restored ${watchlist.size} watchlist entries (${c.queued} queued), ${creators.size} recent creators, ${creators.rugCount} known rugs, ${snipers.size} early-buyer wallets`, { db: cfg.dbPath });

  // Early-trade (bundle/sniper) tracking needs the chain stream: it is the only source with slots.
  let early: EarlyTradeTracker | undefined;
  if (chain) {
    const src = chain;
    early = new EarlyTradeTracker({
      windowSlots: cfg.bundles.earlyWindowSlots,
      epoch: () => src.connectionEpoch,
      snipers,
      onClose: (mint, activity) => watchlist.setEarly(mint, activity),
    });
    src.setTradeSink(early);
  } else {
    log.warn('chain source disabled: no early-trade (bundle/sniper) tracking; funding-cluster analysis still runs');
  }

  const bundles = cfg.bundles.enabled
    ? new BundleAnalyzer(new WalletIntel(new SolanaRpc(cfg.rpcUrl, cfg.bundles.rpcMaxRps), db), snipers, cfg.bundles.freshWalletTxs)
    : undefined;

  const hub = new DiscoveryHub(sources, watchlist, {
    creators,
    store,
    maxAgeMs,
    early,
    snipers,
    rugFeed: cfg.discovery.rugFeed ? (onRug) => new RugFeed(onRug) : undefined,
  });
  return { hub, db, snipers, early, bundles };
}
