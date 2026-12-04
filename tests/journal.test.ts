import { describe, expect, it } from 'vitest';
import type { DsPair } from '../src/data/dexscreener.js';
import { Journal, OutcomeTracker } from '../src/journal/journal.js';
import { buildReport, formatReport } from '../src/journal/report.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import type { ScreenResult } from '../src/safety/screener.js';
import { openDb } from '../src/store/db.js';
import { goodToken } from './fixtures.js';

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function screened(mint: string, safe: boolean, hardFail?: string, price = 1): ScreenResult {
  const s = { ...goodToken(), mint, symbol: mint, fetchedAt: NOW };
  s.market = { ...s.market!, priceUsd: price, liquidityUsd: 50_000 };
  return {
    snapshot: s,
    stoppedAt: safe ? undefined : 'risk',
    verdict: {
      mint, safe, score: safe ? 85 : 0,
      results: [
        { id: hardFail ?? 'min_holders', pass: safe || !hardFail, severity: 'hard', reason: '' },
        { id: 'socials', pass: false, severity: 'soft', reason: '' },
      ],
    },
  };
}

const pair = (mint: string, priceUsd: number, liq = 50_000) =>
  ({ chainId: 'solana', dexId: 'pumpswap', pairAddress: `P${mint}`, baseToken: { address: mint, symbol: mint, name: mint },
    quoteToken: { symbol: 'SOL' }, priceUsd: String(priceUsd), liquidity: { usd: liq } }) as unknown as DsPair;

describe('Journal + shadow outcomes', () => {
  it('records screenings, tracks outcomes through checkpoints, and labels rugs', async () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    j.recordScreening(screened('WIN', true), 'graduation', NOW);
    j.recordScreening(screened('RUG', false, 'single_holder'), 'graduation', NOW);
    j.recordScreening(screened('FLAT', false, 'top10_holders'), 'listing', NOW);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM screenings')!.n).toBe(3);
    expect(db.get<{ features: string }>("SELECT features FROM screenings WHERE mint = 'WIN'")!.features).toContain('"liq":50000');

    const prices: Record<string, number[]> = { WIN: [1.4, 2.5, 1.8, 2.2], RUG: [0.5, 0.05], FLAT: [1, 1, 1, 1] };
    let step = 0;
    const tracker = new OutcomeTracker(j, async (mints) => {
      const m = new Map<string, DsPair[]>();
      for (const x of mints) {
        const p = prices[x]![Math.min(step, prices[x]!.length - 1)]!;
        m.set(x, [pair(x, p, x === 'RUG' && step >= 1 ? 100 : 50_000)]);
      }
      return m;
    });
    for (const t of [15, 60, 120, 241]) { await tracker.run(NOW + t * MIN + 31_000); step++; }

    const o = (m: string) => db.get<{ p15: number; p60: number; p240: number; max_mult: number; rugged: number; done: number }>('SELECT * FROM outcomes WHERE mint = ?', m)!;
    expect(o('WIN')).toMatchObject({ p15: 1.4, p60: 2.5, rugged: 0, done: 1 });
    expect(o('WIN').max_mult).toBeCloseTo(2.5);
    expect(o('RUG')).toMatchObject({ rugged: 1, done: 1 });
    expect(o('FLAT')).toMatchObject({ p240: 1, rugged: 0, done: 1 });

    const r = buildReport(db, 'paper', NOW + 300 * MIN);
    expect(r.shadow.passed).toMatchObject({ n: 1, hit100Pct: 100, rugRatePct: 0 });
    expect(r.shadow.rejected).toMatchObject({ n: 2, rugRatePct: 50 });
    expect(r.filters.find((f) => f.id === 'single_holder')).toMatchObject({ rejected: 1, rugRatePct: 100 });
    expect(formatReport(r)).toContain('single_holder');
  });

  it('a later PASS restarts tracking from the price we could actually buy at', () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    j.recordScreening(screened('T', false, 'min_holders', 1), 'graduation', NOW);
    j.recordScreening(screened('T', false, 'min_holders', 2), 'graduation', NOW + MIN); // still reject: no reset
    expect(db.get<{ price0: number }>("SELECT price0 FROM outcomes WHERE mint = 'T'")!.price0).toBe(1);
    j.recordScreening(screened('T', true, undefined, 3), 'graduation', NOW + 2 * MIN);
    expect(db.get<{ price0: number; verdict: string }>("SELECT price0, verdict FROM outcomes WHERE mint = 'T'")).toEqual({ price0: 3, verdict: 'pass' });
  });

  it('a rug-feed alert settles the outcome', () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    j.recordScreening(screened('X', true), 'graduation', NOW);
    j.markRugged('X');
    expect(db.get<{ rugged: number }>("SELECT rugged FROM outcomes WHERE mint = 'X'")!.rugged).toBe(1);
  });

  it('report summarises closed trades by exit reason', () => {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const trade = (m: string, out: number, why: string) => { pf.open({ mint: m, symbol: m, tokensRaw: 100n, costSol: 0.1, openedAt: NOW }); pf.close(m, out, why, { at: NOW + 30 * MIN }); };
    trade('A', 0.2, 'take profit 1 (+100%)');
    trade('B', 0.07, 'stop loss (-30%)');
    trade('C', 0.075, 'stop loss (-25%)');
    const r = buildReport(db, 'paper', NOW + 60 * MIN);
    expect(r.trades).toMatchObject({ closed: 3, wins: 1, avgHoldMinutes: 30 });
    expect(r.trades.pnlSol).toBeCloseTo(0.045);
    expect(r.trades.profitFactor).toBeCloseTo(0.1 / 0.055, 1);
    expect(r.trades.byExitReason[0]).toMatchObject({ reason: 'stop loss', n: 2 });
  });
});
