import type { ScreenResult } from '../safety/screener.js';
import type { Decision, Strategy, StrategyContext } from './strategy.js';

/**
 * Baseline rule-based momentum strategy.
 * Prefers safe tokens with healthy, non-parabolic momentum and real two-sided flow.
 */
export class MomentumStrategy implements Strategy {
  readonly name = 'momentum-v1';

  constructor(private minConviction = 0.5) {}

  async decide(candidates: ScreenResult[], _ctx: StrategyContext): Promise<Decision[]> {
    return candidates
      .filter((c) => c.verdict.safe && c.snapshot.market)
      .map((c) => {
        const s = this.score(c);
        return {
          mint: c.snapshot.mint,
          symbol: c.snapshot.symbol,
          action: s.conviction > this.minConviction ? 'buy' as const : 'skip' as const,
          conviction: s.conviction,
          rationale: s.why,
        };
      });
  }

  score(c: ScreenResult): { conviction: number; why: string } {
    const m = c.snapshot.market!;
    const why: string[] = [];
    let s = c.verdict.score / 100; // safety 0..1, weighted 50%
    s *= 0.5;

    const tx = m.buysH1 + m.sellsH1;
    const buyShare = tx > 0 ? m.buysH1 / tx : 0.5;
    const volLiq = m.liquidityUsd > 0 ? m.volumeH1Usd / m.liquidityUsd : 0;
    const ageMin = m.pairCreatedAt ? (c.snapshot.fetchedAt - m.pairCreatedAt) / 60_000 : Infinity;

    // Momentum: positive 1h trend, but avoid chasing vertical candles, and only if buyers are still in.
    if (m.priceChangeH1Pct > 5 && m.priceChangeH1Pct < 150 && buyShare >= 0.45) { s += 0.2; why.push(`h1 +${m.priceChangeH1Pct}%`); }
    if (m.priceChangeH1Pct >= 300) { s -= 0.3; why.push('parabolic h1'); }
    if (m.priceChangeM5Pct < -15) { s -= 0.2; why.push(`m5 dumping ${m.priceChangeM5Pct}%`); }

    // Flow: buyers outnumber sellers, with real volume vs liquidity.
    if (buyShare > 0.55) { s += 0.15; why.push('buy pressure'); }
    if (tx > 0 && buyShare < 0.4) { s -= 0.25; why.push(`sellers dominate (${Math.round(buyShare * 100)}% buys)`); }
    if (volLiq > 0.5 && volLiq <= 8) { s += 0.15; why.push('vol/liq high'); }
    if (volLiq > 8) { s -= 0.15; why.push(`churned volume (${volLiq.toFixed(0)}x liquidity)`); }

    // A pool minutes old that already ran hard is the classic post-graduation pump-and-dump.
    if (ageMin < 30 && m.priceChangeH1Pct > 60) { s -= 0.35; why.push(`fresh pump (${Math.round(ageMin)} min old, +${Math.round(m.priceChangeH1Pct)}%)`); }

    return { conviction: Math.max(0, Math.min(1, s)), why: why.join(', ') || 'safety only' };
  }
}
