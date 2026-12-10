import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Overrides } from '../src/control/overrides.js';
import { Journal } from '../src/journal/journal.js';
import { exitParamsOf, runLab } from '../src/journal/lab.js';
import type { ScreenResult } from '../src/safety/screener.js';
import { appendPath, evaluate, lab, parsePath, simulate, tune, usablePath, withKnob, type ExitParams, type PricePath } from '../src/strategy/backtest.js';
import { MomentumStrategy } from '../src/strategy/momentum.js';
import { openDb } from '../src/store/db.js';
import { goodToken } from './fixtures.js';

const P: ExitParams = {
  stopLossPct: 25, tp: [{ gainPct: 50, sellFraction: 0.5 }, { gainPct: 150, sellFraction: 0.5 }], breakevenAfterTp: true,
  trailingActivatePct: 40, trailingStopPct: 25, maxHoldMinutes: 120, staleAfterMinutes: 45, staleMaxMovePct: 10,
};
const FREE = { slippagePct: 0, feeFrac: 0 };

describe('exit backtester', () => {
  it('stops out at the sampled price, gaps included', () => {
    const r = simulate([[0, 1], [3, 0.9], [6, 0.5]], P, FREE);
    expect(r.exit).toBe('stop loss');
    expect(r.ret).toBeCloseTo(-0.5);
  });

  it('takes profit in steps, then the break-even stop protects the rest', () => {
    const r = simulate([[0, 1], [3, 1.6], [6, 1.0]], { ...P, trailingActivatePct: 0 }, FREE);
    // half sold at 1.6, half at 1.0 (break-even stop)
    expect(r.exit).toBe('break-even stop');
    expect(r.ret).toBeCloseTo(0.3);
  });

  it('fills several ladder levels on one jump', () => {
    const r = simulate([[0, 1], [3, 3]], { ...P, tp: [{ gainPct: 50, sellFraction: 0.5 }, { gainPct: 150, sellFraction: 1 }] }, FREE);
    expect(r.exit).toBe('take profit 2');
    expect(r.ret).toBeCloseTo(2);
  });

  it('trails from the peak', () => {
    const r = simulate([[0, 1], [3, 1.45], [6, 1.05]], { ...P, tp: [] }, FREE);
    expect(r.exit).toBe('trailing stop');
    expect(r.ret).toBeCloseTo(0.05);
  });

  it('applies time exits and charges costs', () => {
    expect(simulate([[0, 1], [30, 1.02], [50, 1.03]], P, FREE).exit).toBe('stale');
    const held = simulate([[0, 1], [60, 1.3], [130, 1.2]], { ...P, staleAfterMinutes: 0 }, FREE);
    expect(held.exit).toBe('max hold');
    const costly = simulate([[0, 1], [60, 1.3], [130, 1.2]], { ...P, staleAfterMinutes: 0 }, { slippagePct: 2, feeFrac: 0.01 });
    expect(costly.ret).toBeLessThan(held.ret);
    expect(costly.ret).toBeCloseTo((0.98 * 1.2 * 0.98 - 0.01) / 1.01 - 1, 5);
  });

  it('a pulled pool (price 0) loses everything', () => {
    expect(simulate([[0, 1], [3, 0]], P, FREE).ret).toBe(-1);
  });

  it('keeps the take-profit ladder valid when tuning', () => {
    expect(withKnob(P, 'tp1SellFraction', 1).tp).toHaveLength(1);
    expect(withKnob(P, 'tp1GainPct', 200).tp).toHaveLength(1);
    expect(withKnob(P, 'tp2GainPct', 0).tp).toHaveLength(1);
    expect(withKnob(P, 'tp2GainPct', 300).tp[1]).toEqual({ gainPct: 300, sellFraction: 0.5 });
  });

  it('tuning finds a better stop when tokens dip then run', () => {
    // Every token dips 30% and then triples: a 25% stop sells the dip, a wider stop catches the run.
    const paths: PricePath[] = Array.from({ length: 40 }, () => [[0, 1], [3, 0.7], [6, 1.6], [9, 3]]);
    const t = tune(paths, P, FREE);
    expect(t.params.stopLossPct).toBeGreaterThan(30);
    expect(t.stats.avgRet).toBeGreaterThan(evaluate(paths, P, FREE).avgRet);
  });

  it('only suggests changes that also win on the newest tokens', () => {
    const dipRun: PricePath = [[0, 1], [3, 0.7], [6, 1.6], [9, 3]];
    const samples = Array.from({ length: 40 }, (_, i) => ({ at: i, path: dipRun }));
    const good = lab(samples, P, FREE);
    expect(good.suggested).toBeDefined();
    expect(good.suggested!.changes.find((c) => c.key === 'stopLossPct')).toBeDefined();
    // Older tokens dip-and-run, the newest ones just dump: the "better" wide stop would lose there.
    const dump: PricePath = [[0, 1], [3, 0.7], [6, 0.2]];
    const shifted = samples.map((s, i) => (i >= 28 ? { ...s, path: dump } : s));
    expect(lab(shifted, P, FREE).suggested).toBeUndefined();
    expect(lab(samples.slice(0, 10), P, FREE).verdict).toMatch(/Needs 30/);
  });

  it('stores paths compactly and reads them defensively', () => {
    let raw = '[[0,1]]';
    for (let i = 1; i <= 100; i++) raw = appendPath(raw, i * 3, 1 + i / 1000);
    const p = parsePath(raw)!;
    expect(p.length).toBe(80);
    expect(p[0]).toEqual([0, 1]);
    expect(p.at(-1)![0]).toBe(300);
    expect(parsePath('garbage')).toBeUndefined();
    expect(parsePath('[[1,"x"],[2,0.5]]')).toEqual([[2, 0.5]]);
  });
});

const MIN = 60_000;
const NOW = 1_800_000_000_000;
function screened(mint: string, ageMin: number): ScreenResult {
  const s = { ...goodToken(), mint, symbol: mint, fetchedAt: NOW };
  s.market = { ...s.market!, priceUsd: 1, liquidityUsd: 50_000, pairCreatedAt: NOW - ageMin * MIN };
  return { snapshot: s, verdict: { mint, safe: true, score: 85, results: [] } };
}

describe('journal price paths and the strategy lab', () => {
  it('records each sample on the path and replays it in the lab, by token age', () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    j.recordScreening(screened('YOUNG', 15), 'graduation', NOW);
    j.recordScreening(screened('OLD', 200), 'graduation', NOW);
    j.sample('YOUNG', 0.5, 50_000, NOW + 3 * MIN);
    j.sample('YOUNG', undefined, undefined, NOW + 6 * MIN);
    j.sample('YOUNG', undefined, undefined, NOW + 9 * MIN);
    j.sample('YOUNG', undefined, undefined, NOW + 12 * MIN); // third miss in a row: pool gone
    j.sample('OLD', 1.6, 50_000, NOW + 3 * MIN);
    for (let t = 18; t <= 228; t += 15) j.sample('OLD', 1.3, 50_000, NOW + t * MIN);
    j.sample('OLD', 1.2, 50_000, NOW + 241 * MIN);
    const path = (m: string) => parsePath(db.get<{ path: string }>('SELECT path FROM outcomes WHERE mint = ?', m)!.path)!;
    expect(path('YOUNG')).toEqual([[0, 1], [3, 0.5], [12, 0]]);
    expect(path('OLD').slice(0, 2)).toEqual([[0, 1], [3, 1.6]]);
    expect(path('OLD').at(-1)).toEqual([241, 1.2]);

    const cfg = loadConfig({});
    const report = runLab(db, cfg, NOW);
    expect(report.samples).toBe(2);
    expect(report.byAge.map((b) => b.label)).toEqual(['under 30 min', '3-12 h']);
    expect(report.byAge[0]!.rugged).toBe(1);
    expect(report.byAge[0]!.stats.avgRet).toBeLessThan(0);
    expect(report.byAge[1]!.stats.avgRet).toBeGreaterThan(0);
    expect(report.suggested).toBeUndefined();
  });

  it('exposes the exit and age settings the lab can change, with a valid ladder', () => {
    const db = openDb(':memory:');
    const cfg = loadConfig({});
    expect(cfg.safety.minTokenAgeMinutes).toBe(90);
    const o = new Overrides(db, cfg);
    o.update({ tp1GainPct: 100, tp1SellPct: 50, tp2GainPct: 300, staleAfterMinutes: 0, minTokenAgeMinutes: 120 });
    expect(cfg.risk.takeProfitLevels).toEqual([{ gainPct: 100, sellFraction: 0.5 }, { gainPct: 300, sellFraction: 0.5 }]);
    expect(cfg.risk.staleAfterMinutes).toBe(0);
    expect(cfg.safety.minTokenAgeMinutes).toBe(120);
    expect(() => o.update({ tp2GainPct: 80 })).toThrow(/above the first/);
    o.update({ tp1SellPct: 100 });
    expect(cfg.risk.takeProfitLevels).toEqual([{ gainPct: 100, sellFraction: 1 }]);
    o.update({ tp2GainPct: 0, tp1SellPct: 50 });
    expect(exitParamsOf(cfg).tp).toEqual([{ gainPct: 100, sellFraction: 0.5 }]);
    o.reset();
    expect(cfg.risk.takeProfitLevels).toEqual([{ gainPct: 50, sellFraction: 0.5 }, { gainPct: 150, sellFraction: 0.5 }]);
    expect(cfg.safety.minTokenAgeMinutes).toBe(90);
  });
});

describe('momentum-v2 entry rules', () => {
  const tok = (m: Partial<NonNullable<ReturnType<typeof goodToken>['market']>>): ScreenResult => {
    const s = goodToken();
    s.market = { ...s.market!, ...m };
    return { snapshot: s, verdict: { mint: s.mint, safe: true, score: 90, results: [] } };
  };
  const strat = new MomentumStrategy();

  it('prefers a pullback in an uptrend to chasing a 5-minute spike', () => {
    const dip = strat.score(tok({ priceChangeM5Pct: -5 }));
    const spike = strat.score(tok({ priceChangeM5Pct: 45 }));
    expect(dip.conviction).toBeGreaterThan(spike.conviction);
    expect(dip.why).toMatch(/pullback/);
    expect(spike.why).toMatch(/chasing/);
  });

  it('rewards survival and punishes thin trading', () => {
    const old = strat.score(tok({ pairCreatedAt: Date.now() - 5 * 3600_000 }));
    expect(old.why).toMatch(/survived 5h/);
    const thin = strat.score(tok({ buysH1: 10, sellsH1: 5 }));
    expect(thin.why).toMatch(/thin trading/);
    expect(thin.conviction).toBeLessThan(old.conviction);
  });
});

describe('momentum-v2 does not buy on age alone', () => {
  it('an old, flat, safe token stays below the buy line', async () => {
    const s = goodToken();
    s.market = { ...s.market!, priceChangeH1Pct: 0, priceChangeM5Pct: 0, buysH1: 100, sellsH1: 100, volumeH1Usd: 1000, pairCreatedAt: Date.now() - 3 * 86_400_000 };
    const [d] = await new MomentumStrategy().decide([{ snapshot: s, verdict: { mint: s.mint, safe: true, score: 100, results: [] } }], { slots: 1, now: Date.now(), recentTrades: [] });
    expect(d!.action).toBe('skip');
    expect(d!.rationale).not.toMatch(/survived/);
  });
});

describe('per-token costs', () => {
  it('charges each token its own measured price impact', () => {
    const paths: PricePath[] = [[[0, 1], [130, 1.2]], [[0, 1], [130, 1.2]]];
    const p = { ...P, staleAfterMinutes: 0, tp: [] };
    const flat = evaluate(paths, p, FREE);
    const costly = evaluate(paths, p, FREE, [0, 5]);
    expect(costly.avgRet).toBeLessThan(flat.avgRet);
    expect(simulate(paths[1]!, p, { slippagePct: 5, feeFrac: 0 }).ret).toBeCloseTo(0.95 * 1.2 * 0.95 - 1, 6);
  });
});

describe('momentum-v2 does not catch falling knives', () => {
  const s = new MomentumStrategy();
  const tok = (m: Partial<NonNullable<ReturnType<typeof goodToken>['market']>>): ScreenResult => {
    const t = goodToken();
    t.market = { ...t.market!, ...m };
    return { snapshot: t, verdict: { mint: t.mint, safe: true, score: 100, results: [] } };
  };

  it('skips a token down 52% in the hour even with more buyers than sellers (QBTC, from a paper trade)', async () => {
    const qbtc = tok({ priceChangeH1Pct: -52.22, priceChangeM5Pct: 3.5, buysH1: 229, sellsH1: 185, volumeH1Usd: 15_171, liquidityUsd: 10_920 });
    const [d] = await s.decide([qbtc], { slots: 1, now: Date.now(), recentTrades: [] });
    expect(d!.action).toBe('skip');
    expect(d!.rationale).toMatch(/falling \(h1 -52.22%\)/);
  });

  it('needs a 1h uptrend: flow alone is not a buy', async () => {
    const flat = tok({ priceChangeH1Pct: 2, priceChangeM5Pct: 1, buysH1: 300, sellsH1: 150, volumeH1Usd: 30_000 });
    const [d] = await s.decide([flat], { slots: 1, now: Date.now(), recentTrades: [] });
    expect(d!.action).toBe('skip');
    expect(d!.rationale).toMatch(/no 1h uptrend/);
    const up = tok({ priceChangeH1Pct: 20, priceChangeM5Pct: 1, buysH1: 300, sellsH1: 150, volumeH1Usd: 30_000 });
    const [u] = await s.decide([up], { slots: 1, now: Date.now(), recentTrades: [] });
    expect(u!.action).toBe('buy');
  });
});

describe('journal after downtime', () => {
  it('does not record what a token did a day later as its 1h / 4h result', () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    j.recordScreening(screened('GAP', 200), 'graduation', NOW);
    j.sample('GAP', 1.1, 50_000, NOW + 3 * MIN);
    j.sample('GAP', 1.2, 50_000, NOW + 16 * MIN); // on time: p15
    j.sample('GAP', 0.5, 50_000, NOW + 100 * MIN); // 40 min late for 1h: p60 stays unknown
    j.sample('GAP', 0.01, 0, NOW + 29 * 60 * MIN); // the bot was down for a day
    const o = db.get<{ p15: number | null; p60: number | null; p240: number | null; min_mult: number; rugged: number; done: number; path: string }>('SELECT * FROM outcomes WHERE mint = ?', 'GAP')!;
    expect(o.p15).toBeCloseTo(1.2);
    expect(o.p60).toBeNull();
    expect(o.p240).toBeNull();
    expect(o).toMatchObject({ min_mult: 0.5, rugged: 0, done: 1 });
    // The path has a 84-minute hole: the lab won't replay it.
    expect(usablePath(parsePath(o.path))).toBe(false);
    expect(usablePath([[0, 1], [3, 1.1], [18, 1.2], [33, 1]])).toBe(true);
  });
});

describe('strategy lab entry check', () => {
  it('compares what the strategy picked with what it passed over', () => {
    const db = openDb(':memory:');
    const j = new Journal(db);
    const track = (mint: string, at: number, end: number) => {
      j.recordScreening(screened(mint, 200), 'graduation', at);
      for (let t = 3; t <= 57; t += 3) j.sample(mint, 1 + ((end - 1) * t) / 57, 50_000, at + t * MIN);
      for (let t = 72; t <= 237; t += 15) j.sample(mint, end, 50_000, at + t * MIN);
      j.sample(mint, end, 50_000, at + 241 * MIN);
    };
    for (let i = 0; i < 12; i++) {
      const at = NOW + i * 10 * MIN;
      track(`PICK${i}`, at, 2.2);
      j.recordDecision({ mint: `PICK${i}`, strategy: 'momentum-v2', action: 'buy', conviction: 0.8 }, at + 1000);
      track(`SKIP${i}`, at + MIN, 0.6);
      j.recordDecision({ mint: `SKIP${i}`, strategy: 'momentum-v2', action: 'skip', conviction: 0.4 }, at + MIN + 1000);
    }
    track('NODEC', NOW, 1.0);
    const report = runLab(db, loadConfig({}), NOW + 600 * MIN);
    const g = Object.fromEntries(report.entries.groups.map((x) => [x.key, x]));
    expect(g.picked!.n).toBe(12);
    expect(g.passed!.n).toBe(12);
    expect(g.undecided!.n).toBe(1);
    expect(g.picked!.stats.avgRet).toBeGreaterThan(g.passed!.stats.avgRet);
    expect(report.entries.verdict).toMatch(/adding value/);
    expect(report.entries.verdict).not.toMatch(/not adding/);
  });

  it('waits for enough tokens before judging', () => {
    const db = openDb(':memory:');
    expect(runLab(db, loadConfig({}), NOW).entries).toEqual({ groups: [], verdict: '' });
  });
});
