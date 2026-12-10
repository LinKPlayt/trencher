import { bestMarket, getPairsBatch, type DsPair } from '../data/dexscreener.js';
import { log } from '../logger.js';
import { appendPath } from '../strategy/backtest.js';
import type { ScreenResult } from '../safety/screener.js';
import type { Sql } from '../store/sql.js';
import type { RiskData, TokenSnapshot } from '../types.js';

const top10Pct = (r: RiskData) => {
  const pools = new Set(r.poolAddresses);
  return r.topHolders.filter((h) => !pools.has(h.address) && !pools.has(h.owner)).slice(0, 10).reduce((s, h) => s + h.pct, 0);
};

const MIN = 60_000;
/** Shadow-tracking checkpoints after the first full screening. */
export const CHECKPOINTS_MIN = [15, 60, 240] as const;
/** Sample at least this often between checkpoints (catches the peak and the rug). */
const SAMPLE_EVERY_MIN = 15;
/**
 * Tokens that passed every filter (what the bot actually trades, and what the self-learning model weights
 * most) are sampled every 3 minutes in their first hour: 15-minute samples miss the dip that triggers a stop.
 */
const PASS_SAMPLE_EVERY_MIN = 3;
const PASS_DENSE_FOR_MIN = 60;
const sampleEvery = (verdict: string, ageMin: number) => (verdict === 'pass' && ageMin < PASS_DENSE_FOR_MIN ? PASS_SAMPLE_EVERY_MIN : SAMPLE_EVERY_MIN);
/** A token that falls this far from its screened price (or loses its pool) counts as rugged. */
const RUG_DRAWDOWN = 0.9;
const SCREENINGS_KEEP_DAYS = 30;
/**
 * DexScreener sometimes leaves a token out of a batch response. Only this many misses in a row count as the pool
 * being gone; a single miss used to mark the token rugged for good (bad labels for the learner and the reports).
 */
const MISSES_FOR_GONE = 3;
const MISS_RETRY_MIN = 3;
/**
 * How late a sample may be and still count as a checkpoint (15m: up to 25m, 1h: up to 75m, 4h: up to 5h). After
 * downtime (the bot was offline for a day) the first sample used to be stored as the token's 15-minute, 1-hour and
 * 4-hour result, so what it did a day later was learned as what it did in its first hour.
 */
const lateBy = (cp: number) => Math.max(10, cp / 4);
const HORIZON_MIN = CHECKPOINTS_MIN[CHECKPOINTS_MIN.length - 1]!;

export interface DecisionRecord {
  mint: string;
  symbol?: string;
  strategy: string;
  action: 'buy' | 'skip';
  conviction?: number;
  sizeSol?: number;
  rationale?: string;
  data?: Record<string, unknown>;
}

interface OutcomeRow {
  mint: string; first_at: number; price0: number; liq0: number | null; p15: number | null; p60: number | null; p240: number | null;
  max_mult: number; min_mult: number; rugged: number; verdict: string; misses?: number; path?: string | null;
}

/** Compact, model-friendly features of a screened token (stored with each screening). */
export function featuresOf(s: TokenSnapshot): Record<string, unknown> {
  const m = s.market, r = s.risk, b = s.bundle, l = s.launch, t = s.tradability;
  const round = (x: number | undefined, d = 2) => (x === undefined || !Number.isFinite(x) ? undefined : +x.toFixed(d));
  return {
    dex: m?.dexId, liq: round(m?.liquidityUsd, 0), mcap: round(m?.marketCapUsd, 0), vol1h: round(m?.volumeH1Usd, 0),
    buys1h: m?.buysH1, sells1h: m?.sellsH1, chg5m: m?.priceChangeM5Pct, chg1h: m?.priceChangeH1Pct,
    ageMin: m?.pairCreatedAt ? Math.round((s.fetchedAt - m.pairCreatedAt) / MIN) : undefined,
    socials: m ? m.hasSocials || m.hasWebsite : undefined,
    rcScore: r?.scoreNormalised, holders: r?.totalHolders, top10: r ? round(top10Pct(r), 1) : undefined, lpLocked: round(r?.lpLockedPct, 0),
    insiders: round(r?.insiderNetworkPct, 1), creatorPct: round(r?.creatorBalancePct, 1),
    platform: l?.platform, devBuy: round(l?.devBuySol, 2), creator24h: l?.creatorLaunches24h, creatorRugs: l?.creatorRugs,
    gradMin: l?.launchedAt && l.graduatedAt ? Math.round((l.graduatedAt - l.launchedAt) / MIN) : undefined,
    bundlePct: round(b?.early?.bundlePct, 1), insiderHold: round(b?.insiderHoldingPct, 1), clusterPct: round(b?.maxClusterPct, 1),
    freshTop10: round(b?.freshTop10Ratio, 2), rtLoss: round(t?.roundTripLossPct, 1), impact: t ? round(Math.max(t.buyPriceImpactPct, t.sellPriceImpactPct), 2) : undefined,
  };
}

/**
 * The measurement layer: every full screening, every strategy decision, and what each screened
 * token did afterwards, whether we traded it or not. This is how filters and strategies get judged.
 */
export class Journal {
  constructor(private sql: Sql, private opts: { shadow: boolean } = { shadow: true }) {}

  recordScreening(r: ScreenResult, origin?: string, now = Date.now()) {
    const s = r.snapshot;
    const hard = r.verdict.results.filter((x) => !x.pass && x.severity === 'hard').map((x) => x.id);
    const soft = r.verdict.results.filter((x) => !x.pass && x.severity === 'soft').map((x) => x.id);
    const m = s.market;
    const reason = r.verdict.results.filter((x) => !x.pass && x.severity === 'hard').map((x) => x.reason).join('; ').slice(0, 300) || null;
    this.sql.run(`INSERT INTO screenings (mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, price_usd, liquidity_usd, mcap_usd, features, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.mint, now, s.symbol, origin ?? null, r.stoppedAt ?? null, r.verdict.safe ? 1 : 0, r.verdict.score,
      hard.join(','), soft.join(','), m?.priceUsd ?? null, m?.liquidityUsd ?? null, m?.marketCapUsd ?? null, JSON.stringify(featuresOf(s)), reason);

    if (!this.opts.shadow || !m || !(m.priceUsd > 0)) return;
    const verdict = r.verdict.safe ? 'pass' : 'reject';
    const existing = this.sql.get<{ verdict: string }>('SELECT verdict FROM outcomes WHERE mint = ?', s.mint);
    // First sighting starts tracking; a later PASS restarts it from the price we could actually have bought at.
    if (existing && !(existing.verdict === 'reject' && verdict === 'pass')) return;
    this.sql.run(`INSERT INTO outcomes (mint, symbol, first_at, verdict, stage, reasons, price0, liq0, max_mult, min_mult, last_price, last_liq, rugged, next_at, done, path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, 0, ?, 0, '[[0,1]]')
      ON CONFLICT(mint) DO UPDATE SET first_at = excluded.first_at, verdict = excluded.verdict, stage = excluded.stage, reasons = excluded.reasons,
        price0 = excluded.price0, liq0 = excluded.liq0, p15 = NULL, p60 = NULL, p240 = NULL, max_mult = 1, min_mult = 1,
        last_price = excluded.last_price, last_liq = excluded.last_liq, rugged = 0, next_at = excluded.next_at, done = 0, misses = 0, path = excluded.path`,
      s.mint, s.symbol, now, verdict, r.stoppedAt ?? null, hard.join(','), m.priceUsd, m.liquidityUsd, m.priceUsd, m.liquidityUsd, now + sampleEvery(verdict, 0) * MIN);
  }

  recordDecision(d: DecisionRecord, now = Date.now()) {
    this.sql.run('INSERT INTO decisions (at, mint, symbol, strategy, action, conviction, size_sol, rationale, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      now, d.mint, d.symbol ?? null, d.strategy, d.action, d.conviction ?? null, d.sizeSol ?? null, d.rationale ?? null, JSON.stringify(d.data ?? {}));
  }

  /** A confirmed rug (feed) settles the outcome immediately. */
  markRugged(mint: string) {
    this.sql.run('UPDATE outcomes SET rugged = 1, min_mult = 0 WHERE mint = ?', mint);
  }

  dueOutcomes(now: number, limit = 60): string[] {
    return this.sql.all<{ mint: string }>('SELECT mint FROM outcomes WHERE done = 0 AND next_at <= ? ORDER BY next_at LIMIT ?', now, limit).map((r) => r.mint);
  }

  /**
   * Records one price sample. `price`/`liquidity` undefined means no pool was found (pulled or delisted).
   */
  sample(mint: string, price: number | undefined, liquidity: number | undefined, now = Date.now()) {
    const o = this.sql.get<OutcomeRow>('SELECT * FROM outcomes WHERE mint = ?', mint);
    if (!o) return;
    // Past the tracking window (only after downtime): close it with what was measured in time, nothing later.
    if ((now - o.first_at) / MIN > HORIZON_MIN + lateBy(HORIZON_MIN)) {
      this.sql.run('UPDATE outcomes SET done = 1, misses = 0 WHERE mint = ?', mint);
      return;
    }
    if (price === undefined && o.rugged !== 1 && (o.misses ?? 0) + 1 < MISSES_FOR_GONE) {
      this.sql.run('UPDATE outcomes SET misses = misses + 1, next_at = ? WHERE mint = ?', Math.round(now + MISS_RETRY_MIN * MIN), mint);
      return;
    }
    const ageMin = (now - o.first_at) / MIN;
    const mult = price !== undefined && o.price0 > 0 ? price / o.price0 : 0;
    const poolGone = price === undefined || (o.liq0 && liquidity !== undefined && liquidity < o.liq0 * (1 - RUG_DRAWDOWN));
    const rugged = o.rugged === 1 || poolGone || mult <= 1 - RUG_DRAWDOWN;
    // A checkpoint sampled too late stays unknown rather than wrong.
    const set = (col: 'p15' | 'p60' | 'p240', cp: number) => (o[col] === null && ageMin >= cp && ageMin <= cp + lateBy(cp) ? mult : o[col]);
    const p15 = set('p15', 15), p60 = set('p60', 60), p240 = set('p240', 240);
    const done = ageMin >= HORIZON_MIN || (rugged && mult < 0.05);
    // Next sample: the sooner of the next checkpoint and the regular interval.
    const nextCp = CHECKPOINTS_MIN.find((cp) => cp > ageMin);
    const nextAt = Math.min(now + sampleEvery(o.verdict, ageMin) * MIN, nextCp !== undefined ? o.first_at + nextCp * MIN + 30_000 : Infinity);
    // A pulled pool is worth nothing to a holder, whatever the last trade printed.
    const path = appendPath(o.path, ageMin, poolGone ? 0 : mult);
    this.sql.run(`UPDATE outcomes SET p15 = ?, p60 = ?, p240 = ?, max_mult = ?, min_mult = ?, last_price = ?, last_liq = ?, rugged = ?, next_at = ?, done = ?, misses = 0, path = ? WHERE mint = ?`,
      p15, p60, p240, Math.max(o.max_mult, mult), Math.min(o.min_mult, mult), price ?? null, liquidity ?? null,
      rugged ? 1 : 0, Math.round(nextAt), done ? 1 : 0, path, mint);
  }

  /** Keeps the journal to the last 30 days (screenings carry a features blob; nothing older is used for learning). */
  prune(now = Date.now()) {
    const cutoff = now - SCREENINGS_KEEP_DAYS * 24 * 60 * MIN;
    this.sql.run('DELETE FROM screenings WHERE at < ?', cutoff);
    this.sql.run('DELETE FROM outcomes WHERE first_at < ?', cutoff);
    this.sql.run('DELETE FROM decisions WHERE at < ?', cutoff);
  }
}

/** Samples due shadow outcomes with batched DexScreener calls (30 mints per request). */
export class OutcomeTracker {
  constructor(private journal: Journal, private fetchPairs: (mints: string[]) => Promise<Map<string, DsPair[]>> = getPairsBatch) {}

  async run(now = Date.now(), limit = 60): Promise<number> {
    const due = this.journal.dueOutcomes(now, limit);
    if (due.length === 0) return 0;
    try {
      const pairs = await this.fetchPairs(due);
      // Nothing back for a whole batch is an API problem (rate limit, outage), not every token rugging at once.
      if (due.length >= 3 && ![...pairs.values()].some((ps) => ps.length > 0)) { log.debug('outcome sampling: empty response, retrying later'); return 0; }
      for (const mint of due) {
        const { market } = bestMarket(mint, pairs.get(mint) ?? []);
        this.journal.sample(mint, market && market.priceUsd > 0 ? market.priceUsd : undefined, market?.liquidityUsd, now);
      }
    } catch (err) {
      log.debug('outcome sampling failed', { err: String(err) });
      return 0;
    }
    return due.length;
  }
}
