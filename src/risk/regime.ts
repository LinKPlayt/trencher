import type { SolPrice } from '../data/solPrice.js';
import type { Sql } from '../store/sql.js';

export type RegimeState = 'normal' | 'caution' | 'risk-off';

export interface Regime {
  state: RegimeState;
  /** Position-size multiplier: 1 normal, 0.5 caution, 0 risk-off. */
  sizeMult: number;
  reasons: string[];
  solUsd: number | null;
  sol1hPct: number | null;
  /** Median 1h price multiple of tokens screened in the last few hours (the meme market's "temperature"). */
  memeMedianX60: number | null;
  memeSamples: number;
  rugRatePct: number | null;
  at: number;
}

export interface RegimeConfig {
  enabled: boolean;
  /** SOL 1h drop (%) that halves size / stops entries. */
  solCautionPct: number;
  solRiskOffPct: number;
  /** Median 1h multiple of recently screened tokens below which size is halved. */
  coldMedianX60: number;
}

const WINDOW_MS = 6 * 3_600_000;
const MIN_SAMPLES = 10;
const RECOMPUTE_MS = 60_000;

/**
 * Market-regime gate. Meme coins fall together when SOL dumps or when the whole launch market goes cold,
 * and no per-token filter sees that. Uses only our own data: the SOL price and the journal's shadow outcomes.
 */
export class MarketRegime {
  private cached?: Regime;

  constructor(private sql: Sql, private sol: SolPrice, private cfg: RegimeConfig) {}

  current(now = Date.now()): Regime {
    if (this.cached && now - this.cached.at < RECOMPUTE_MS) return this.cached;
    return (this.cached = this.compute(now));
  }

  compute(now = Date.now()): Regime {
    const solUsd = this.sol.usd;
    const sol1hPct = this.sol.changePct(60, now);
    const rows = this.sql.all<{ p60: number | null; rugged: number; done: number }>(
      'SELECT p60, rugged, done FROM outcomes WHERE first_at >= ?', now - WINDOW_MS);
    const x60 = rows.filter((r) => r.p60 !== null).map((r) => r.p60!).sort((a, b) => a - b);
    const memeMedianX60 = x60.length >= MIN_SAMPLES ? x60[Math.floor(x60.length / 2)]! : null;
    const settled = rows.filter((r) => r.done === 1 || r.rugged === 1);
    const rugRatePct = settled.length >= MIN_SAMPLES ? (settled.filter((r) => r.rugged === 1).length / settled.length) * 100 : null;

    const reasons: string[] = [];
    let state: RegimeState = 'normal';
    const worsen = (s: RegimeState) => { if (s === 'risk-off' || state === 'normal') state = s; };
    if (this.cfg.enabled) {
      if (sol1hPct !== null && sol1hPct <= -this.cfg.solRiskOffPct) { worsen('risk-off'); reasons.push(`SOL ${sol1hPct.toFixed(1)}% in 1h`); }
      else if (sol1hPct !== null && sol1hPct <= -this.cfg.solCautionPct) { worsen('caution'); reasons.push(`SOL ${sol1hPct.toFixed(1)}% in 1h`); }
      if (memeMedianX60 !== null && memeMedianX60 < this.cfg.coldMedianX60) {
        worsen('caution');
        reasons.push(`cold market: screened tokens median ${((memeMedianX60 - 1) * 100).toFixed(0)}% after 1h`);
      }
      if (rugRatePct !== null && rugRatePct >= 60) { worsen('caution'); reasons.push(`${rugRatePct.toFixed(0)}% of recent launches rugged`); }
    }
    return {
      state, sizeMult: state === 'normal' ? 1 : state === 'caution' ? 0.5 : 0, reasons,
      solUsd, sol1hPct, memeMedianX60, memeSamples: x60.length, rugRatePct, at: now,
    };
  }
}
