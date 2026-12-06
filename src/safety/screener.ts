import type { Config } from '../config.js';
import { bestMarket, getPairs } from '../data/dexscreener.js';
import { goPlusCheck } from '../data/goplus.js';
import { getReport, normaliseReport } from '../data/rugcheck.js';
import type { JupiterClient } from '../data/jupiter.js';
import type { BundleAnalyzer } from '../bundles/analysis.js';
import type { CreatorRegistry } from '../discovery/creators.js';
import { withCreatorIntel } from '../discovery/launchInfo.js';
import { log } from '../logger.js';
import type { EarlyActivity, LaunchInfo, MarketData, SafetyVerdict, TokenSnapshot } from '../types.js';
import { evaluate } from './index.js';
import { BUNDLE_FILTERS, LAUNCH_FILTERS, MARKET_FILTERS, RISK_FILTERS, TRADE_FILTERS, realHolders } from './filters.js';

export interface ScreenResult {
  snapshot: TokenSnapshot;
  verdict: SafetyVerdict;
  /** Which stage rejected it, if any. */
  stoppedAt?: 'market' | 'risk' | 'bundle' | 'trade' | 'error';
}

export interface ScreenContext {
  /** Market data fetched in advance (e.g. from a batched DexScreener call) - skips the per-token fetch. */
  prefetched?: { market?: MarketData; symbol?: string; name?: string };
  launch?: LaunchInfo;
  /** Creator reputation store: enriched from the RugCheck report, then used by launch filters. */
  creators?: CreatorRegistry;
  /** Bundle / funding-cluster analysis (RPC lookups); skipped if absent. */
  bundles?: BundleAnalyzer;
  /** First-blocks trading record, if the launch was observed on chain. */
  early?: EarlyActivity;
  devWallets?: string[];
  /**
   * Run every stage even after a hard fail (the app's "Check a token"): a complete report instead of stopping
   * at the first problem. `stoppedAt` still names the first stage that failed.
   */
  full?: boolean;
}

const STAGE1 = [...MARKET_FILTERS, ...LAUNCH_FILTERS];
const STAGE2 = [...STAGE1, ...RISK_FILTERS];
const STAGE2B = [...STAGE2, ...BUNDLE_FILTERS];
const STAGE3 = [...STAGE2B, ...TRADE_FILTERS];

/**
 * The RugCheck report knows the creator and (for active creators) their other tokens.
 * Record that history, note rugs, then recompute launch context so serial/rug filters see it.
 */
function learnFromReport(mint: string, snap: TokenSnapshot, report: Awaited<ReturnType<typeof getReport>>, ctx: ScreenContext): LaunchInfo | undefined {
  const { creators } = ctx;
  const creator = snap.launch?.creator ?? report.creator;
  if (!creators || !creator) return snap.launch;
  if (report.creatorTokens?.length) creators.recordHistory(creator, report.creatorTokens);
  if (report.rugged) creators.recordRug({ mint, creator, ruggedAt: Date.now(), manyRugged: false, source: 'rugcheck-report' });
  const base = snap.launch ?? { platform: report.launchpad?.platform ?? 'unknown' };
  return withCreatorIntel({
    platform: base.platform, creator, launchedAt: base.launchedAt, graduatedAt: base.graduatedAt, devBuySol: base.devBuySol,
  }, mint, creators);
}

/** Stage 1 only: no API calls. Used to pre-filter watchlist entries from batched market data. */
export function preScreen(snapshot: TokenSnapshot, cfg: Config): SafetyVerdict {
  return evaluate(snapshot, cfg.safety, STAGE1);
}

/**
 * Staged pipeline: cheap checks first, expensive ones only for survivors.
 *   1. Market (DexScreener) + launch context -> liquidity, age, serial creator, ...
 *   2. RugCheck report (+ GoPlus)            -> authorities, LP, holders, insiders, extensions, upgradable traps
 *   2b. Bundle analysis (RPC)                -> early bundle/snipers, insider holdings, funding clusters
 *   3. Jupiter round-trip                    -> honeypot / hidden tax / price impact
 */
export async function screenToken(mint: string, cfg: Config, jup: JupiterClient, ctx: ScreenContext = {}): Promise<ScreenResult> {
  const snapshot: TokenSnapshot = { mint, symbol: '?', name: '?', fetchedAt: Date.now(), launch: ctx.launch };

  let firstStop: ScreenResult['stoppedAt'];
  /** True when screening should stop here (never in a full report). */
  const stop = (v: SafetyVerdict, stage: NonNullable<ScreenResult['stoppedAt']>) => {
    if (!v.safe) firstStop ??= stage;
    return !v.safe && !ctx.full;
  };
  try {
    const { market, symbol, name } = ctx.prefetched ?? bestMarket(mint, await getPairs(mint));
    Object.assign(snapshot, { market, symbol: symbol ?? '?', name: name ?? '?' });
    let v = evaluate(snapshot, cfg.safety, STAGE1);
    if (stop(v, 'market')) return { snapshot, verdict: v, stoppedAt: 'market' };

    // RugCheck and the GoPlus second opinion in parallel.
    const [report, second] = await Promise.all([getReport(mint), cfg.safety.goplusCheck ? goPlusCheck(mint) : undefined]);
    if (second) snapshot.security2 = second;
    snapshot.risk = normaliseReport(report, market ? [market.pairAddress] : []);
    snapshot.launch = learnFromReport(mint, snapshot, report, ctx);
    v = evaluate(snapshot, cfg.safety, STAGE2);
    if (stop(v, 'risk')) return { snapshot, verdict: v, stoppedAt: 'risk' };

    if (ctx.bundles) {
      const dev = [...new Set([...(ctx.devWallets ?? []), ...(snapshot.launch?.creator ? [snapshot.launch.creator] : [])])];
      snapshot.bundle = await ctx.bundles.analyze(realHolders(snapshot), ctx.early, dev);
      v = evaluate(snapshot, cfg.safety, STAGE2B);
      if (stop(v, 'bundle')) return { snapshot, verdict: v, stoppedAt: 'bundle' };
    }

    try {
      snapshot.tradability = await jup.roundTrip(mint, cfg.risk.positionSizeSol, cfg.risk.slippageBps);
    } catch (err) {
      if (!ctx.full) throw err; // a full report shows "not simulated" instead of losing everything
    }
    v = evaluate(snapshot, cfg.safety, STAGE3);
    return { snapshot, verdict: v, stoppedAt: v.safe ? undefined : (firstStop ?? 'trade') };
  } catch (err) {
    log.warn('screen error', { mint, err: String(err) });
    return {
      snapshot,
      verdict: { mint, safe: false, score: 0, results: [{ id: 'error', pass: false, severity: 'hard', reason: String(err) }] },
      stoppedAt: 'error',
    };
  }
}
