import type { Config } from '../config.js';
import { bestMarket, getPairs } from '../data/dexscreener.js';
import { getReport, normaliseReport } from '../data/rugcheck.js';
import type { JupiterClient } from '../data/jupiter.js';
import { log } from '../logger.js';
import type { LaunchInfo, MarketData, SafetyVerdict, TokenSnapshot } from '../types.js';
import { evaluate } from './index.js';
import { LAUNCH_FILTERS, MARKET_FILTERS, RISK_FILTERS, TRADE_FILTERS } from './filters.js';

export interface ScreenResult {
  snapshot: TokenSnapshot;
  verdict: SafetyVerdict;
  /** Which stage rejected it, if any. */
  stoppedAt?: 'market' | 'risk' | 'trade' | 'error';
}

export interface ScreenContext {
  /** Market data fetched in advance (e.g. from a batched DexScreener call) - skips the per-token fetch. */
  prefetched?: { market?: MarketData; symbol?: string; name?: string };
  launch?: LaunchInfo;
}

const STAGE1 = [...MARKET_FILTERS, ...LAUNCH_FILTERS];
const STAGE2 = [...STAGE1, ...RISK_FILTERS];
const STAGE3 = [...STAGE2, ...TRADE_FILTERS];

/** Stage 1 only: no API calls. Used to pre-filter watchlist entries from batched market data. */
export function preScreen(snapshot: TokenSnapshot, cfg: Config): SafetyVerdict {
  return evaluate(snapshot, cfg.safety, STAGE1);
}

/**
 * Staged pipeline: cheap checks first, expensive ones only for survivors.
 *   1. Market (DexScreener) + launch context -> liquidity, age, serial creator, ...
 *   2. RugCheck report                       -> authorities, LP, holders, insiders, extensions
 *   3. Jupiter round-trip                    -> honeypot / hidden tax / price impact
 */
export async function screenToken(mint: string, cfg: Config, jup: JupiterClient, ctx: ScreenContext = {}): Promise<ScreenResult> {
  const snapshot: TokenSnapshot = { mint, symbol: '?', name: '?', fetchedAt: Date.now(), launch: ctx.launch };

  try {
    const { market, symbol, name } = ctx.prefetched ?? bestMarket(mint, await getPairs(mint));
    Object.assign(snapshot, { market, symbol: symbol ?? '?', name: name ?? '?' });
    let v = evaluate(snapshot, cfg.safety, STAGE1);
    if (!v.safe) return { snapshot, verdict: v, stoppedAt: 'market' };

    snapshot.risk = normaliseReport(await getReport(mint), market ? [market.pairAddress] : []);
    v = evaluate(snapshot, cfg.safety, STAGE2);
    if (!v.safe) return { snapshot, verdict: v, stoppedAt: 'risk' };

    snapshot.tradability = await jup.roundTrip(mint, cfg.risk.positionSizeSol, cfg.risk.slippageBps);
    v = evaluate(snapshot, cfg.safety, STAGE3);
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
