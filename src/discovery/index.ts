import type { Config } from '../config.js';
import { BundleAnalyzer } from '../bundles/analysis.js';
import { EarlyBlockReconstructor } from '../bundles/earlyBlocks.js';
import { EarlyTradeTracker } from '../bundles/earlyTracker.js';
import { SniperRegistry } from '../bundles/snipers.js';
import { WalletIntel } from '../bundles/walletIntel.js';
import { SolanaRpc } from '../data/rpc.js';
import { log } from '../logger.js';
import type { Sql } from '../store/sql.js';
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
  snipers: SniperRegistry;
  rpc: SolanaRpc;
  early?: EarlyTradeTracker;
  /** Present when EARLY_FROM_BLOCKS=true. */
  earlyBlocks?: EarlyBlockReconstructor;
  /** Present when BUNDLE_ANALYSIS=true. */
  bundles?: BundleAnalyzer;
}

export function createDiscovery(cfg: Config, db: Sql, opts: { leanStorage?: boolean } = {}): Discovery {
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
    // A getter: the minimum age can be changed from the app at runtime.
    get minAgeMs() { return cfg.safety.minTokenAgeMinutes * 60_000; },
    maxAgeMs,
    maxEntries: cfg.discovery.watchlistMaxEntries,
    maxChecks: 12,
  });

  // Lean storage on Cloudflare Free (100k rows written a day): the busiest, least valuable writes stay in memory.
  const lean = !!opts.leanStorage;
  const store = new WatchlistStore(db, lean, lean ? 600_000 : 0);
  watchlist.restore(store.load(maxAgeMs));
  const creators = new CreatorRegistry(db);
  if (lean) {
    creators.persistRug = (r) => watchlist.get(r.mint) !== undefined;
    creators.persistObservedLaunches = false;
  }
  const snipers = new SniperRegistry(db, cfg.bundles.genericSniperCreators);
  const c = watchlist.counts();
  log.info(`store: restored ${watchlist.size} watchlist entries (${c.queued} queued), ${creators.size} recent creators, ${creators.rugCount} known rugs, ${snipers.size} early-buyer wallets`);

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
    log.info(`chain source disabled: early trades ${cfg.bundles.earlyFromBlocks ? 'rebuilt from blocks for candidates only' : 'not tracked'}`);
  }

  const rpc = new SolanaRpc(cfg.rpcUrls, cfg.bundles.rpcMaxRps);
  const bundles = cfg.bundles.enabled
    ? new BundleAnalyzer(Object.assign(new WalletIntel(rpc, db), lean ? { memoryOnlyCap: 50_000 } : {}), snipers, cfg.bundles.freshWalletTxs)
    : undefined;
  const earlyBlocks = cfg.bundles.enabled && cfg.bundles.earlyFromBlocks
    ? new EarlyBlockReconstructor(rpc, cfg.bundles.earlyWindowSlots, snipers)
    : undefined;

  const hub = new DiscoveryHub(sources, watchlist, {
    creators,
    store,
    maxAgeMs,
    early,
    snipers,
    rugFeed: cfg.discovery.rugFeed ? (onRug) => new RugFeed(onRug) : undefined,
  });
  return { hub, snipers, rpc, early, earlyBlocks, bundles };
}
