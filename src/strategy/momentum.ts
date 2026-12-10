import type { ScreenResult } from '../safety/screener.js';
import type { Decision, Strategy, StrategyContext } from './strategy.js';

/**
 * Rule-based momentum strategy (v2).
 * Prefers safe tokens with healthy, non-parabolic momentum and real two-sided flow. v2 adds what the research
 * and this bot's own journal agree on (docs/STRATEGY.md, "Why these rules"): most memecoin rugs happen in the first
 * one to two hours, so age is rewarded (the hard age gate is MIN_TOKEN_AGE_MINUTES); buying a dip inside an uptrend
 * beats chasing a 5-minute spike; and pools with almost no trading go nowhere.
 */
export class MomentumStrategy implements Strategy {
  readonly name = 'momentum-v2';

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
    const h1 = m.priceChangeH1Pct;
    const uptrend = h1 > 5 && h1 < 150 && buyShare >= 0.45;
    if (uptrend) { s += 0.2; why.push(`h1 +${h1}%`); }
    if (h1 >= 300) { s -= 0.3; why.push('parabolic h1'); }
    // A falling knife: dip buyers can outnumber sellers while the price halves (a token down 52% in an hour once
    // scored 0.8 on "buy pressure" alone).
    if (h1 < -10) { s -= h1 < -30 ? 0.35 : 0.2; why.push(`falling (h1 ${h1}%)`); }
    if (m.priceChangeM5Pct < -15) { s -= 0.2; why.push(`m5 dumping ${m.priceChangeM5Pct}%`); }

    // Flow: buyers outnumber sellers, with real volume vs liquidity.
    if (buyShare > 0.55) { s += 0.15; why.push('buy pressure'); }
    if (tx > 0 && buyShare < 0.4) { s -= 0.25; why.push(`sellers dominate (${Math.round(buyShare * 100)}% buys)`); }
    if (volLiq > 0.5 && volLiq <= 8) { s += 0.15; why.push('vol/liq high'); }
    if (volLiq > 8) { s -= 0.15; why.push(`churned volume (${volLiq.toFixed(0)}x liquidity)`); }

    // A pool minutes old that already ran hard is the classic post-graduation pump-and-dump.
    if (ageMin < 30 && m.priceChangeH1Pct > 60) { s -= 0.35; why.push(`fresh pump (${Math.round(ageMin)} min old, +${Math.round(m.priceChangeH1Pct)}%)`); }

    // Entry timing: a pullback inside an uptrend is a better price than the top of a 5-minute candle.
    if (m.priceChangeH1Pct > 10 && m.priceChangeM5Pct <= 0 && m.priceChangeM5Pct >= -12 && buyShare >= 0.45) { s += 0.05; why.push(`pullback in uptrend (m5 ${m.priceChangeM5Pct}%)`); }
    if (m.priceChangeM5Pct > 30) { s -= 0.15; why.push(`chasing a 5-min spike (+${m.priceChangeM5Pct}%)`); }
    // Survival: every hour a pool lives without a rug makes the next one safer. Only a tiebreaker for a token that
    // is also trending up: on its own, an old flat token is not a trade (it goes nowhere and costs fees).
    if (Number.isFinite(ageMin) && ageMin >= 120 && m.priceChangeH1Pct > 5 && buyShare >= 0.45) { s += 0.05; why.push(`survived ${ageMin >= 1440 ? `${Math.round(ageMin / 1440)}d` : `${Math.round(ageMin / 60)}h`}`); }
    // Thin trading: too few trades for the price to mean anything, and nobody to sell to.
    if (tx < 30) { s -= 0.15; why.push(`thin trading (${tx} trades in 1h)`); }

    // A momentum strategy needs momentum: without a healthy 1-hour uptrend, flow alone is not a buy. Flat tokens go
    // nowhere and a round trip costs several percent, so they lose money even when nothing goes wrong.
    if (!uptrend && s > this.minConviction) { s = this.minConviction; why.push('no 1h uptrend'); }

    return { conviction: Math.max(0, Math.min(1, s)), why: why.join(', ') || 'safety only' };
  }
}
