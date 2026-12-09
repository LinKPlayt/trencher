import type { Config } from '../config.js';
import type { Sql } from '../store/sql.js';
import { evaluate, lab, parsePath, type CostModel, type ExitParams, type LabReport, type LabSample, type Stats } from '../strategy/backtest.js';

/** Most recent finished outcomes the lab replays (bounded so one request stays within a few milliseconds of CPU on Workers Free). */
const MAX_ROWS = 300;

export const AGE_BUCKETS: { label: string; lo: number; hi: number }[] = [
  { label: 'under 30 min', lo: 0, hi: 30 },
  { label: '30-60 min', lo: 30, hi: 60 },
  { label: '60-90 min', lo: 60, hi: 90 },
  { label: '90 min-3 h', lo: 90, hi: 180 },
  { label: '3-12 h', lo: 180, hi: 720 },
  { label: 'over 12 h', lo: 720, hi: Infinity },
];

export interface AgeBucket { label: string; n: number; rugged: number; stats: Stats }

export interface StrategyLab extends LabReport {
  at: number;
  /** Tokens that passed every filter, by pool age when screened: what the current exits made of each group. */
  byAge: AgeBucket[];
  minTokenAgeMinutes: number;
  /** True when exits were tuned only on tokens at least minTokenAgeMinutes old (enough of them). */
  ageFiltered: boolean;
}

export function exitParamsOf(c: Config): ExitParams {
  const r = c.risk;
  return {
    stopLossPct: r.stopLossPct,
    tp: r.takeProfitLevels.map((l) => ({ ...l })),
    breakevenAfterTp: r.breakevenAfterTp,
    trailingActivatePct: r.trailingActivatePct,
    trailingStopPct: r.trailingStopPct,
    maxHoldMinutes: r.maxHoldMinutes,
    staleAfterMinutes: r.staleAfterMinutes,
    staleMaxMovePct: r.staleMaxMovePct,
  };
}

export function costOf(c: Config): CostModel {
  return { slippagePct: c.wallet.paperExtraSlippagePct, feeFrac: 0.0005 / Math.max(0.01, c.risk.positionSizeSol) };
}

/**
 * Replays the current exit rules on every recent token that passed the filters, breaks results down by
 * token age, and tunes the exits (see strategy/backtest.ts). Reads at most MAX_ROWS rows; writes nothing.
 */
export function runLab(sql: Sql, c: Config, now = Date.now()): StrategyLab {
  const rows = sql.all<{ first_at: number; path: string | null; rugged: number; age: number | null; rt: number | null }>(
    `SELECT o.first_at, o.path, o.rugged, json_extract(s.features, '$.ageMin') AS age, json_extract(s.features, '$.rtLoss') AS rt
     FROM outcomes o LEFT JOIN screenings s ON s.mint = o.mint AND s.at = o.first_at
     WHERE o.done = 1 AND o.verdict = 'pass' AND o.path IS NOT NULL
     ORDER BY o.first_at DESC LIMIT ?`, MAX_ROWS);
  const all: (LabSample & { age?: number; rugged: boolean })[] = [];
  for (const r of rows) {
    const path = parsePath(r.path);
    // Rows tracked before paths were recorded start mid-way: replaying them from there would be wrong.
    if (!path || path[0]![0] !== 0 || path.length < 2) continue;
    // Measured round-trip loss (price impact both ways at the position size): half of it on each side.
    const rt = typeof r.rt === 'number' && Number.isFinite(r.rt) ? Math.max(0, Math.min(20, r.rt)) : 0;
    all.push({ at: r.first_at, path, extraSlipPct: rt / 2, age: typeof r.age === 'number' ? r.age : undefined, rugged: r.rugged === 1 });
  }
  const current = exitParamsOf(c);
  const cost = costOf(c);
  const byAge = AGE_BUCKETS.map((b) => {
    const xs = all.filter((s) => s.age !== undefined && s.age >= b.lo && s.age < b.hi);
    return { label: b.label, n: xs.length, rugged: xs.filter((s) => s.rugged).length, stats: evaluate(xs.map((s) => s.path), current, cost, xs.map((s) => s.extraSlipPct ?? 0)) };
  }).filter((b) => b.n > 0);
  const minAge = c.safety.minTokenAgeMinutes;
  const eligible = all.filter((s) => s.age === undefined || s.age >= minAge);
  const report = lab(eligible.length >= 30 ? eligible : all, current, cost);
  return { ...report, at: now, byAge, minTokenAgeMinutes: minAge, ageFiltered: eligible.length >= 30 && eligible.length < all.length };
}
