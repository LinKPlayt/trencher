import { describe, expect, it } from 'vitest';
import { parseTakeProfitLevels, type RiskConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import { Portfolio, remainingCost } from '../src/portfolio/portfolio.js';
import { fractionOf, RiskManager } from '../src/risk/riskManager.js';
import { openDb } from '../src/store/db.js';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 4, 12);

const cfg: RiskConfig = {
  positionSizeSol: 0.1, sizeByConviction: true, maxOpenPositions: 2, maxExposureSol: 0.3, maxDailyLossSol: 0.15,
  maxEntriesPerDay: 5, lossStreakLimit: 3, lossStreakCooldownMinutes: 60, slippageBps: 300,
  stopLossPct: 25, takeProfitLevels: parseTakeProfitLevels('50:0.5,150:0.5', 50), breakevenAfterTp: true,
  trailingActivatePct: 40, trailingStopPct: 25, maxHoldMinutes: 120, staleAfterMinutes: 45, staleMaxMovePct: 10,
  liquidityDropExitPct: 35,
};
const setup = (cash = 1, c: Partial<RiskConfig> = {}) => {
  const db = openDb(':memory:');
  const controls = new Controls(db);
  return { db, pf: new Portfolio(db, 'paper', cash), controls, rm: new RiskManager({ ...cfg, ...c }, controls) };
};
const buy = (pf: Portfolio, mint: string, at = NOW, cost = 0.1, extra = {}) =>
  pf.open({ mint, symbol: mint, tokensRaw: 1_000_000n, costSol: cost, openedAt: at, ...extra });

describe('Portfolio (SQL)', () => {
  it('tracks cash, equity and PnL through a round trip, and survives a reload', () => {
    const { db, pf } = setup();
    buy(pf, 'A');
    expect(pf.cashSol).toBeCloseTo(0.9);
    pf.mark('A', 0.2);
    expect(pf.equitySol()).toBeCloseTo(1.1);
    expect(pf.get('A')!.lastMultiple).toBeCloseTo(2);

    const reloaded = new Portfolio(db, 'paper', 99);
    expect(reloaded.cashSol).toBeCloseTo(0.9); // starting balance only applies to a fresh book
    expect(reloaded.positions.map((p) => p.mint)).toEqual(['A']);

    const t = pf.close('A', 0.2, 'tp', { at: NOW });
    expect(t.pnlPct).toBeCloseTo(100);
    expect(pf.cashSol).toBeCloseTo(1.1);
    expect(pf.closedTrades()).toHaveLength(1);
    expect(db.all('SELECT side FROM fills ORDER BY id')).toEqual([{ side: 'buy' }, { side: 'sell' }]);
  });

  it('keeps paper and live books separate', () => {
    const { db, pf } = setup();
    buy(pf, 'A');
    const live = new Portfolio(db, 'live', 0);
    expect(live.positions).toHaveLength(0);
    expect(live.cashSol).toBe(0);
  });

  it('partial sells realise proceeds and scale the remaining cost basis', () => {
    const { pf } = setup();
    buy(pf, 'A');
    pf.mark('A', 0.16);
    expect(pf.sell('A', fractionOf(1_000_000n, 0.5), 0.08, 'tp1')).toBeNull();
    const p = pf.get('A')!;
    expect(p.tokensHeld).toBe('500000');
    expect(remainingCost(p)).toBeCloseTo(0.05);
    expect(p.lastValueSol).toBeCloseTo(0.08);
    expect(pf.exposureSol()).toBeCloseTo(0.05);
    pf.mark('A', 0.08); // same price per token -> multiple stays 1.6
    expect(pf.get('A')!.lastMultiple).toBeCloseTo(1.6);
    const t = pf.close('A', 0.04, 'stop');
    expect(t.proceedsSol).toBeCloseTo(0.12);
    expect(t.pnlSol).toBeCloseTo(0.02);
  });
});

describe('RiskManager: entry gate and sizing', () => {
  it('caps open positions', () => {
    const { pf, rm } = setup();
    buy(pf, 'A'); buy(pf, 'B');
    expect(rm.canOpen(pf, NOW).reason).toMatch(/max open positions/);
  });

  it('halts after the daily loss limit', () => {
    const { pf, rm } = setup(1, { lossStreakLimit: 0 });
    buy(pf, 'A'); pf.close('A', 0.02, 'sl', { at: NOW });
    buy(pf, 'B'); pf.close('B', 0.02, 'sl', { at: NOW });
    expect(pf.realisedPnlToday(NOW)).toBeCloseTo(-0.16);
    expect(rm.canOpen(pf, NOW).reason).toMatch(/daily loss/);
  });

  it('counts losses still sitting in open positions toward the daily limit', () => {
    const { pf, rm } = setup(1, { lossStreakLimit: 0, maxOpenPositions: 5, maxExposureSol: 1 });
    buy(pf, 'A'); pf.close('A', 0.05, 'sl', { at: NOW }); // -0.05 realised
    buy(pf, 'B'); pf.mark('B', 0.02, NOW);                // -0.08 open
    expect(rm.canOpen(pf, NOW).ok).toBe(true);           // -0.13 > -0.15
    buy(pf, 'C'); pf.mark('C', 0.07, NOW);                // -0.03 more open: -0.16
    const g = rm.canOpen(pf, NOW);
    expect(g.ok).toBe(false);
    expect(g.reason).toMatch(/daily loss limit.*in open positions/);
    pf.mark('C', 0.3, NOW);                               // open gains never offset losses
    expect(pf.openLossSol()).toBeCloseTo(-0.08);
  });

  it('cools down after a losing streak, then resumes', () => {
    const { pf, rm } = setup(5, { maxDailyLossSol: 10 });
    for (const m of ['A', 'B', 'C']) { buy(pf, m, NOW - 10 * MIN); pf.close(m, 0.09, 'sl', { at: NOW - 5 * MIN }); }
    expect(rm.canOpen(pf, NOW).reason).toMatch(/3 losses in a row/);
    expect(rm.canOpen(pf, NOW + 60 * MIN).ok).toBe(true);
  });

  it('caps entries per day', () => {
    const { pf, rm } = setup(5, { maxEntriesPerDay: 2, maxOpenPositions: 10 });
    buy(pf, 'A'); pf.close('A', 0.1, 'x', { at: NOW });
    buy(pf, 'B'); pf.close('B', 0.1, 'x', { at: NOW });
    expect(rm.canOpen(pf, NOW).reason).toMatch(/max entries per day/);
  });

  it('pause and kill switch block entries', () => {
    const { pf, rm, controls } = setup();
    controls.pause('testing');
    expect(rm.canOpen(pf, NOW).reason).toMatch(/paused \(testing\)/);
    controls.resume();
    expect(rm.canOpen(pf, NOW).ok).toBe(true);
    controls.kill();
    expect(rm.canOpen(pf, NOW).reason).toMatch(/kill switch/);
    controls.resume();
    expect(controls.state().killed).toBe(true); // resume does not clear a kill
    controls.reset();
    expect(rm.canOpen(pf, NOW).ok).toBe(true);
  });

  it('sizes by conviction within exposure and cash', () => {
    const { pf, rm } = setup(1);
    expect(rm.positionSize(pf, 0)).toBeCloseTo(0.05);
    expect(rm.positionSize(pf, 1)).toBeCloseTo(0.15);
    buy(pf, 'A', NOW, 0.2);
    expect(rm.positionSize(pf, 1)).toBeCloseTo(0.1); // 0.3 exposure cap - 0.2 open
    buy(pf, 'B', NOW, 0.06);
    expect(rm.positionSize(pf, 1)).toBe(0); // 0.04 left < minimum 0.05
    expect(rm.canOpen(pf, NOW).ok).toBe(false);
  });

  it('refuses when cash is short', () => {
    const { pf, rm } = setup(0.04);
    expect(rm.canOpen(pf, NOW).ok).toBe(false);
  });

  it('live: sizes to the per-trade cap and the wallet reserve, and closes entries at the daily spend cap', () => {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'live', 0.075);
    const live = (c: Partial<RiskConfig> = {}) => new RiskManager({ ...cfg, ...c }, new Controls(db), undefined,
      { cashReserveSol: 0.03, maxTradeSol: 0.05, maxDailySpendSol: 0.12 });
    // 0.075 SOL: after the 0.03 reserve, less than one 0.05 trade fits. Said up front, not refused by the executor later.
    expect(live().canOpen(pf, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/not enough cash/) });
    pf.setCash(0.08);
    expect(live().positionSize(pf, 1)).toBeCloseTo(0.05);
    // A bigger base size doesn't raise the cash needed: the trade is cut to the cap anyway.
    expect(live({ positionSizeSol: 0.3 }).positionSize(pf, 0)).toBeCloseTo(0.05);
    // A buy is always booked, even if the book's cash is behind the chain (the executor checked the real balance).
    pf.setCash(1);
    pf.open({ mint: 'A', symbol: 'A', tokensRaw: 1n, costSol: 0.05, openedAt: NOW });
    pf.open({ mint: 'B', symbol: 'B', tokensRaw: 1n, costSol: 0.05, openedAt: NOW });
    expect(live({ maxOpenPositions: 5 }).canOpen(pf, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/daily spend cap reached \(0\.100 of 0\.12/) });
    expect(live({ maxOpenPositions: 5 }).canOpen(pf, NOW + 86_400_000).ok).toBe(true);
    pf.setCash(0.001);
    expect(() => pf.open({ mint: 'C', symbol: 'C', tokensRaw: 1n, costSol: 0.05, openedAt: NOW })).not.toThrow();
  });
});

describe('RiskManager: exits', () => {
  const position = (state = {}, peak = 1, openedAt = NOW) => {
    const { pf, rm, controls } = setup();
    const p = buy(pf, 'A', openedAt, 0.1, { state });
    p.peakMultiple = peak;
    return { p, rm, controls };
  };

  it('stop loss, then break-even stop after a take-profit', () => {
    const { p, rm } = position();
    expect(rm.exitAction(p, 0.07, {}, NOW)).toMatchObject({ fraction: 1, reason: expect.stringMatching(/^stop loss/) });
    expect(rm.exitAction(p, 0.09, {}, NOW)).toBeNull();
    p.state.breakeven = true;
    expect(rm.exitAction(p, 0.099, {}, NOW)?.reason).toMatch(/break-even stop/);
  });

  it('take-profit ladder sells fractions level by level', () => {
    const { p, rm } = position();
    expect(rm.exitAction(p, 0.155, {}, NOW)).toMatchObject({ fraction: 0.5, tpLevel: 1 });
    p.state.tpFilled = 1;
    expect(rm.exitAction(p, 0.2, {}, NOW)).toBeNull();
    expect(rm.exitAction(p, 0.26, {}, NOW)).toMatchObject({ fraction: 0.5, tpLevel: 2 });
  });

  it('trailing stop from the peak once activated', () => {
    const { p, rm } = position({ tpFilled: 2, breakeven: true }, 3);
    expect(rm.exitAction(p, 0.25, {}, NOW)).toBeNull(); // 2.5x, within 25% of a 3x peak
    expect(rm.exitAction(p, 0.2, {}, NOW)?.reason).toMatch(/trailing stop/);
  });

  it('exits when pool liquidity is being pulled', () => {
    const { p, rm } = position({ entryLiquidityUsd: 50_000 });
    expect(rm.exitAction(p, 0.1, { liquidityUsd: 40_000 }, NOW)).toBeNull();
    expect(rm.exitAction(p, 0.1, { liquidityUsd: 20_000 }, NOW)?.reason).toMatch(/liquidity dropped 60%/);
  });

  it('time exits: stale positions and max hold', () => {
    const { p, rm } = position({}, 1, NOW - 50 * MIN);
    expect(rm.exitAction(p, 0.105, {}, NOW)?.reason).toMatch(/stale/);
    expect(rm.exitAction(p, 0.13, {}, NOW)).toBeNull(); // moving: keep
    expect(rm.exitAction({ ...p, openedAt: NOW - 121 * MIN }, 0.13, {}, NOW)?.reason).toMatch(/max hold/);
  });

  it('kill switch exits everything', () => {
    const { p, rm, controls } = position();
    controls.kill();
    expect(rm.exitAction(p, 0.12, {}, NOW)?.reason).toBe('kill switch');
  });

  it('parses take-profit ladders', () => {
    expect(parseTakeProfitLevels('150:0.5, 50:0.25', 50)).toEqual([{ gainPct: 50, sellFraction: 0.25 }, { gainPct: 150, sellFraction: 0.5 }]);
    expect(parseTakeProfitLevels('', 40)).toEqual([{ gainPct: 40, sellFraction: 1 }]);
    expect(() => parseTakeProfitLevels('50:2', 0)).toThrow();
  });
});

describe('graduation play limits', () => {
  it('spreads the daily cap over the day: at most 1/24th of it in any hour', async () => {
    const { openDb } = await import('../src/store/db.js');
    const { Portfolio } = await import('../src/portfolio/portfolio.js');
    const { RiskManager } = await import('../src/risk/riskManager.js');
    const { loadConfig } = await import('../src/config.js');
    const { GRADUATION_STRATEGY } = await import('../src/strategy/graduation.js');
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 10);
    const risk = new RiskManager(loadConfig({}).risk);
    const lim = { strategy: GRADUATION_STRATEGY, maxOpen: 5, maxEntriesPerDay: 40, sizeSol: 0.1 };
    const now = Date.parse('2026-12-11T12:30:00Z');
    pf.open({ mint: 'A', symbol: 'A', tokensRaw: 1000n, costSol: 0.1, openedAt: now - 50 * 60_000, strategy: GRADUATION_STRATEGY });
    pf.close('A', 0.12, 'test', { at: now - 45 * 60_000 });
    // Main-strategy entries don't count against the play.
    pf.open({ mint: 'M', symbol: 'M', tokensRaw: 1000n, costSol: 0.1, openedAt: now - 10 * 60_000, strategy: 'momentum-v2' });
    expect(risk.canOpenSide(pf, lim, now).ok).toBe(true);
    pf.open({ mint: 'B', symbol: 'B', tokensRaw: 1000n, costSol: 0.1, openedAt: now - 5 * 60_000, strategy: GRADUATION_STRATEGY });
    expect(risk.canOpenSide(pf, lim, now)).toMatchObject({ ok: false, reason: '2 in the last hour (the daily cap is spread over the day)' });
    // Once the first entry is over an hour old, the next one may go.
    expect(risk.canOpenSide(pf, lim, now + 11 * 60_000).ok).toBe(true);
    // A small cap still allows one an hour.
    expect(risk.canOpenSide(pf, { ...lim, maxEntriesPerDay: 5 }, now + 11 * 60_000)).toMatchObject({ ok: false, reason: '1 in the last hour (the daily cap is spread over the day)' });
  });
});

describe('live entries wait for paper proof', () => {
  it('blocks new entries until the paper record passes the trading checks, then allows them', async () => {
    const { openDb } = await import('../src/store/db.js');
    const { Portfolio } = await import('../src/portfolio/portfolio.js');
    const { RiskManager } = await import('../src/risk/riskManager.js');
    const { loadConfig } = await import('../src/config.js');
    const { paperProof } = await import('../src/journal/report.js');
    const db = openDb(':memory:');
    const cfg = loadConfig({});
    const live = new Portfolio(db, 'live', 1);
    const gate = () => { const p = paperProof(db); return { ok: p.ok, reason: p.summary }; };
    const risk = new RiskManager(cfg.risk, undefined, gate);
    expect(risk.canOpen(live).ok).toBe(false);
    expect(risk.canOpen(live).reason).toMatch(/paper trading has not proven the strategy yet \(0\/6 checks; next: sample size/);
    // 45 paper trades over 9 days, mostly winners, no single trade carrying the result.
    const paper = new Portfolio(db, 'paper', 10);
    const t0 = Date.now() - 9 * 86_400_000;
    for (let i = 0; i < 45; i++) {
      const at = t0 + i * 4 * 3_600_000;
      paper.open({ mint: `M${i}`, symbol: `M${i}`, tokensRaw: 1000n, costSol: 0.1, openedAt: at });
      paper.close(`M${i}`, i % 3 === 0 ? 0.08 : 0.13, 'test', { at: at + 3_600_000 });
    }
    expect(paperProof(db).ok).toBe(true);
    expect(risk.canOpen(live).ok).toBe(true);
    // Going live stops paper trading: the proof must not expire a month later.
    expect(paperProof(db, Date.now() + 60 * 86_400_000).ok).toBe(true);
    // Paper results never count as live ones, and the live gate never touches exits.
    expect(live.closedTrades().length).toBe(0);
  });

  it('judges each strategy on its own paper record: plays never unlock the main strategy, nor the reverse', async () => {
    const { openDb } = await import('../src/store/db.js');
    const { Portfolio } = await import('../src/portfolio/portfolio.js');
    const { RiskManager } = await import('../src/risk/riskManager.js');
    const { loadConfig } = await import('../src/config.js');
    const { paperProof, buildReport } = await import('../src/journal/report.js');
    const { GRADUATION_STRATEGY } = await import('../src/strategy/graduation.js');
    const db = openDb(':memory:');
    const cfg = loadConfig({});
    const live = new Portfolio(db, 'live', 1);
    const gate = (strategy?: string) => {
      const p = strategy === GRADUATION_STRATEGY ? paperProof(db, Date.now(), { only: GRADUATION_STRATEGY }, 'the graduation play') : paperProof(db);
      return { ok: p.ok, reason: p.summary };
    };
    const risk = new RiskManager(cfg.risk, undefined, gate);
    const lim = { strategy: GRADUATION_STRATEGY, maxOpen: 2, maxEntriesPerDay: 40, sizeSol: 0.1 };
    // A winning paper record from the graduation play alone.
    const paper = new Portfolio(db, 'paper', 10);
    const t0 = Date.now() - 9 * 86_400_000;
    for (let i = 0; i < 45; i++) {
      const at = t0 + i * 4 * 3_600_000;
      paper.open({ mint: `G${i}`, symbol: `G${i}`, tokensRaw: 1000n, costSol: 0.1, openedAt: at, strategy: GRADUATION_STRATEGY });
      paper.close(`G${i}`, i % 3 === 0 ? 0.08 : 0.13, 'test', { at: at + 3_600_000 });
    }
    expect(risk.canOpenSide(live, lim).ok).toBe(true);
    expect(risk.canOpen(live).reason).toMatch(/paper trading has not proven the strategy yet \(0\/6/);
    // The go-live checklist is the main strategy's too.
    expect(buildReport(db, 'paper').readiness.checks.find((c) => c.id === 'sample_size')!.detail).toMatch(/^0\//);
    // And a main-strategy record doesn't unlock plays.
    const db2 = openDb(':memory:');
    const paper2 = new Portfolio(db2, 'paper', 10);
    for (let i = 0; i < 45; i++) {
      const at = t0 + i * 4 * 3_600_000;
      paper2.open({ mint: `M${i}`, symbol: `M${i}`, tokensRaw: 1000n, costSol: 0.1, openedAt: at, strategy: 'momentum-v2' });
      paper2.close(`M${i}`, i % 3 === 0 ? 0.08 : 0.13, 'test', { at: at + 3_600_000 });
    }
    expect(paperProof(db2).ok).toBe(true);
    expect(paperProof(db2, Date.now(), { only: GRADUATION_STRATEGY }, 'the graduation play').summary).toMatch(/not proven the graduation play yet \(0\/6/);
  });
});
