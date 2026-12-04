import type { Config } from '../config.js';
import { bestMarket, getPairs } from '../data/dexscreener.js';
import { getReport, normaliseReport } from '../data/rugcheck.js';
import type { JupiterClient } from '../data/jupiter.js';
import { log } from '../logger.js';
import type { SafetyVerdict, TokenSnapshot } from '../types.js';
import { evaluate } from './index.js';
import { MARKET_FILTERS, RISK_FILTERS, TRADE_FILTERS } from './filters.js';

export interface ScreenResult {
  snapshot: TokenSnapshot;
  verdict: SafetyVerdict;
  /** Which stage rejected it, if any. */
  stoppedAt?: 'market' | 'risk' | 'trade' | 'error';
}

/**
 * Staged pipeline: cheap checks first, expensive ones only for survivors.
 *   1. DexScreener market data -> liquidity / age
 *   2. RugCheck report         -> authorities, LP, holders, insiders, extensions
 *   3. Jupiter round-trip      -> honeypot / hidden tax / price impact
 */
export async function screenToken(mint: string, cfg: Config, jup: JupiterClient): Promise<ScreenResult> {
  const snapshot: TokenSnapshot = { mint, symbol: '?', name: '?', fetchedAt: Date.now() };
  const stage = (filters = MARKET_FILTERS) => evaluate(snapshot, cfg.safety, filters);

  try {
    const { market, symbol, name } = bestMarket(mint, await getPairs(mint));
    Object.assign(snapshot, { market, symbol: symbol ?? '?', name: name ?? '?' });
    let v = stage(MARKET_FILTERS);
    if (!v.safe) return { snapshot, verdict: v, stoppedAt: 'market' };

    snapshot.risk = normaliseReport(await getReport(mint), market ? [market.pairAddress] : []);
    v = stage([...MARKET_FILTERS, ...RISK_FILTERS]);
    if (!v.safe) return { snapshot, verdict: v, stoppedAt: 'risk' };

    snapshot.tradability = await jup.roundTrip(mint, cfg.risk.positionSizeSol, cfg.risk.slippageBps);
    v = stage([...MARKET_FILTERS, ...RISK_FILTERS, ...TRADE_FILTERS]);
    return { snapshot, verdict: v, stoppedAt: v.safe ? undefined : 'trade' };
  } catch (err) {
    log.warn('screen error', { mint, err: String(err) });
    return {
      snapshot,
      verdict: { mint, safe: false, score: 0, results: [{ id: 'error', pass: false, severity: 'hard', reason: String(err) }] },
      stoppedAt: 'error',
    };
  }
}
