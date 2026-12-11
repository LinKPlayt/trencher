import { strategyWhere, type StrategyFilter } from '../portfolio/portfolio.js';
import { GRADUATION_STRATEGY } from '../strategy/graduation.js';
import type { Sql } from '../store/sql.js';

/** The main strategy's trades: every strategy but the graduation play, which is judged on its own record. */
export const MAIN_STRATEGY: StrategyFilter = { except: GRADUATION_STRATEGY };

export interface TradeStats {
  closed: number;
  wins: number;
  winRatePct: number;
  pnlSol: number;
  avgPnlPct: number;
  medianPnlPct: number;
  /** Gross profit / gross loss. >1 means winners outweigh losers. */
  profitFactor: number | null;
  bestPct: number | null;
  worstPct: number | null;
  avgHoldMinutes: number;
  byExitReason: { reason: string; n: number; pnlSol: number }[];
  /** Largest peak-to-trough fall of cumulative realised PnL (SOL, positive number). */
  maxDrawdownSol: number;
  /** Total PnL with the single best trade removed: is the edge more than one lucky hit? */
  pnlExBestSol: number;
  /** Days between the first and the latest closed trade in the window. */
  spanDays: number;
}

export interface ReadinessCheck { id: string; ok: boolean; detail: string }

export interface ShadowGroup {
  n: number;
  settled: number;
  /** Share that later rugged (pool pulled or -90%). */
  rugRatePct: number;
  /** Median price multiple 1h / 4h after screening (1 = flat). */
  medianX60: number | null;
  medianX240: number | null;
  /** Share that reached at least +50% at some point within 4h. */
  hit50Pct: number;
  /** Share that reached 2x. */
  hit100Pct: number;
}

export interface FilterStat {
  id: string;
  rejected: number;
  /** Of the tokens this filter rejected, the share that later rugged: its "rug precision". */
  rugRatePct: number;
  /** Of the tokens this filter rejected, the share that went 2x anyway: what it cost us. */
  missedWinnersPct: number;
}

export interface Report {
  generatedAt: number;
  mode: string;
  trades: TradeStats;
  open: { positions: number; costSol: number; valueSol: number };
  shadow: { passed: ShadowGroup; rejected: ShadowGroup; all: ShadowGroup };
  filters: FilterStat[];
  decisions: { strategy: string; action: string; n: number }[];
  /** Closed trades per strategy (version suffixes merged: momentum-v2 and momentum-v3 are both "momentum"). */
  byStrategy: { strategy: string; closed: number; wins: number; pnlSol: number; avgPnlPct: number }[];
  screenings24h: { total: number; passed: number };
  /** Go-live checklist computed from the journal. Advisory: nothing enforces it, but read it before funding a wallet. */
  readiness: { ready: boolean; checks: ReadinessCheck[] };
}

/** Thresholds for the go-live checklist. Deliberately strict: meme-coin returns are fat-tailed and noisy. */
export const READINESS = {
  minTrades: 40,
  minSpanDays: 7,
  minProfitFactor: 1.3,
  minSettledShadow: 30,
  maxPassedRugRatePct: 10,
};

/** The go-live checks that judge the trading itself (the rest judge the filters). Live mode requires these on paper. */
function tradeChecks(t: TradeStats): ReadinessCheck[] {
  const R = READINESS;
  return [
    { id: 'sample_size', ok: t.closed >= R.minTrades, detail: `${t.closed}/${R.minTrades} closed trades` },
    { id: 'time_span', ok: t.spanDays >= R.minSpanDays, detail: `${t.spanDays.toFixed(1)}/${R.minSpanDays} days of trading (different market regimes)` },
    { id: 'net_profit', ok: t.pnlSol > 0, detail: `PnL ${t.pnlSol} SOL after fees and paper slippage` },
    { id: 'profit_factor', ok: (t.profitFactor ?? (t.closed > 0 && t.pnlSol > 0 ? Infinity : 0)) >= R.minProfitFactor, detail: `profit factor ${t.profitFactor ?? 'n/a'} (need >= ${R.minProfitFactor})` },
    { id: 'not_one_lucky_trade', ok: t.pnlExBestSol > 0, detail: `PnL without the best trade ${t.pnlExBestSol} SOL` },
    { id: 'drawdown', ok: t.pnlSol > 0 && t.maxDrawdownSol <= t.pnlSol, detail: `max drawdown ${t.maxDrawdownSol} SOL vs PnL ${t.pnlSol} SOL (need PnL >= drawdown)` },
  ];
}

function readiness(t: TradeStats, shadow: Report['shadow']): Report['readiness'] {
  const R = READINESS;
  const p = shadow.passed, r = shadow.rejected;
  const checks: ReadinessCheck[] = [
    ...tradeChecks(t),
    { id: 'passed_tokens_rarely_rug', ok: p.settled >= R.minSettledShadow && p.rugRatePct <= R.maxPassedRugRatePct,
      detail: `${p.rugRatePct}% of ${p.settled} settled passed tokens rugged (need <= ${R.maxPassedRugRatePct}% over >= ${R.minSettledShadow})` },
    { id: 'filters_beat_baseline', ok: p.settled > 0 && r.settled > 0 && p.rugRatePct < r.rugRatePct,
      detail: `rug rate passed ${p.rugRatePct}% vs rejected ${r.rugRatePct}%` },
  ];
  return { ready: checks.every((c) => c.ok), checks };
}

export interface PaperProof { ok: boolean; passed: number; total: number; checks: ReadinessCheck[]; summary: string }

/**
 * Has paper trading proven a strategy? The trading checks of the go-live checklist, on its most recent 30 days of
 * paper trading. Each strategy is judged on its own trades (the main strategy by default, or the graduation play):
 * live mode opens nothing for a strategy until its own record passes (LIVE_REQUIRE_PAPER_PROOF). The window ends at the last
 * paper trade, not now: paper stops when live starts, and a proof must not quietly expire a month into live trading.
 */
export function paperProof(sql: Sql, now = Date.now(), f: StrategyFilter = MAIN_STRATEGY, what = 'the strategy'): PaperProof {
  const [cond, args] = strategyWhere(f);
  const last = sql.get<{ at: number | null }>(`SELECT MAX(closed_at) AS at FROM positions WHERE mode = 'paper' AND status = 'closed'${cond}`, ...args)?.at ?? now;
  const checks = tradeChecks(tradeStats(sql, 'paper', Math.min(now, last) - 30 * 86_400_000, f).trades);
  const failing = checks.filter((c) => !c.ok);
  return {
    ok: failing.length === 0, passed: checks.length - failing.length, total: checks.length, checks,
    summary: failing.length === 0 ? `paper trading proved ${what}`
      : `paper trading has not proven ${what} yet (${checks.length - failing.length}/${checks.length} checks; next: ${failing[0]!.id.replace(/_/g, ' ')}, ${failing[0]!.detail})`,
  };
}

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const pct = (n: number, d: number) => (d > 0 ? +((n / d) * 100).toFixed(1) : 0);
const r3 = (x: number | null) => (x === null ? null : +x.toFixed(3));

interface OutRow { verdict: string; reasons: string; p60: number | null; p240: number | null; max_mult: number; rugged: number; done: number }

function shadowGroup(rows: OutRow[]): ShadowGroup {
  const settled = rows.filter((r) => r.done === 1 || r.rugged === 1);
  return {
    n: rows.length,
    settled: settled.length,
    rugRatePct: pct(settled.filter((r) => r.rugged === 1).length, settled.length),
    medianX60: r3(median(rows.filter((r) => r.p60 !== null).map((r) => r.p60!))),
    medianX240: r3(median(rows.filter((r) => r.p240 !== null).map((r) => r.p240!))),
    hit50Pct: pct(settled.filter((r) => r.max_mult >= 1.5).length, settled.length),
    hit100Pct: pct(settled.filter((r) => r.max_mult >= 2).length, settled.length),
  };
}

/** Performance + filter-quality report from the journal. Pure SQL reads, cheap enough for every dashboard load. */
/** Closed-trade statistics for one mode since a time. */
function tradeStats(sql: Sql, mode: string, since: number, f?: StrategyFilter): { trades: TradeStats } {
  const [cond, args] = strategyWhere(f);
  const closed = sql.all<{ cost_sol: number; pnl_sol: number; opened_at: number; closed_at: number; exit_reason: string }>(
    `SELECT cost_sol, pnl_sol, opened_at, closed_at, exit_reason FROM positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?${cond}`,
    mode, since, ...args);
  closed.sort((a, b) => a.closed_at - b.closed_at);
  let cum = 0, peak = 0, maxDd = 0;
  for (const t of closed) { cum += t.pnl_sol; peak = Math.max(peak, cum); maxDd = Math.max(maxDd, peak - cum); }
  const best = closed.reduce((m, t) => Math.max(m, t.pnl_sol), -Infinity);
  const pnlPcts = closed.map((t) => (t.cost_sol > 0 ? (t.pnl_sol / t.cost_sol) * 100 : 0));
  const grossWin = closed.filter((t) => t.pnl_sol > 0).reduce((s, t) => s + t.pnl_sol, 0);
  const grossLoss = -closed.filter((t) => t.pnl_sol < 0).reduce((s, t) => s + t.pnl_sol, 0);
  const byReason = new Map<string, { n: number; pnlSol: number }>();
  for (const t of closed) {
    const key = (t.exit_reason ?? '?').split(' (')[0]!;
    const e = byReason.get(key) ?? { n: 0, pnlSol: 0 };
    e.n++; e.pnlSol += t.pnl_sol;
    byReason.set(key, e);
  }

  const trades: TradeStats = {
    closed: closed.length,
    wins: closed.filter((t) => t.pnl_sol > 0).length,
    winRatePct: pct(closed.filter((t) => t.pnl_sol > 0).length, closed.length),
    pnlSol: +closed.reduce((s, t) => s + t.pnl_sol, 0).toFixed(4),
    avgPnlPct: closed.length ? +(pnlPcts.reduce((a, b) => a + b, 0) / closed.length).toFixed(1) : 0,
    medianPnlPct: +(median(pnlPcts) ?? 0).toFixed(1),
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : null,
    bestPct: pnlPcts.length ? +Math.max(...pnlPcts).toFixed(1) : null,
    worstPct: pnlPcts.length ? +Math.min(...pnlPcts).toFixed(1) : null,
    avgHoldMinutes: closed.length ? Math.round(closed.reduce((s, t) => s + (t.closed_at - t.opened_at), 0) / closed.length / 60_000) : 0,
    byExitReason: [...byReason].map(([reason, v]) => ({ reason, n: v.n, pnlSol: +v.pnlSol.toFixed(4) })).sort((a, b) => b.n - a.n),
    maxDrawdownSol: +maxDd.toFixed(4),
    pnlExBestSol: closed.length ? +(cum - best).toFixed(4) : 0,
    spanDays: closed.length ? +((closed[closed.length - 1]!.closed_at - closed[0]!.opened_at) / 86_400_000).toFixed(2) : 0,
  };
  return { trades };
}

function byStrategy(sql: Sql, mode: string, since: number): Report['byStrategy'] {
  const rows = sql.all<{ strategy: string | null; cost_sol: number; pnl_sol: number }>(
    "SELECT strategy, cost_sol, pnl_sol FROM positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?", mode, since);
  const m = new Map<string, { closed: number; wins: number; pnl: number; pctSum: number }>();
  for (const r of rows) {
    const k = (r.strategy ?? 'unknown').replace(/-v\d+$/, '');
    const e = m.get(k) ?? { closed: 0, wins: 0, pnl: 0, pctSum: 0 };
    e.closed++; if (r.pnl_sol > 0) e.wins++; e.pnl += r.pnl_sol; e.pctSum += r.cost_sol > 0 ? (r.pnl_sol / r.cost_sol) * 100 : 0;
    m.set(k, e);
  }
  return [...m].map(([strategy, e]) => ({ strategy, closed: e.closed, wins: e.wins, pnlSol: +e.pnl.toFixed(4), avgPnlPct: +(e.pctSum / e.closed).toFixed(1) }))
    .sort((a, b) => b.closed - a.closed);
}

/** One strategy's closed trades (e.g. the graduation play, which runs next to the main strategy). */
export function strategyStats(sql: Sql, mode: string, strategy: string, since: number): TradeStats {
  return tradeStats(sql, mode, since, { only: strategy }).trades;
}

export function buildReport(sql: Sql, mode: string, now = Date.now(), sinceMs = 30 * 24 * 3_600_000): Report {
  const since = now - sinceMs;
  const { trades } = tradeStats(sql, mode, since);
  // The go-live checklist judges the main strategy: the graduation play has its own record and its own paper proof.
  const main = tradeStats(sql, mode, since, MAIN_STRATEGY).trades;
  const open = sql.all<{ cost_sol: number; tokens_bought: string; tokens_held: string; last_value_sol: number }>(
    "SELECT cost_sol, tokens_bought, tokens_held, last_value_sol FROM positions WHERE mode = ? AND status = 'open'", mode);

  const outcomes = sql.all<OutRow>('SELECT verdict, reasons, p60, p240, max_mult, rugged, done FROM outcomes WHERE first_at >= ?', since);
  const rejected = outcomes.filter((o) => o.verdict === 'reject');
  const filterIds = new Set(rejected.flatMap((o) => o.reasons.split(',').filter(Boolean)));
  const filters: FilterStat[] = [...filterIds].map((id) => {
    const hit = rejected.filter((o) => o.reasons.split(',').includes(id));
    const settled = hit.filter((o) => o.done === 1 || o.rugged === 1);
    return {
      id,
      rejected: hit.length,
      rugRatePct: pct(settled.filter((o) => o.rugged === 1).length, settled.length),
      missedWinnersPct: pct(settled.filter((o) => o.max_mult >= 2 && o.rugged === 0).length, settled.length),
    };
  }).sort((a, b) => b.rejected - a.rejected);

  // Unique tokens: a token re-checked five times is still one token screened.
  const s24 = sql.get<{ total: number; passed: number | null }>(
    'SELECT COUNT(DISTINCT mint) AS total, COUNT(DISTINCT CASE WHEN safe = 1 THEN mint END) AS passed FROM screenings WHERE at >= ?', now - 24 * 3_600_000);

  const shadow = {
    passed: shadowGroup(outcomes.filter((o) => o.verdict === 'pass')),
    rejected: shadowGroup(rejected),
    all: shadowGroup(outcomes),
  };

  return {
    generatedAt: now,
    mode,
    trades,
    open: {
      positions: open.length,
      costSol: +open.reduce((s, p) => s + p.cost_sol * Number((BigInt(p.tokens_held) * 1_000_000n) / (BigInt(p.tokens_bought) || 1n)) / 1_000_000, 0).toFixed(4),
      valueSol: +open.reduce((s, p) => s + p.last_value_sol, 0).toFixed(4),
    },
    shadow,
    filters,
    decisions: sql.all<{ strategy: string; action: string; n: number }>(
      'SELECT strategy, action, COUNT(*) AS n FROM decisions WHERE at >= ? GROUP BY strategy, action ORDER BY strategy, action', since),
    byStrategy: byStrategy(sql, mode, since),
    screenings24h: { total: s24?.total ?? 0, passed: s24?.passed ?? 0 },
    readiness: readiness(main, shadow),
  };
}

/** Plain-text rendering for the CLI. */
export function formatReport(r: Report): string {
  const t = r.trades;
  const g = (name: string, x: ShadowGroup) =>
    `  ${name.padEnd(9)} n=${x.n} settled=${x.settled} rug=${x.rugRatePct}% med1h=${x.medianX60 ?? '-'}x med4h=${x.medianX240 ?? '-'}x hit+50%=${x.hit50Pct}% hit2x=${x.hit100Pct}%`;
  const lines = [
    `TRENCHER REPORT (${r.mode}) ${new Date(r.generatedAt).toISOString()}`,
    '',
    `Trades: ${t.closed} closed, win rate ${t.winRatePct}%, PnL ${t.pnlSol} SOL, avg ${t.avgPnlPct}% / median ${t.medianPnlPct}%, profit factor ${t.profitFactor ?? 'n/a'}`,
    `        best ${t.bestPct ?? '-'}%, worst ${t.worstPct ?? '-'}%, avg hold ${t.avgHoldMinutes} min, max drawdown ${t.maxDrawdownSol} SOL`,
    ...t.byExitReason.map((e) => `        ${e.reason}: ${e.n} trades, ${e.pnlSol} SOL`),
    `Open:   ${r.open.positions} positions, cost ${r.open.costSol} SOL, value ${r.open.valueSol} SOL`,
    '',
    'Shadow outcomes (what screened tokens did afterwards, traded or not):',
    g('passed', r.shadow.passed),
    g('rejected', r.shadow.rejected),
    g('all', r.shadow.all),
    '',
    'Filters (tokens each hard filter rejected: how many later rugged vs. went 2x anyway):',
    ...r.filters.map((f) => `  ${f.id.padEnd(18)} rejected=${String(f.rejected).padEnd(5)} rugged=${String(f.rugRatePct).padEnd(5)}% missed2x=${f.missedWinnersPct}%`),
    '',
    `Screenings (24h): ${r.screenings24h.total}, passed ${r.screenings24h.passed}`,
    ...r.decisions.map((d) => `Decisions: ${d.strategy} ${d.action} x${d.n}`),
    '',
    `Go-live readiness: ${r.readiness.ready ? 'READY (all checks pass - still start with the smallest size)' : 'NOT READY'}`,
    ...r.readiness.checks.map((c) => `  [${c.ok ? 'x' : ' '}] ${c.id.padEnd(26)} ${c.detail}`),
  ];
  return lines.join('\n');
}
