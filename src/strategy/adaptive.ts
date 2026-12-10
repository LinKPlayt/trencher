import { featuresOf } from '../journal/journal.js';
import { log } from '../logger.js';
import type { ScreenResult } from '../safety/screener.js';
import { KeyValue, type Sql } from '../store/sql.js';
import { parsePath, simulate, usablePath, type CostModel, type ExitParams } from './backtest.js';
import { MomentumStrategy } from './momentum.js';
import type { Decision, Strategy, StrategyContext } from './strategy.js';

/**
 * A decision maker that learns from this bot's own results, free and on-device: no external API.
 *
 * Every screened token is followed for 4 hours by the journal (shadow tracking), traded or not. This
 * fits a small logistic regression on those outcomes: "given what the token looked like when it was
 * screened, did it go on to make a winning trade?" It then buys only candidates that the model ranks
 * well above what usually passes the filters. Until it has seen enough outcomes, or if its accuracy on
 * held-out recent data is no better than a coin flip, the rule-based momentum strategy decides.
 *
 * Like every strategy, it only sees tokens that passed every hard safety filter, and the risk
 * manager still sizes, caps and can veto each entry.
 */

type Raw = Record<string, unknown>;

/** Feature extractors over the journal's feature vector (see featuresOf). Missing values are imputed. */
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const log1p = (v: unknown) => { const n = num(v); return n === undefined ? undefined : Math.log1p(Math.max(0, n)); };
const clip = (v: unknown, lo: number, hi: number) => { const n = num(v); return n === undefined ? undefined : Math.max(lo, Math.min(hi, n)); };

export const FEATURES: { id: string; label: string; get: (f: Raw, safety: number) => number | undefined }[] = [
  { id: 'safety', label: 'Safety score', get: (_f, s) => s },
  { id: 'liq', label: 'Liquidity', get: (f) => log1p(f.liq) },
  { id: 'mcap', label: 'Market cap', get: (f) => log1p(f.mcap) },
  // Turnover: the strongest single predictor in the offline research (docs/RESEARCH.md) - heavily traded relative to size.
  { id: 'turnover', label: 'Volume vs market cap', get: (f) => { const v = num(f.vol1h), c = num(f.mcap); return v !== undefined && c ? Math.min(20, v / c) : undefined; } },
  { id: 'volLiq', label: 'Volume vs liquidity', get: (f) => { const v = num(f.vol1h), l = num(f.liq); return v !== undefined && l ? Math.min(20, v / l) : undefined; } },
  { id: 'buyShare', label: 'Buy pressure', get: (f) => { const b = num(f.buys1h), s = num(f.sells1h); return b !== undefined && s !== undefined && b + s > 0 ? b / (b + s) : undefined; } },
  { id: 'trades', label: 'Trade count', get: (f) => { const b = num(f.buys1h), s = num(f.sells1h); return b !== undefined && s !== undefined ? Math.log1p(b + s) : undefined; } },
  { id: 'chg5m', label: '5-minute price change', get: (f) => clip(f.chg5m, -90, 300) },
  { id: 'chg1h', label: '1-hour price change', get: (f) => clip(f.chg1h, -90, 1000) },
  { id: 'age', label: 'Pool age', get: (f) => log1p(f.ageMin) },
  { id: 'socials', label: 'Has socials', get: (f) => (f.socials === undefined ? undefined : f.socials ? 1 : 0) },
  { id: 'rcScore', label: 'RugCheck risk score', get: (f) => clip(f.rcScore, 0, 100) },
  { id: 'holders', label: 'Holder count', get: (f) => log1p(f.holders) },
  { id: 'top10', label: 'Top-10 holder share', get: (f) => clip(f.top10, 0, 100) },
  { id: 'insiders', label: 'Insider share', get: (f) => clip(f.insiders, 0, 100) },
  { id: 'creatorPct', label: 'Creator still holding', get: (f) => clip(f.creatorPct, 0, 100) },
  { id: 'devBuy', label: 'Dev buy at launch', get: (f) => clip(f.devBuy, 0, 50) },
  { id: 'gradMin', label: 'Time to graduate', get: (f) => log1p(f.gradMin) },
  { id: 'bundlePct', label: 'Bundled at launch', get: (f) => clip(f.bundlePct, 0, 100) },
  { id: 'clusterPct', label: 'Same-funder wallets', get: (f) => clip(f.clusterPct, 0, 100) },
  { id: 'freshTop10', label: 'New wallets in top 10', get: (f) => clip(f.freshTop10, 0, 1) },
  { id: 'rtLoss', label: 'Round-trip cost', get: (f) => clip(f.rtLoss, 0, 100) },
];

export interface AdaptiveModel {
  version: 1;
  trainedAt: number;
  samples: number;
  passSamples: number;
  positives: number;
  baseRate: number;
  /** Area under the ROC curve on the most recent 25% of samples (trained on the older 75%). */
  auc: number | null;
  mean: number[];
  std: number[];
  weights: number[];
  bias: number;
  /** Buy only above this predicted win probability (top quarter of what passes the filters). */
  threshold: number;
}

export interface AdaptiveStatus {
  ready: boolean;
  why: string;
  samples: number;
  needed: number;
  positives: number;
  baseRate: number | null;
  auc: number | null;
  trainedAt: number | null;
  /** What the model learned matters most, strongest first (+ helps, - hurts). */
  drivers: { feature: string; label: string; weight: number }[];
}

export interface AdaptiveOpts {
  /** Completed outcomes needed before the model may decide. */
  minSamples: number;
  /** Retrain at most this often. */
  retrainEveryMs?: number;
  /**
   * The bot's current exit rules and costs. When given, an outcome with a recorded price path is labelled by
   * replaying those exits on it (a win = it would have made money after costs), instead of the rough isWin rule.
   */
  exits?: () => { params: ExitParams; cost: CostModel };
}

const MODEL_KEY = 'adaptive.model';
const MIN_POSITIVES = 8;
const MIN_AUC = 0.55;
const MAX_SAMPLES = 5000;

/**
 * Win label: what our exits would have made of it. The first take-profit (+50%) reached with the
 * stop (-25%) never touched, or still up 15%+ an hour later without rugging.
 */
export const isWin = (o: { max_mult: number; min_mult: number; p60: number | null; rugged: number }) =>
  (o.max_mult >= 1.5 && o.min_mult > 0.75) || (o.rugged === 0 && o.p60 !== null && o.p60 >= 1.15);

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

export function auc(scores: number[], labels: number[]): number | null {
  const pos = labels.filter((y) => y === 1).length, neg = labels.length - pos;
  if (pos === 0 || neg === 0) return null;
  const idx = scores.map((s, i) => [s, labels[i]!] as const).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j < idx.length && idx[j]![0] === idx[i]![0]) j++;
    const avgRank = (i + j + 1) / 2;
    for (let k = i; k < j; k++) if (idx[k]![1] === 1) rankSum += avgRank;
    i = j;
  }
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

interface Sample { x: (number | undefined)[]; y: number; w: number; pass: boolean }

/** L2-regularised logistic regression by full-batch gradient descent on standardised features. */
export function fit(samples: Sample[], iters = 400, lr = 0.3, l2 = 0.02) {
  const d = FEATURES.length;
  const mean = new Array<number>(d).fill(0), std = new Array<number>(d).fill(1);
  for (let j = 0; j < d; j++) {
    const vals = samples.map((s) => s.x[j]).filter((v): v is number => v !== undefined);
    if (vals.length === 0) continue;
    const m = vals.reduce((a, b) => a + b, 0) / vals.length;
    const v = vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length;
    mean[j] = m; std[j] = Math.sqrt(v) || 1;
  }
  const X = samples.map((s) => s.x.map((v, j) => (v === undefined ? 0 : (v - mean[j]!) / std[j]!)));
  const w = new Array<number>(d).fill(0);
  const wsum = samples.reduce((a, s) => a + s.w, 0) || 1;
  const base = samples.reduce((a, s) => a + s.y * s.w, 0) / wsum;
  let b = Math.log(Math.max(1e-3, base) / Math.max(1e-3, 1 - base));
  for (let it = 0; it < iters; it++) {
    const g = new Array<number>(d).fill(0);
    let gb = 0;
    for (let i = 0; i < X.length; i++) {
      const xi = X[i]!;
      let z = b;
      for (let j = 0; j < d; j++) z += w[j]! * xi[j]!;
      const err = (sigmoid(z) - samples[i]!.y) * samples[i]!.w;
      gb += err;
      for (let j = 0; j < d; j++) g[j]! += err * xi[j]!;
    }
    for (let j = 0; j < d; j++) w[j]! -= lr * (g[j]! / wsum + l2 * w[j]!);
    b -= lr * (gb / wsum);
  }
  const predict = (x: (number | undefined)[]) => {
    let z = b;
    for (let j = 0; j < d; j++) z += w[j]! * (x[j] === undefined ? 0 : (x[j]! - mean[j]!) / std[j]!);
    return sigmoid(z);
  };
  return { mean, std, weights: w, bias: b, predict };
}

export class AdaptiveStrategy implements Strategy {
  readonly name = 'adaptive-v1';
  private fallback = new MomentumStrategy();
  private kv: KeyValue;
  private model?: AdaptiveModel;
  private lastTrainAttempt = 0;
  private lastCount = -1;
  /** Told when the model becomes ready to decide, or stops being ready (app notification). */
  onReadyChange?: (ready: boolean, status: AdaptiveStatus) => void;

  constructor(private sql: Sql, private o: AdaptiveOpts) {
    this.kv = new KeyValue(sql);
    const saved = this.kv.get<AdaptiveModel>(MODEL_KEY);
    // A model saved before the feature list changed has the wrong shape: ignore it, the next run retrains.
    this.model = saved && saved.weights?.length === FEATURES.length && saved.mean?.length === FEATURES.length ? saved : undefined;
  }

  private loadSamples(): Sample[] {
    const rows = this.sql.all<{ features: string; score: number; verdict: string; max_mult: number; min_mult: number; p60: number | null; rugged: number; path: string | null }>(
      `SELECT s.features, s.score, o.verdict, o.max_mult, o.min_mult, o.p60, o.rugged, o.path
       FROM outcomes o JOIN screenings s ON s.mint = o.mint AND s.at = o.first_at
       WHERE o.done = 1 ORDER BY o.first_at DESC LIMIT ?`, MAX_SAMPLES);
    const exits = this.o.exits?.();
    const label = (r: (typeof rows)[number], f: Raw) => {
      const path = exits ? parsePath(r.path) : undefined;
      if (exits && usablePath(path)) {
        // Same costs as the Strategy lab: half the token's measured round-trip loss on each side.
        const rt = num(f.rtLoss);
        const extra = rt === undefined ? 0 : Math.max(0, Math.min(20, rt)) / 2;
        return simulate(path, exits.params, { ...exits.cost, slippagePct: exits.cost.slippagePct + extra }).ret > 0;
      }
      return isWin(r);
    };
    return rows.reverse().map((r) => {
      let f: Raw = {};
      try { f = JSON.parse(r.features) as Raw; } catch { /* keep empty */ }
      const pass = r.verdict === 'pass';
      // Tokens that passed every filter are what the strategy will actually judge: weight them up.
      return { x: FEATURES.map((ft) => ft.get(f, r.score)), y: label(r, f) ? 1 : 0, w: pass ? 3 : 1, pass };
    });
  }

  /** Retrains if enough time has passed and there are new outcomes. Cheap to call often. */
  maybeTrain(now = Date.now(), force = false): AdaptiveModel | undefined {
    const every = this.o.retrainEveryMs ?? 30 * 60_000;
    if (!force && now - this.lastTrainAttempt < every) return this.model;
    this.lastTrainAttempt = now;
    const count = this.sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM outcomes WHERE done = 1')?.n ?? 0;
    if (!force && count === this.lastCount) return this.model;
    this.lastCount = count;
    if (count < Math.min(20, this.o.minSamples)) return this.model;
    try {
      const samples = this.loadSamples();
      const wasReady = this.status().ready;
      this.model = this.train(samples, now);
      this.kv.set(MODEL_KEY, this.model, now);
      const st = this.status();
      if (st.ready !== wasReady) { try { this.onReadyChange?.(st.ready, st); } catch { /* never break training */ } }
      log.info('adaptive model trained', { samples: this.model.samples, positives: this.model.positives, auc: this.model.auc, threshold: +this.model.threshold.toFixed(3) });
    } catch (err) {
      log.warn('adaptive model training failed', { err: String(err) });
    }
    return this.model;
  }

  train(samples: Sample[], now = Date.now()): AdaptiveModel {
    // Honest accuracy: train on the older 75%, score the newest 25% (the market drifts, so time order matters).
    const cut = Math.floor(samples.length * 0.75);
    const holdout = samples.slice(cut);
    let heldAuc: number | null = null;
    if (cut >= 20 && holdout.length >= 10) {
      const m = fit(samples.slice(0, cut));
      heldAuc = auc(holdout.map((s) => m.predict(s.x)), holdout.map((s) => s.y));
    }
    const m = fit(samples);
    const passes = samples.filter((s) => s.pass);
    const ref = (passes.length >= 10 ? passes : samples).map((s) => m.predict(s.x)).sort((a, b) => a - b);
    const q75 = ref[Math.floor(ref.length * 0.75)] ?? 0.5;
    const positives = samples.filter((s) => s.y === 1).length;
    const baseRate = samples.length ? positives / samples.length : 0;
    return {
      version: 1, trainedAt: now, samples: samples.length, passSamples: passes.length, positives, baseRate,
      auc: heldAuc === null ? null : +heldAuc.toFixed(3), mean: m.mean, std: m.std, weights: m.weights, bias: m.bias,
      threshold: Math.max(q75, baseRate),
    };
  }

  status(): AdaptiveStatus {
    const m = this.model;
    const needed = this.o.minSamples;
    const samples = m?.samples ?? Math.max(0, this.lastCount);
    const drivers = m
      ? FEATURES.map((f, j) => ({ feature: f.id, label: f.label, weight: +m.weights[j]!.toFixed(3) }))
        .filter((x) => Math.abs(x.weight) >= 0.05).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)).slice(0, 6)
      : [];
    let why = '';
    if (!m || m.samples < needed) why = `Learning: ${samples} of ${needed} finished outcomes so far`;
    else if (m.positives < MIN_POSITIVES) why = `Learning: only ${m.positives} winners among ${m.samples} outcomes so far`;
    else if (m.auc === null) why = 'Learning: not enough recent winners yet to check its accuracy';
    else if (m.auc < MIN_AUC) why = `Not yet better than chance on recent tokens (score ${m.auc.toFixed(2)}, needs ${MIN_AUC})`;
    return {
      ready: why === '', why, samples, needed, positives: m?.positives ?? 0, baseRate: m ? +m.baseRate.toFixed(3) : null,
      auc: m?.auc ?? null, trainedAt: m?.trainedAt ?? null, drivers,
    };
  }

  private predict(m: AdaptiveModel, c: ScreenResult) {
    const f = featuresOf(c.snapshot) as Raw;
    const x = FEATURES.map((ft) => ft.get(f, c.verdict.score));
    let z = m.bias;
    const contrib: { label: string; v: number }[] = [];
    for (let j = 0; j < FEATURES.length; j++) {
      const zx = x[j] === undefined ? 0 : (x[j]! - m.mean[j]!) / m.std[j]!;
      z += m.weights[j]! * zx;
      contrib.push({ label: FEATURES[j]!.label, v: m.weights[j]! * zx });
    }
    contrib.sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
    return { p: sigmoid(z), top: contrib.slice(0, 3).filter((t) => Math.abs(t.v) > 0.05) };
  }

  async decide(candidates: ScreenResult[], ctx: StrategyContext): Promise<Decision[]> {
    this.maybeTrain(ctx.now);
    const st = this.status();
    if (!st.ready || !this.model) {
      const ds = await this.fallback.decide(candidates, ctx);
      return ds.map((d) => ({ ...d, rationale: `rules (${st.why.toLowerCase()}): ${d.rationale}`, data: { ...d.data, fallback: 'momentum', reason: st.why } }));
    }
    const m = this.model;
    return candidates.filter((c) => c.verdict.safe && c.snapshot.market).map((c) => {
      const { p, top } = this.predict(m, c);
      const buy = p >= m.threshold;
      const conviction = buy ? 0.5 + 0.5 * Math.min(1, (p - m.threshold) / Math.max(0.05, 1 - m.threshold)) : p;
      const why = top.map((t) => `${t.v > 0 ? '+' : '-'} ${t.label.toLowerCase()}`).join(', ');
      return {
        mint: c.snapshot.mint, symbol: c.snapshot.symbol,
        action: buy ? 'buy' as const : 'skip' as const,
        conviction: +conviction.toFixed(3),
        rationale: `${Math.round(p * 100)}% win chance vs ${Math.round(m.baseRate * 100)}% typical (buys from ${Math.round(m.threshold * 100)}%)${why ? `: ${why}` : ''}`,
        data: { pWin: +p.toFixed(3), threshold: +m.threshold.toFixed(3), auc: m.auc, samples: m.samples },
      };
    });
  }
}
