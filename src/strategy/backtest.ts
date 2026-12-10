/**
 * Exit-rule backtester and auto-tuner.
 *
 * The journal follows every screened token for 4 hours and (from schema v9) keeps its price path:
 * [minutes since screening, price / price at screening] pairs. Replaying the bot's exit rules on those
 * paths answers "what would these stop / take-profit / trailing / time settings have made on the tokens
 * this bot actually passed?" without spending anything and without any outside service.
 *
 * Honest limits, also shown in the app:
 * - Paths are sampled every 3 minutes (first hour) then every 15, so peaks and dips between samples are
 *   missed; stops fill at the next sampled price (gaps included), which is pessimistic for stops and
 *   optimistic for nothing.
 * - Costs are the paper executor's (extra slippage each way + network fee) plus half of each token's measured
 *   round-trip loss per side (price impact at the position size, from the Jupiter quote at screening).
 * - Past paths do not guarantee future ones: the tuner only suggests settings that also win on the most
 *   recent 30% of tokens it did not tune on, with a minimum sample.
 */

export type PricePath = [minutes: number, mult: number][];

export interface ExitParams {
  stopLossPct: number;
  /** Take-profit ladder: gain % and fraction of the CURRENT holding sold at that level. */
  tp: { gainPct: number; sellFraction: number }[];
  breakevenAfterTp: boolean;
  /** 0 = trailing stop off. */
  trailingActivatePct: number;
  trailingStopPct: number;
  maxHoldMinutes: number;
  /** 0 = off. */
  staleAfterMinutes: number;
  staleMaxMovePct: number;
}

export interface CostModel {
  /** Extra slippage per side, % (the paper executor's PAPER_EXTRA_SLIPPAGE_PCT). */
  slippagePct: number;
  /** Network + priority fee per transaction, as a fraction of the position size. */
  feeFrac: number;
}

export interface TradeSim {
  /** Net return on the SOL put in: 0.2 = +20%, -1 = everything lost. */
  ret: number;
  exit: string;
  heldMin: number;
}

/** Parses a stored path (JSON) defensively: anything malformed is dropped. */
export function parsePath(raw: string | null | undefined): PricePath | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return undefined;
    const out: PricePath = [];
    for (const p of v) {
      if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number' && Number.isFinite(p[0]) && Number.isFinite(p[1])) out.push([p[0], Math.max(0, p[1])]);
    }
    return out.length ? out : undefined;
  } catch { return undefined; }
}

/** Largest gap between samples a replayable path may have (normal spacing is 3 or 15 minutes). */
export const MAX_PATH_GAP_MIN = 45;

/**
 * True when a path can be replayed: it starts at the screening, has a later sample, and has no hole left by
 * downtime (a stop or take-profit that would have fired inside the hole can't be replayed).
 */
export function usablePath(p: PricePath | undefined): p is PricePath {
  if (!p || p.length < 2 || p[0]![0] !== 0) return false;
  for (let i = 1; i < p.length; i++) if (p[i]![0] - p[i - 1]![0] > MAX_PATH_GAP_MIN) return false;
  return true;
}

/**
 * Replays one entry at the screened price (mult 1) along a path with the same rule order as
 * RiskManager.exitAction: stop (break-even after a take-profit) -> trailing -> take-profit -> max hold -> stale.
 * The liquidity-pull exit is not modelled: a pulled pool shows up as a price of 0 on the path.
 */
export function simulate(path: PricePath, p: ExitParams, cost: CostModel): TradeSim {
  const keep = Math.max(0, 1 - cost.slippagePct / 100);
  // Buying 1 unit of SOL: fee on top, and slippage means we hold `keep` worth of tokens at mult 1.
  const spent = 1 + cost.feeFrac;
  let held = keep; // token holding, valued in "SOL at mult 1"
  let got = 0;
  let tpFilled = 0;
  let breakeven = false;
  let peak = 1;
  const sell = (fraction: number, m: number) => {
    const q = held * fraction;
    held -= q;
    got += Math.max(0, q * m * keep - cost.feeFrac);
  };
  let last: [number, number] = [0, 1];
  for (const [t, m] of path) {
    last = [t, m];
    peak = Math.max(peak, m);
    const stop = breakeven ? 1 : 1 - p.stopLossPct / 100;
    if (m <= stop) { sell(1, m); return done(t, breakeven ? 'break-even stop' : 'stop loss'); }
    if (p.trailingActivatePct > 0 && peak >= 1 + p.trailingActivatePct / 100 && m <= peak * (1 - p.trailingStopPct / 100)) {
      sell(1, m); return done(t, 'trailing stop');
    }
    // Several ladder levels can fill on one sample after a jump.
    let level = p.tp[tpFilled];
    while (level && m >= 1 + level.gainPct / 100 && held > 0) {
      sell(level.sellFraction, m);
      tpFilled++;
      if (p.breakevenAfterTp) breakeven = true;
      if (held <= 1e-9) return done(t, `take profit ${tpFilled}`);
      level = p.tp[tpFilled];
    }
    if (t >= p.maxHoldMinutes) { sell(1, m); return done(t, 'max hold'); }
    if (p.staleAfterMinutes > 0 && t >= p.staleAfterMinutes && tpFilled === 0 && Math.abs(m - 1) * 100 < p.staleMaxMovePct) {
      sell(1, m); return done(t, 'stale');
    }
  }
  // Path ended (4 hours tracked) with something still held: sold at the last price.
  if (held > 0) sell(1, last[1]);
  return done(last[0], 'end of data');

  function done(t: number, exit: string): TradeSim {
    return { ret: got / spent - 1, exit, heldMin: t };
  }
}

export interface Stats {
  n: number;
  /** Mean net return per trade (expectancy), e.g. 0.05 = +5% per trade. */
  avgRet: number;
  winRate: number;
  /** Sum of returns: what equal-size trades in every token would have made, in position sizes. */
  total: number;
  worst: number;
  best: number;
  /** Gross profit / gross loss; Infinity when nothing lost. */
  profitFactor: number;
  exits: Record<string, number>;
}

/**
 * `extraSlip[i]`: additional slippage per side for path i, % (e.g. half the token's measured round-trip loss, which
 * includes price impact at the position size).
 */
export function evaluate(paths: PricePath[], p: ExitParams, cost: CostModel, extraSlip?: number[]): Stats {
  let total = 0, wins = 0, gp = 0, gl = 0, worst = Infinity, best = -Infinity;
  const exits: Record<string, number> = {};
  for (let i = 0; i < paths.length; i++) {
    const x = extraSlip?.[i] ?? 0;
    const r = simulate(paths[i]!, p, x > 0 ? { ...cost, slippagePct: cost.slippagePct + x } : cost);
    total += r.ret;
    if (r.ret > 0) { wins++; gp += r.ret; } else gl -= r.ret;
    worst = Math.min(worst, r.ret);
    best = Math.max(best, r.ret);
    exits[r.exit] = (exits[r.exit] ?? 0) + 1;
  }
  const n = paths.length;
  return {
    n, total, exits,
    avgRet: n ? total / n : 0,
    winRate: n ? wins / n : 0,
    worst: n ? worst : 0,
    best: n ? best : 0,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
  };
}

/** Values the tuner tries for each setting (all inside the app's settings bounds). */
export const GRID = {
  stopLossPct: [10, 15, 20, 25, 30, 40, 50],
  tp1GainPct: [20, 30, 50, 75, 100, 150, 200],
  tp1SellFraction: [0.25, 0.35, 0.5, 0.75, 1],
  tp2GainPct: [0, 100, 150, 200, 300, 500],
  trailingActivatePct: [0, 20, 30, 40, 60, 100],
  trailingStopPct: [10, 15, 20, 25, 35, 50],
  maxHoldMinutes: [30, 60, 90, 120, 180, 240],
  staleAfterMinutes: [0, 20, 30, 45, 60, 90],
} as const;

type Knob = keyof typeof GRID;

const get = (p: ExitParams, k: Knob): number => {
  switch (k) {
    case 'tp1GainPct': return p.tp[0]?.gainPct ?? 0;
    case 'tp1SellFraction': return p.tp[0]?.sellFraction ?? 1;
    case 'tp2GainPct': return p.tp[1]?.gainPct ?? 0;
    default: return p[k];
  }
};

/** Copy of p with one knob changed. The ladder is kept valid: level 2 is above level 1 or removed. */
export function withKnob(p: ExitParams, k: Knob, v: number): ExitParams {
  const q: ExitParams = { ...p, tp: p.tp.map((l) => ({ ...l })) };
  const tp2Sell = p.tp[1]?.sellFraction ?? 1;
  if (k === 'tp1GainPct') q.tp[0] = { gainPct: v, sellFraction: q.tp[0]?.sellFraction ?? 0.5 };
  else if (k === 'tp1SellFraction') q.tp[0] = { gainPct: q.tp[0]?.gainPct ?? 50, sellFraction: v };
  else if (k === 'tp2GainPct') {
    if (v <= 0) q.tp = q.tp.slice(0, 1);
    else q.tp[1] = { gainPct: v, sellFraction: tp2Sell };
  } else q[k] = v;
  // A first level selling everything leaves nothing for level 2; level 2 must sit above level 1.
  if (q.tp[0] && (q.tp[0].sellFraction >= 1 || (q.tp[1] && q.tp[1].gainPct <= q.tp[0].gainPct))) q.tp = q.tp.slice(0, 1);
  return q;
}

/** Score the tuner maximises: expectancy, lightly penalising a terrible worst case. */
const objective = (s: Stats) => s.avgRet + 0.02 * Math.max(-1, s.worst);

/**
 * Coordinate descent over GRID from a starting point: change one setting at a time to its best value,
 * repeat until nothing improves (at most `rounds`). Cheap enough for a Worker request: about
 * 50 evaluations per round.
 */
export function tune(paths: PricePath[], start: ExitParams, cost: CostModel, rounds = 3, extraSlip?: number[]): { params: ExitParams; stats: Stats; evaluations: number } {
  let best = start;
  let bestStats = evaluate(paths, best, cost, extraSlip);
  let evaluations = 1;
  for (let r = 0; r < rounds; r++) {
    let improved = false;
    for (const k of Object.keys(GRID) as Knob[]) {
      for (const v of GRID[k]) {
        if (get(best, k) === v) continue;
        const cand = withKnob(best, k, v);
        const s = evaluate(paths, cand, cost, extraSlip);
        evaluations++;
        if (objective(s) > objective(bestStats) + 1e-9) { best = cand; bestStats = s; improved = true; }
      }
    }
    if (!improved) break;
  }
  return { params: best, stats: bestStats, evaluations };
}

export interface LabSample {
  at: number;
  path: PricePath;
  /** Extra slippage per side for this token, % (half its measured round-trip loss). */
  extraSlipPct?: number;
}

export interface LabReport {
  /** Tokens with a recorded path, after the cut-off. */
  samples: number;
  minSamples: number;
  current: { params: ExitParams; all: Stats; test?: Stats };
  suggested?: { params: ExitParams; all: Stats; train: Stats; test: Stats; changes: { key: string; label: string; from: number; to: number }[] };
  /** Why no suggestion (too few samples, or nothing beat the current settings out of sample). */
  verdict: string;
  cost: CostModel;
}

export const MIN_LAB_SAMPLES = 30;

/** What the app's Settings keys are, for each tuned setting (the Apply button sends these). */
export const SETTING_OF: Record<Knob, { key: string; label: string; toSetting: (v: number) => number }> = {
  stopLossPct: { key: 'stopLossPct', label: 'Stop loss %', toSetting: (v) => v },
  tp1GainPct: { key: 'tp1GainPct', label: 'First take-profit at %', toSetting: (v) => v },
  tp1SellFraction: { key: 'tp1SellPct', label: 'First take-profit sells %', toSetting: (v) => Math.round(v * 100) },
  tp2GainPct: { key: 'tp2GainPct', label: 'Second take-profit at % (0 = off)', toSetting: (v) => v },
  trailingActivatePct: { key: 'trailingActivatePct', label: 'Trailing stop starts at %', toSetting: (v) => v },
  trailingStopPct: { key: 'trailingStopPct', label: 'Trailing stop distance %', toSetting: (v) => v },
  maxHoldMinutes: { key: 'maxHoldMinutes', label: 'Max hold (min)', toSetting: (v) => v },
  staleAfterMinutes: { key: 'staleAfterMinutes', label: 'Stale exit after (min, 0 = off)', toSetting: (v) => v },
};

/**
 * Tunes on the older 70% of samples, checks on the newer 30%. A suggestion is made only when it beats the
 * current settings on both halves and is profitable on the unseen half.
 */
export function lab(samples: LabSample[], current: ExitParams, cost: CostModel, minSamples = MIN_LAB_SAMPLES): LabReport {
  const sorted = [...samples].sort((a, b) => a.at - b.at);
  const paths = sorted.map((s) => s.path);
  const extra = sorted.map((s) => s.extraSlipPct ?? 0);
  const all = evaluate(paths, current, cost, extra);
  const base: LabReport = { samples: paths.length, minSamples, current: { params: current, all }, verdict: '', cost };
  if (paths.length < minSamples) {
    base.verdict = `Needs ${minSamples} tracked tokens that passed the filters; has ${paths.length}. Keep the bot running.`;
    return base;
  }
  const cut = Math.floor(paths.length * 0.7);
  const train = paths.slice(0, cut), test = paths.slice(cut);
  const exTrain = extra.slice(0, cut), exTest = extra.slice(cut);
  const curTrain = evaluate(train, current, cost, exTrain), curTest = evaluate(test, current, cost, exTest);
  base.current.test = curTest;
  const t = tune(train, current, cost, 3, exTrain);
  const sugTest = evaluate(test, t.params, cost, exTest);
  const changes = (Object.keys(GRID) as Knob[])
    .filter((k) => get(current, k) !== get(t.params, k))
    .map((k) => ({ key: SETTING_OF[k].key, label: SETTING_OF[k].label, from: SETTING_OF[k].toSetting(get(current, k)), to: SETTING_OF[k].toSetting(get(t.params, k)) }));
  if (changes.length === 0) { base.verdict = 'Your current exit settings are already the best the lab found.'; return base; }
  const beatsTrain = objective(t.stats) > objective(curTrain) + 0.005;
  const beatsTest = objective(sugTest) > objective(curTest) + 0.005;
  if (!beatsTrain || !beatsTest || sugTest.avgRet <= 0) {
    base.verdict = beatsTrain
      ? 'The best settings on older tokens did not hold up on the newest ones, so nothing is suggested (it would be curve-fitting).'
      : 'No change beat your current settings.';
    return base;
  }
  base.suggested = { params: t.params, all: evaluate(paths, t.params, cost, extra), train: t.stats, test: sugTest, changes };
  base.verdict = `Suggested settings made ${pctStr(sugTest.avgRet)} per trade on the newest ${test.length} tokens vs ${pctStr(curTest.avgRet)} with yours.`;
  return base;
}

const pctStr = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

/** Appends a sample to a stored path (JSON), thinning it so it never grows past `max` points. */
export function appendPath(raw: string | null | undefined, minutes: number, mult: number, max = 80): string {
  const p = parsePath(raw) ?? [];
  p.push([Math.round(minutes * 10) / 10, Math.round(mult * 10_000) / 10_000]);
  while (p.length > max) p.splice(1, 1); // keep the first point, drop the oldest after it
  return JSON.stringify(p);
}
