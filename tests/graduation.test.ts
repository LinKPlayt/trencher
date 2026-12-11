import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import { parsePools, type CurveStatus, type CurveToken } from '../src/data/jupGems.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { Engine } from '../src/engine.js';
import type { Executor } from '../src/execution/executor.js';
import { Journal } from '../src/journal/journal.js';
import { buildReport } from '../src/journal/report.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import type { MarketRegime, Regime } from '../src/risk/regime.js';
import { openDb } from '../src/store/db.js';
import { curvePctAtPrice, GRADUATION_STRATEGY, GraduationPlay, nonStandardCurve, type GraduationConfig } from '../src/strategy/graduation.js';
import { MomentumStrategy } from '../src/strategy/momentum.js';

const SOL = 'So11111111111111111111111111111111111111112';
const MIN = 60_000;

const tok = (mint: string, progressPct: number, ageMin: number, now: number, extra: Partial<CurveToken> = {}): CurveToken =>
  ({ mint, symbol: mint, name: mint, progressPct, quoteMint: SOL, createdAt: now - ageMin * MIN, ...extra });

/** Scripted Jupiter lists: `above` and `below` are what the next scan sees. */
function feed() {
  const f = {
    above: [] as CurveToken[], below: [] as CurveToken[], status: new Map<string, CurveStatus>(), fail: false,
    deps: {
      near: async (min: number) => { if (f.fail) throw new Error('HTTP 503'); return min >= 89 ? f.above : f.below; },
      status: async () => f.status,
    },
  };
  return f;
}

const gcfg = (over: Partial<GraduationConfig> = {}): GraduationConfig =>
  ({ enabled: true, entryPct: 90, stopPct: 25, maxMinutes: 60, exitDelaySeconds: 60, positionSol: 0.1, maxOpen: 2, maxEntriesPerDay: 40, feeAllowance: 0.03, ...over });

describe('parsePools', () => {
  it('keeps pump.fun curves with progress and a launch time', () => {
    const out = parsePools([
      { dex: 'pump.fun', bondingCurve: 91.5, quoteAsset: SOL, baseAsset: { id: 'A', symbol: 'AAA', name: 'Aaa', createdAt: '2026-12-10T10:00:00Z', mcap: 60000, holderCount: 300, icon: 'https://static.datapi.jup.ag/token-icons/a.webp', stats5m: { buyVolume: 4000, sellVolume: 2500.5 } } },
      { dex: 'raydium', bondingCurve: 95, baseAsset: { id: 'B', createdAt: '2026-12-10T10:00:00Z' } },
      { dex: 'pump.fun', baseAsset: { id: 'C', createdAt: '2026-12-10T10:00:00Z' } },
      { dex: 'pump.fun', bondingCurve: 92, baseAsset: { id: 'D', icon: 'https://elsewhere.example/i.png' }, createdAt: '2026-12-10T09:00:00Z' },
      null,
    ]);
    expect(out.map((t) => t.mint)).toEqual(['A', 'D']);
    expect(out[0]).toMatchObject({ symbol: 'AAA', progressPct: 91.5, quoteMint: SOL, mcapUsd: 60000, holders: 300, imageUrl: 'https://static.datapi.jup.ag/token-icons/a.webp', createdAt: Date.parse('2026-12-10T10:00:00Z') });
    expect(out[1]!.imageUrl).toBeUndefined(); // another host: the dashboard's CSP would block it
    expect(out[0]!.volume5mUsd).toBeCloseTo(6500.5);
    expect(out[1]!.volume5mUsd).toBeUndefined();
    expect(parsePools({ not: 'a list' })).toEqual([]);
  });
});

describe('GraduationPlay.scan', () => {
  it('buys only fresh crossings: seen below first, or launched minutes ago', async () => {
    const f = feed();
    const g = new GraduationPlay(gcfg(), f.deps);
    const t0 = Date.now();
    // First poll: an old token already above 90% is not a crossing we saw; a 3-minute-old one is.
    f.above = [tok('OLD', 93, 120, t0), tok('NEW', 91, 3, t0)];
    f.below = [tok('RISER', 85, 60, t0)];
    expect((await g.scan(t0)).map((p) => p.token.mint)).toEqual(['NEW']);
    // Second poll: RISER crossed; OLD and NEW were seen above already.
    f.above = [tok('OLD', 94, 121, t0), tok('NEW', 96, 4, t0), tok('RISER', 90.4, 61, t0)];
    f.below = [];
    const picks = await g.scan(t0 + MIN);
    expect(picks.map((p) => p.token.mint)).toEqual(['RISER']);
    expect(picks[0]!.rationale).toMatch(/90\.4% sold, just crossed 90%/);
    expect(await g.scan(t0 + 2 * MIN)).toEqual([]);
  });

  it('after watching without gaps, anything new above the level counts as a crossing', async () => {
    const f = feed();
    const g = new GraduationPlay(gcfg(), f.deps);
    const t0 = Date.now();
    for (let i = 0; i <= 6; i++) await g.scan(t0 + i * MIN);
    f.above = [tok('JUMPER', 92, 90, t0)];
    expect((await g.scan(t0 + 7 * MIN)).map((p) => p.token.mint)).toEqual(['JUMPER']);
    // A gap in polling (restart, outage) ends the coverage: the next unknown token above is not trusted.
    f.above = [tok('JUMPER', 95, 90, t0), tok('LATE', 93, 90, t0)];
    expect(await g.scan(t0 + 20 * MIN)).toEqual([]);
  });

  it('skips completed or graduated curves, tokens already acted on, and survives a failed poll', async () => {
    const f = feed();
    const g = new GraduationPlay(gcfg(), f.deps);
    const t0 = Date.now();
    f.above = [tok('DONE', 99.7, 2, t0), tok('GRAD', 95, 2, t0, { graduatedAt: t0 }), tok('SKIP', 92, 2, t0)];
    g.markActed('SKIP', t0);
    expect(await g.scan(t0)).toEqual([]);
    f.fail = true;
    expect(await g.scan(t0 + MIN)).toEqual([]);
    expect(g.info(t0 + MIN).lastError).toMatch(/503/);
  });
});

describe('standard curve check', () => {
  // Price (SOL per whole token) of the standard curve with a share sold.
  const priceAt = (pct: number) => { const vt = 1.073e9 - (pct / 100) * 793.1e6; return (30 * 1.073e9) / vt / vt; };
  it('inverts the curve formula', () => {
    expect(curvePctAtPrice(priceAt(90))).toBeCloseTo(90, 6);
    expect(curvePctAtPrice(priceAt(100))).toBeCloseTo(100, 6);
    expect(priceAt(100) / priceAt(90)).toBeCloseTo(1.65, 2); // why the play works: 90% -> completion is +65%
  });
  it('flags other curve designs: more supply, or a market cap that does not fit the progress', () => {
    const now = Date.now(), solUsd = 60;
    const fair = priceAt(91) * 1e9 * solUsd;
    expect(nonStandardCurve(tok('OK', 91, 5, now, { mcapUsd: fair, totalSupply: 1e9, circSupply: 1e9 }), solUsd)).toBeUndefined();
    expect(nonStandardCurve(tok('BURNT', 91, 5, now, { totalSupply: 0.83e9 }))).toBeUndefined();
    expect(nonStandardCurve(tok('MAYHEM', 98, 5, now, { totalSupply: 2e9 }))).toMatch(/supply 2\.00B/);
    expect(nonStandardCurve(tok('ODD', 98, 5, now, { mcapUsd: 1951, totalSupply: 1e9 }), solUsd)).toMatch(/market cap implies/);
    expect(nonStandardCurve(tok('ODD', 98, 5, now, { mcapUsd: 1951 }))).toBeUndefined(); // no SOL price: supply check only
  });
  it('the scanner ignores them', async () => {
    const f = feed();
    const g = new GraduationPlay(gcfg(), f.deps);
    const now = Date.now();
    f.above = [tok('MAYHEM', 98, 2, now, { totalSupply: 2e9 }), tok('FINE', 91, 2, now, { totalSupply: 1e9 })];
    expect((await g.scan(now, 60)).map((p) => p.token.mint)).toEqual(['FINE']);
    expect(g.info(now)).toMatchObject({ signals: 1, nonStandard: 1 });
  });
});

describe('after a restart', () => {
  it('a token already held or traded is not a new signal, even though the scanner forgot it', async () => {
    const f = feed();
    const g = new GraduationPlay(gcfg(), f.deps);
    const now = Date.now();
    f.above = [tok('HELD', 93, 3, now), tok('NEW', 91, 2, now)];
    expect((await g.scan(now, undefined, (m) => m === 'HELD')).map((p) => p.token.mint)).toEqual(['NEW']);
    expect(g.info(now)).toMatchObject({ signals: 1 });
    // And it stays ignored once it is no longer held.
    expect(await g.scan(now + 20_000, undefined, () => false)).toEqual([]);
  });
});

describe('GraduationPlay.exitFor', () => {
  const g = new GraduationPlay(gcfg(), feed().deps);
  const now = Date.now();
  const p = { openedAt: now - 5 * MIN };
  it('sells a set delay after graduation, whatever the price', () => {
    expect(g.exitFor(p, 1.4, now - 30_000, now)).toBeUndefined();
    expect(g.exitFor(p, 1.4, now - 61_000, now)).toMatch(/graduated: sold in the new pool \(\+40\.0%\)/);
    expect(g.exitFor(p, 0.5, now - 61_000, now)).toMatch(/graduated/);
  });
  it('stops out on the curve, allowing for fees, and gives up after the time limit', () => {
    expect(g.exitFor(p, 0.75, undefined, now)).toBeUndefined(); // a 25% value drop is a ~23% price drop: not yet
    expect(g.exitFor(p, 0.72, undefined, now)).toMatch(/curve stop/);
    expect(g.exitFor({ openedAt: now - 61 * MIN }, 1.1, undefined, now)).toMatch(/did not graduate within 60 min/);
  });
});

class FakeExecutor implements Executor {
  readonly kind = 'paper' as const;
  price = 1e-7;
  buys: string[] = [];
  async buy(mint: string, sizeSol: number) { this.buys.push(mint); return { tokenAmountRaw: BigInt(Math.round(sizeSol / this.price)), solSpent: sizeSol, route: 'Pump.fun' }; }
  async sell(_mint: string, amount: bigint) { return { solReceived: Number(amount) * this.price, route: 'PumpSwap' }; }
  async valueOf(_mint: string, amount: bigint) { return Number(amount) * this.price; }
}

function rig(env: Record<string, string> = {}, maxTradeSol?: number, regime?: Partial<Regime>) {
  const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', GRADUATION_PLAY: 'true', ...env });
  const db = openDb(':memory:');
  const pf = new Portfolio(db, 'paper', 5);
  const controls = new Controls(db);
  const ex = new FakeExecutor();
  const hub = new DiscoveryHub([], new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 }));
  const f = feed();
  const graduation = new GraduationPlay({ ...cfg.graduation, feeAllowance: 0.03 }, f.deps);
  const risk = new RiskManager(cfg.risk, controls);
  const engine = new Engine({
    cfg, jup: {} as never, executor: ex, portfolio: pf, risk, strategy: new MomentumStrategy(),
    hub, controls, journal: new Journal(db), fetchPairs: async () => new Map(), graduation, maxTradeSol,
    regime: regime ? ({ current: () => ({ sizeMult: 1, reasons: [], solUsd: null, sol1hPct: null, memeMedianX60: null, memeSamples: 0, rugRatePct: null, at: Date.now(), ...regime }) } as unknown as MarketRegime) : undefined,
  });
  return { cfg, db, pf, ex, f, engine, controls, risk, graduation };
}

describe('Engine graduation play', () => {
  it('buys a fresh crossing and sells a minute after graduation', async () => {
    const { db, pf, ex, f, engine } = rig();
    f.above = [tok('CURVE', 91, 2, Date.now(), { imageUrl: 'https://x/c.png' })];
    await engine.tick();
    const p = pf.get('CURVE')!;
    expect(p).toMatchObject({ strategy: GRADUATION_STRATEGY, state: { entryCurvePct: 91, imageUrl: 'https://x/c.png' } });
    expect(p.costSol).toBeCloseTo(0.1);
    // Graduated, but not a minute ago yet: hold.
    f.status = new Map([['CURVE', { progressPct: 100, graduatedAt: Date.now() - 20_000 }]]);
    ex.price = 1.5e-7;
    await engine.tick();
    expect(pf.holds('CURVE')).toBe(true);
    expect(pf.get('CURVE')!.state.graduatedAt).toBeGreaterThan(0);
    pf.updateState('CURVE', { graduatedAt: Date.now() - 61_000 });
    await engine.tick();
    expect(pf.holds('CURVE')).toBe(false);
    const t = pf.closedTrades()[0]!;
    expect(t.reason).toMatch(/graduated/);
    expect(t.pnlPct).toBeCloseTo(50, 0);
    expect(ex.buys).toEqual(['CURVE']);
    const d = db.all<{ strategy: string; action: string }>('SELECT strategy, action FROM decisions');
    expect(d).toEqual([{ strategy: GRADUATION_STRATEGY, action: 'buy' }]);
    expect(buildReport(db, 'paper').byStrategy).toEqual([{ strategy: GRADUATION_STRATEGY, closed: 1, wins: 1, pnlSol: expect.closeTo(0.05, 3), avgPnlPct: expect.closeTo(50, 0) }]);
  });

  it('stops out a stalled curve, and never plays the same token twice', async () => {
    const { pf, ex, f, engine } = rig();
    f.above = [tok('STALL', 92, 1, Date.now())];
    await engine.tick();
    ex.price = 0.7e-7;
    await engine.tick();
    expect(pf.closedTrades()[0]!.reason).toMatch(/curve stop/);
    f.above = [tok('STALL', 93, 2, Date.now())];
    (engine as unknown as { lastFullAt: number }).lastFullAt = 0;
    await engine.tick();
    expect(ex.buys).toEqual(['STALL']);
  });

  it('has its own slots: plays neither use nor are blocked by the main strategy\'s', async () => {
    const { pf, risk, f, engine } = rig({ MAX_OPEN_POSITIONS: '1', GRADUATION_MAX_OPEN: '1' });
    pf.open({ mint: 'MAIN', symbol: 'MAIN', tokensRaw: 1_000_000n, costSol: 0.1, strategy: 'momentum-v3' });
    expect(risk.canOpen(pf).ok).toBe(false);
    f.above = [tok('P1', 91, 1, Date.now()), tok('P2', 90.5, 1, Date.now())];
    await engine.tick();
    expect(pf.holds('P1')).toBe(true);
    expect(pf.holds('P2')).toBe(false); // its own cap of 1
    pf.sell('MAIN', 1_000_000n, 0.12, 'test');
    expect(risk.canOpen(pf).ok).toBe(true); // the open play doesn't count against the main strategy
  });

  it('respects the kill switch and pause, and journals the signals it skipped', async () => {
    const { db, pf, f, engine, controls } = rig();
    controls.pause('test');
    f.above = [tok('PAUSED', 91, 1, Date.now())];
    await engine.tick();
    expect(pf.holds('PAUSED')).toBe(false);
    const d = db.get<{ action: string; data: string }>('SELECT action, data FROM decisions');
    expect(d?.action).toBe('skip');
    expect(JSON.parse(d!.data).entriesClosed).toMatch(/paused/);
  });

  it('sizes entries under the live per-trade cap instead of sending a buy the executor would refuse', async () => {
    const { pf, f, engine } = rig({}, 0.03);
    f.above = [tok('CAPPED', 91, 1, Date.now())];
    await engine.tick();
    expect(pf.get('CAPPED')!.costSol).toBeCloseTo(0.03);
  });

  it('keeps its tested size in a cold meme market, and stands aside when SOL crashes', async () => {
    const cold = rig({}, undefined, { state: 'caution', sizeMult: 0.5, reasons: ['cold launch market'] });
    cold.f.above = [tok('COLD', 91, 1, Date.now())];
    await cold.engine.tick();
    expect(cold.pf.get('COLD')!.costSol).toBeCloseTo(0.1);
    const crash = rig({}, undefined, { state: 'risk-off', sizeMult: 0, reasons: ['SOL -6% in 1h'] });
    crash.f.above = [tok('CRASH', 91, 1, Date.now())];
    await crash.engine.tick();
    expect(crash.pf.holds('CRASH')).toBe(false);
    expect(JSON.parse(crash.db.get<{ data: string }>('SELECT data FROM decisions')!.data).entriesClosed).toMatch(/risk-off/);
  });

  it('keeps managing open plays after it is switched off', async () => {
    const { pf, f, engine, graduation } = rig();
    f.above = [tok('HELD', 91, 1, Date.now())];
    await engine.tick();
    graduation.cfg.enabled = false;
    f.status = new Map([['HELD', { progressPct: 100, graduatedAt: Date.now() - 120_000 }]]);
    await engine.tick();
    expect(pf.holds('HELD')).toBe(false);
  });
});
