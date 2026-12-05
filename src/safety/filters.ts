import type { SafetyConfig } from '../config.js';
import type { FilterResult, TokenSnapshot } from '../types.js';

/**
 * Each filter is a pure function of the snapshot + config.
 * Missing data is treated as a FAIL for hard filters: if we can't verify it, we don't trade it.
 */
export type Filter = (t: TokenSnapshot, c: SafetyConfig) => FilterResult;

const hard = (id: string, pass: boolean, reason: string): FilterResult => ({ id, pass, severity: 'hard', reason });
const soft = (id: string, pass: boolean, reason: string): FilterResult => ({ id, pass, severity: 'soft', reason });
const pct = (n: number) => `${n.toFixed(1)}%`;

// ---------- Contract / authority checks ----------

export const mintAuthorityRevoked: Filter = (t) =>
  !t.risk
    ? hard('mint_authority', false, 'no risk data')
    : hard('mint_authority', t.risk.mintAuthority === null,
        t.risk.mintAuthority ? `mint authority active (${t.risk.mintAuthority}) - supply can be inflated` : 'revoked');

export const freezeAuthorityRevoked: Filter = (t) =>
  !t.risk
    ? hard('freeze_authority', false, 'no risk data')
    : hard('freeze_authority', t.risk.freezeAuthority === null,
        t.risk.freezeAuthority ? `freeze authority active - your tokens can be frozen` : 'revoked');

export const noDangerousExtensions: Filter = (t) => {
  if (!t.risk) return hard('token_extensions', false, 'no risk data');
  const bad: string[] = [];
  if (t.risk.hasPermanentDelegate) bad.push('permanent delegate (can move/burn your tokens)');
  if (t.risk.hasTransferHook) bad.push('transfer hook (can block sells)');
  if (t.risk.isNonTransferable) bad.push('non-transferable');
  if (t.risk.isPausable) bad.push('pausable');
  if (t.risk.transferFeePct > 0) bad.push(`transfer fee ${pct(t.risk.transferFeePct)}`);
  return hard('token_extensions', bad.length === 0, bad.length ? bad.join('; ') : 'none');
};

export const notRugged: Filter = (t) =>
  !t.risk
    ? hard('not_rugged', false, 'no risk data')
    : hard('not_rugged', !t.risk.rugged, t.risk.rugged ? 'flagged as rugged by RugCheck' : 'ok');

export const noDangerRisks: Filter = (t) => {
  if (!t.risk) return hard('rugcheck_danger', false, 'no risk data');
  const danger = t.risk.risks.filter((r) => r.level === 'danger');
  return hard('rugcheck_danger', danger.length === 0, danger.length ? danger.map((r) => r.name).join('; ') : 'no danger-level risks');
};

export const rugcheckScore: Filter = (t, c) =>
  !t.risk
    ? hard('rugcheck_score', false, 'no risk data')
    : hard('rugcheck_score', t.risk.scoreNormalised <= c.maxRugcheckScoreNormalised,
        `score_normalised ${t.risk.scoreNormalised} (max ${c.maxRugcheckScoreNormalised})`);

export const metadataImmutable: Filter = (t) =>
  !t.risk
    ? soft('metadata_immutable', false, 'no risk data')
    : soft('metadata_immutable', !t.risk.metadataMutable, t.risk.metadataMutable ? 'metadata is mutable (name/image can change)' : 'immutable');

// ---------- Liquidity ----------

export const lpLocked: Filter = (t, c) =>
  !t.risk
    ? hard('lp_locked', false, 'no risk data')
    : hard('lp_locked', t.risk.lpLockedPct >= c.minLpLockedPct, `LP locked/burned ${pct(t.risk.lpLockedPct)} (min ${c.minLpLockedPct}%)`);

export const minLiquidity: Filter = (t, c) => {
  const liq = Math.max(t.market?.liquidityUsd ?? 0, t.risk?.totalMarketLiquidityUsd ?? 0);
  return hard('min_liquidity', liq >= c.minLiquidityUsd, `liquidity $${Math.round(liq)} (min $${c.minLiquidityUsd})`);
};

// ---------- Holder distribution ----------

/** Holders excluding pools / AMMs / lockers - those aren't "whales", they're the market. */
export function realHolders(t: TokenSnapshot) {
  if (!t.risk) return [];
  const pools = new Set(t.risk.poolAddresses);
  if (t.market?.pairAddress) pools.add(t.market.pairAddress);
  return t.risk.topHolders.filter((h) => !pools.has(h.address) && !pools.has(h.owner));
}

export const top10Concentration: Filter = (t, c) => {
  if (!t.risk) return hard('top10_holders', false, 'no risk data');
  const sum = realHolders(t).slice(0, 10).reduce((s, h) => s + h.pct, 0);
  return hard('top10_holders', sum <= c.maxTop10HolderPct, `top 10 hold ${pct(sum)} (max ${c.maxTop10HolderPct}%)`);
};

export const singleHolderMax: Filter = (t, c) => {
  if (!t.risk) return hard('single_holder', false, 'no risk data');
  const top = realHolders(t)[0];
  const p = top?.pct ?? 0;
  return hard('single_holder', p <= c.maxSingleHolderPct, `largest holder ${pct(p)} (max ${c.maxSingleHolderPct}%)`);
};

export const insiderNetworks: Filter = (t, c) => {
  if (!t.risk) return hard('insiders', false, 'no risk data');
  const flagged = realHolders(t).filter((h) => h.insider).reduce((s, h) => s + h.pct, 0);
  const p = Math.max(t.risk.insiderNetworkPct, flagged);
  return hard('insiders', p <= c.maxInsiderNetworkPct, `insider/bundled wallets hold ${pct(p)} (max ${c.maxInsiderNetworkPct}%)`);
};

export const creatorHoldings: Filter = (t, c) => {
  if (!t.risk) return soft('creator_balance', false, 'no risk data');
  const p = t.risk.creatorBalancePct;
  return soft('creator_balance', p <= c.maxSingleHolderPct, `creator holds ${pct(p)}`);
};

export const minHolders: Filter = (t, c) => {
  const n = t.risk?.totalHolders ?? 0;
  return hard('min_holders', n >= c.minHolders, `${n} holders (min ${c.minHolders})`);
};

// ---------- Age / activity ----------

export const tokenAge: Filter = (t, c) => {
  const created = t.market?.pairCreatedAt;
  if (!created) return hard('token_age', false, 'unknown pair age');
  const mins = (Date.now() - created) / 60_000;
  const ok = mins >= c.minTokenAgeMinutes && mins <= c.maxTokenAgeHours * 60;
  return hard('token_age', ok, `age ${mins.toFixed(0)}m (window ${c.minTokenAgeMinutes}m-${c.maxTokenAgeHours}h)`);
};

export const organicActivity: Filter = (t) => {
  const m = t.market;
  if (!m) return soft('organic_activity', false, 'no market data');
  const total = m.buysH1 + m.sellsH1;
  // Lots of buys with ~zero sells is the classic honeypot signature.
  const sellRatio = total > 0 ? m.sellsH1 / total : 0;
  const ok = total >= 50 && sellRatio >= 0.15;
  return soft('organic_activity', ok, `${total} tx/h, ${pct(sellRatio * 100)} sells`);
};

export const hasSocials: Filter = (t) =>
  soft('socials', !!t.market && (t.market.hasSocials || t.market.hasWebsite), t.market?.hasSocials ? 'has socials' : 'no socials/website');

// ---------- Launch context (real-time discovery) ----------

export const serialCreator: Filter = (t, c) => {
  const n = t.launch?.creatorLaunches24h;
  if (n === undefined || !t.launch?.creator) return hard('serial_creator', true, 'creator unknown (no launch data)');
  return hard('serial_creator', n <= c.maxCreatorLaunches24h, `creator launched ${n} tokens in 24h (max ${c.maxCreatorLaunches24h})`);
};

export const creatorRugHistory: Filter = (t, c) => {
  const l = t.launch;
  if (!l?.creator) return hard('creator_rugs', true, 'creator unknown');
  const rugs = l.creatorRugs ?? 0;
  if (l.creatorManyRugged) return hard('creator_rugs', false, `creator flagged as repeat rugger (${rugs} known rugs)`);
  return hard('creator_rugs', rugs <= c.maxCreatorRugs, `creator has ${rugs} known rugs (max ${c.maxCreatorRugs})`);
};

export const notInRugFeed: Filter = (t) =>
  hard('rug_feed', !t.launch?.tokenRugged, t.launch?.tokenRugged ? 'token appeared in RugCheck rug feed' : 'ok');

export const graduationSpeed: Filter = (t, c) => {
  const l = t.launch;
  if (l?.launchedAt === undefined || l.graduatedAt === undefined) return soft('graduation_speed', true, 'n/a');
  const mins = (l.graduatedAt - l.launchedAt) / 60_000;
  // Filling the curve in a couple of minutes is almost always bundled / botted supply.
  return soft('graduation_speed', mins >= c.minMinutesToGraduate, `graduated in ${mins.toFixed(1)}m (min ${c.minMinutesToGraduate}m)`);
};

export const devBuy: Filter = (t, c) => {
  const sol = t.launch?.devBuySol;
  if (sol === undefined) return soft('dev_buy', true, 'n/a');
  return soft('dev_buy', sol <= c.maxDevBuySol, `dev bought ${sol.toFixed(2)} SOL at launch (max ${c.maxDevBuySol})`);
};

// ---------- Bundles / snipers / funding clusters ----------

export const bundleLaunch: Filter = (t, c) => {
  const e = t.bundle?.early;
  if (!e) return soft('bundle_launch', true, 'n/a (launch not observed on chain)');
  const flags: string[] = [];
  if (e.bundlePct > c.maxBundlePct) flags.push(`${e.bundleWallets.length} wallets bought ${pct(e.bundlePct)} in the creation block`);
  if (e.multiWalletTxs > 0) flags.push(`${e.multiWalletTxs} multi-wallet buy tx`);
  const note = e.complete ? '' : ' (stream gap: may be incomplete)';
  return soft('bundle_launch', flags.length === 0, (flags.join('; ') || `creation-block bundle ${pct(e.bundlePct)}, snipers ${pct(e.sniperPct)}`) + note);
};

export const insiderHoldings: Filter = (t, c) => {
  const b = t.bundle;
  if (!b) return hard('insider_holdings', true, 'n/a (bundle analysis off)');
  return hard('insider_holdings', b.insiderHoldingPct <= c.maxInsiderHoldingPct,
    `dev + bundle + sniper wallets still hold ${pct(b.insiderHoldingPct)} (max ${c.maxInsiderHoldingPct}%)`);
};

export const fundingClusters: Filter = (t, c) => {
  const b = t.bundle;
  if (!b) return hard('funding_cluster', true, 'n/a (bundle analysis off)');
  const top = b.clusters[0];
  if (b.devLinkedPct > c.maxDevLinkedPct) return hard('funding_cluster', false, `dev-funded wallets hold ${pct(b.devLinkedPct)} (max ${c.maxDevLinkedPct}%)`);
  if (top && b.maxClusterPct > c.maxClusterPct) {
    return hard('funding_cluster', false, `${top.wallets.length} fresh wallets funded by ${top.funder.slice(0, 6)}… hold ${pct(top.holdingPct)} (max ${c.maxClusterPct}%)`);
  }
  return hard('funding_cluster', true, `${b.clusters.length} clusters, largest ${pct(b.maxClusterPct)}; ${b.walletsAnalyzed} wallets checked`);
};

/**
 * Fail closed when most funding lookups failed (RPC rate limits): absence of evidence isn't safety.
 * Separate from funding_cluster because this one is transient - the token is retried later.
 */
export const fundingData: Filter = (t) => {
  const b = t.bundle;
  if (!b) return hard('funding_data', true, 'n/a (bundle analysis off)');
  const ok = b.walletsRequested === 0 || b.walletsAnalyzed / b.walletsRequested >= 0.5;
  return hard('funding_data', ok, `${b.walletsAnalyzed}/${b.walletsRequested} wallet lookups succeeded${ok ? '' : ' - retry later'}`);
};

/**
 * Brand-new wallets in the top 10. Half is a warning; nearly all of them (default over 80%) is the
 * signature of a sybil distribution waiting to dump, and vetoes the trade.
 */
export const freshHolders: Filter = (t, c) => {
  const b = t.bundle;
  if (!b) return soft('fresh_holders', true, 'n/a');
  const why = `${Math.round(b.freshTop10Ratio * 100)}% of top-10 holders are fresh wallets`;
  if (b.freshTop10Ratio > c.maxFreshTop10) return hard('fresh_holders', false, `${why} (max ${Math.round(c.maxFreshTop10 * 100)}%)`);
  return soft('fresh_holders', b.freshTop10Ratio <= 0.5, why);
};

/** Filters needing bundle analysis (RugCheck holders + RPC funding lookups). */
export const BUNDLE_FILTERS: Filter[] = [fundingData, insiderHoldings, fundingClusters, bundleLaunch, freshHolders];

// ---------- Tradability (honeypot simulation) ----------

export const sellable: Filter = (t) =>
  !t.tradability
    ? hard('sellable', false, 'not simulated')
    : hard('sellable', t.tradability.buyable && t.tradability.sellable,
        t.tradability.sellable ? 'round-trip quote ok' : `cannot sell: ${t.tradability.error ?? 'no route'}`);

export const roundTripLoss: Filter = (t, c) =>
  !t.tradability
    ? hard('roundtrip_loss', false, 'not simulated')
    : hard('roundtrip_loss', t.tradability.roundTripLossPct <= c.maxRoundTripLossPct,
        `round-trip loss ${pct(t.tradability.roundTripLossPct)} (max ${c.maxRoundTripLossPct}%) - hidden tax / thin book`);

export const priceImpact: Filter = (t, c) => {
  if (!t.tradability) return hard('price_impact', false, 'not simulated');
  const p = Math.max(t.tradability.buyPriceImpactPct, t.tradability.sellPriceImpactPct);
  return hard('price_impact', p <= c.maxPriceImpactPct, `price impact ${pct(p)} at position size (max ${c.maxPriceImpactPct}%)`);
};

/** Cheap filters that only need DexScreener data - run first to avoid wasting API calls. */
export const MARKET_FILTERS: Filter[] = [minLiquidity, tokenAge];


/** Second opinion (GoPlus). Not run (disabled) or not indexed yet = no veto; RugCheck and the on-chain check still apply. */
export const secondOpinion: Filter = (t) => {
  const s = t.security2;
  if (!s) return soft('second_opinion', true, 'not checked');
  if (!s.indexed) return soft('second_opinion', true, `GoPlus unavailable${s.error ? ` (${s.error.slice(0, 80)})` : ' or not indexed yet'}`);
  return hard('second_opinion', s.flags.length === 0, s.flags.length ? `GoPlus: ${s.flags.join('; ')}` : 'GoPlus: no red flags');
};

/** Filters needing RugCheck. */
export const RISK_FILTERS: Filter[] = [
  notRugged, mintAuthorityRevoked, freezeAuthorityRevoked, noDangerousExtensions, noDangerRisks,
  rugcheckScore, lpLocked, top10Concentration, singleHolderMax, insiderNetworks, minHolders,
  metadataImmutable, creatorHoldings, organicActivity, hasSocials, secondOpinion,
];

/** Filters needing launch context only (no API calls). Run with the market stage. */
export const LAUNCH_FILTERS: Filter[] = [notInRugFeed, creatorRugHistory, serialCreator, graduationSpeed, devBuy];

/** Filters needing the Jupiter round-trip simulation. */
export const TRADE_FILTERS: Filter[] = [sellable, roundTripLoss, priceImpact];

export const ALL_FILTERS: Filter[] = [...MARKET_FILTERS, ...LAUNCH_FILTERS, ...RISK_FILTERS, ...BUNDLE_FILTERS, ...TRADE_FILTERS];
