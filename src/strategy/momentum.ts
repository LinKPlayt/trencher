import type { ScreenResult } from '../safety/screener.js';
import type { Decision, Strategy, StrategyContext } from './strategy.js';

/**
 * Baseline rule-based momentum strategy.
 * Prefers safe tokens with healthy, non-parabolic momentum and real two-sided flow.
 */
export class MomentumStrategy implements Strategy {
  readonly name = 'momentum-v0';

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

    // Momentum: positive 1h trend, but avoid chasing vertical candles.
    if (m.priceChangeH1Pct > 5 && m.priceChangeH1Pct < 150) { s += 0.2; why.push(`h1 +${m.priceChangeH1Pct}%`); }
    if (m.priceChangeH1Pct >= 300) { s -= 0.3; why.push('parabolic h1'); }
    if (m.priceChangeM5Pct < -15) { s -= 0.2; why.push(`m5 dumping ${m.priceChangeM5Pct}%`); }

    // Flow: buyers outnumber sellers, with real volume vs liquidity.
    const tx = m.buysH1 + m.sellsH1;
    if (tx > 0 && m.buysH1 / tx > 0.55) { s += 0.15; why.push('buy pressure'); }
    if (m.liquidityUsd > 0 && m.volumeH1Usd / m.liquidityUsd > 0.5) { s += 0.15; why.push('vol/liq high'); }

    return { conviction: Math.max(0, Math.min(1, s)), why: why.join(', ') || 'safety only' };
  }
}
