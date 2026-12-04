import { describe, expect, it } from 'vitest';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';

const cfg = { positionSizeSol: 0.1, maxOpenPositions: 2, maxDailyLossSol: 0.15, takeProfitPct: 50, stopLossPct: 25, maxHoldMinutes: 60, slippageBps: 300 };
const rm = () => new RiskManager(cfg, '/nonexistent/KILL');
const pos = (mint: string, openedAt = Date.now()) => ({ mint, symbol: mint, tokenAmountRaw: '1000', entrySol: 0.1, openedAt });

describe('RiskManager', () => {
  it('caps open positions', () => {
    const pf = new Portfolio(null, 1);
    pf.open(pos('A')); pf.open(pos('B'));
    expect(rm().canOpen(pf).ok).toBe(false);
  });

  it('halts after the daily loss limit', () => {
    const pf = new Portfolio(null, 1);
    pf.open(pos('A')); pf.close('A', 0.02, 'sl');
    pf.open(pos('B')); pf.close('B', 0.02, 'sl');
    expect(pf.realisedPnlToday()).toBeCloseTo(-0.16);
    expect(rm().canOpen(pf).reason).toMatch(/daily loss/);
  });

  it('refuses when cash is short', () => {
    expect(rm().canOpen(new Portfolio(null, 0.05)).ok).toBe(false);
  });

  it('exit rules: TP, SL, time', () => {
    const p = { ...pos('A'), peakSol: 0.1, lastValueSol: 0.1 };
    expect(rm().exitReason(p, 0.16)).toMatch(/take profit/);
    expect(rm().exitReason(p, 0.07)).toMatch(/stop loss/);
    expect(rm().exitReason(p, 0.11)).toBeNull();
    expect(rm().exitReason({ ...p, openedAt: Date.now() - 61 * 60_000 }, 0.11)).toMatch(/max hold/);
  });
});

describe('Portfolio', () => {
  it('tracks cash and equity through a round trip', () => {
    const pf = new Portfolio(null, 1);
    pf.open(pos('A'));
    expect(pf.cashSol).toBeCloseTo(0.9);
    pf.mark('A', 0.2);
    expect(pf.equitySol()).toBeCloseTo(1.1);
    const t = pf.close('A', 0.2, 'tp');
    expect(t.pnlPct).toBeCloseTo(100);
    expect(pf.cashSol).toBeCloseTo(1.1);
  });
});
