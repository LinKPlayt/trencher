import type { Config } from '../config.js';
import { log } from '../logger.js';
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

  const watchlist = new Watchlist({
    entryOnBondingCurve: cfg.discovery.entryOnBondingCurve,
    minAgeMs: cfg.safety.minTokenAgeMinutes * 60_000,
    maxAgeMs: cfg.safety.maxTokenAgeHours * 3_600_000,
    maxEntries: cfg.discovery.watchlistMaxEntries,
    maxChecks: 12,
  });
  return new DiscoveryHub(sources, watchlist);
}
