import type { Config } from '../config.js';
import { GRADUATION_STRATEGY } from '../strategy/graduation.js';
import type { Sql } from '../store/sql.js';
import { evaluate, lab, parsePath, usablePath, type CostModel, type ExitParams, type LabReport, type LabSample, type Stats } from '../strategy/backtest.js';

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

export interface EntryGroup { key: 'picked' | 'passed' | 'undecided'; label: string; n: number; stats: Stats }

/** Minimum tokens in each of "picked" and "passed over" before the entry check gives a verdict. */
export const MIN_ENTRY_GROUP = 10;

export interface StrategyLab extends LabReport {
  at: number;
  /**
   * Entry check: of the tokens that passed every filter, what the current exits made of the ones the strategy picked
   * vs the ones it passed over. If the picks don't beat the rest, the entry rules aren't adding anything.
   */
  entries: { groups: EntryGroup[]; verdict: string };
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
  const rows = sql.all<{ mint: string; first_at: number; path: string | null; rugged: number; age: number | null; rt: number | null }>(
    `SELECT o.mint, o.first_at, o.path, o.rugged, json_extract(s.features, '$.ageMin') AS age, json_extract(s.features, '$.rtLoss') AS rt
     FROM outcomes o LEFT JOIN screenings s ON s.mint = o.mint AND s.at = o.first_at
     WHERE o.done = 1 AND o.verdict = 'pass' AND o.path IS NOT NULL
     ORDER BY o.first_at DESC LIMIT ?`, MAX_ROWS);
  const all: (LabSample & { mint: string; age?: number; rugged: boolean })[] = [];
  for (const r of rows) {
    const path = parsePath(r.path);
    // Rows tracked before paths were recorded start mid-way, and paths with a hole (downtime) can't be replayed.
    if (!usablePath(path)) continue;
    // Measured round-trip loss (price impact both ways at the position size): half of it on each side.
    const rt = typeof r.rt === 'number' && Number.isFinite(r.rt) ? Math.max(0, Math.min(20, r.rt)) : 0;
    all.push({ mint: r.mint, at: r.first_at, path, extraSlipPct: rt / 2, age: typeof r.age === 'number' ? r.age : undefined, rugged: r.rugged === 1 });
  }
  const current = exitParamsOf(c);
  const cost = costOf(c);
  const byAge = AGE_BUCKETS.map((b) => {
    const xs = all.filter((s) => s.age !== undefined && s.age >= b.lo && s.age < b.hi);
    return { label: b.label, n: xs.length, rugged: xs.filter((s) => s.rugged).length, stats: evaluate(xs.map((s) => s.path), current, cost, xs.map((s) => s.extraSlipPct ?? 0)) };
  }).filter((b) => b.n > 0);
  const entries = entryCheck(sql, all, current, cost);
  const minAge = c.safety.minTokenAgeMinutes;
  const eligible = all.filter((s) => s.age === undefined || s.age >= minAge);
  const report = lab(eligible.length >= 30 ? eligible : all, current, cost);
  return { ...report, at: now, byAge, entries, minTokenAgeMinutes: minAge, ageFiltered: eligible.length >= 30 && eligible.length < all.length };
}

const DECISION_WINDOW_MS = 10 * 60_000;
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

/** Joins each replayed token to the strategy's decision right after its screening (one indexed range read). */
function entryCheck(sql: Sql, samples: (LabSample & { mint: string })[], current: ExitParams, cost: CostModel): StrategyLab['entries'] {
  if (samples.length === 0) return { groups: [], verdict: '' };
  const from = Math.min(...samples.map((s) => s.at));
  const to = Math.max(...samples.map((s) => s.at)) + DECISION_WINDOW_MS;
  const decisions = sql.all<{ mint: string; at: number; action: string }>(
    // The graduation play trades curve tokens on its own signal: its decisions don't judge the main strategy's picks.
    'SELECT mint, at, action FROM decisions WHERE at >= ? AND at <= ? AND strategy IS NOT ? ORDER BY at LIMIT 20000', from, to, GRADUATION_STRATEGY);
  const byMint = new Map<string, { at: number; action: string }[]>();
  for (const d of decisions) {
    const xs = byMint.get(d.mint) ?? [];
    xs.push(d);
    byMint.set(d.mint, xs);
  }
  const groups: Record<EntryGroup['key'], (typeof samples)[number][]> = { picked: [], passed: [], undecided: [] };
  for (const s of samples) {
    const d = byMint.get(s.mint)?.find((x) => x.at >= s.at && x.at <= s.at + DECISION_WINDOW_MS);
    groups[!d ? 'undecided' : d.action === 'buy' ? 'picked' : 'passed'].push(s);
  }
  const LABELS: Record<EntryGroup['key'], string> = { picked: 'Picked to buy', passed: 'Passed over', undecided: 'Not judged (entries were closed)' };
  const out: EntryGroup[] = (Object.keys(groups) as EntryGroup['key'][])
    .map((k) => ({ key: k, label: LABELS[k], n: groups[k].length, stats: evaluate(groups[k].map((s) => s.path), current, cost, groups[k].map((s) => s.extraSlipPct ?? 0)) }))
    .filter((g) => g.n > 0);
  const picked = out.find((g) => g.key === 'picked'), passed = out.find((g) => g.key === 'passed');
  let verdict: string;
  if (!picked || !passed || picked.n < MIN_ENTRY_GROUP || passed.n < MIN_ENTRY_GROUP) {
    verdict = `Too early to judge the picks: needs ${MIN_ENTRY_GROUP} picked and ${MIN_ENTRY_GROUP} passed over (has ${picked?.n ?? 0} and ${passed?.n ?? 0}).`;
  } else if (picked.stats.avgRet > passed.stats.avgRet + 0.01) {
    verdict = `The picks made ${pct(picked.stats.avgRet)} per trade vs ${pct(passed.stats.avgRet)} for tokens passed over: the entry rules are adding value.`;
  } else {
    verdict = `The picks did no better than the tokens passed over (${pct(picked.stats.avgRet)} vs ${pct(passed.stats.avgRet)}): the entry rules are not adding value yet. Try the self-learning decision maker, or a different minimum token age.`;
  }
  return { groups: out, verdict };
}
