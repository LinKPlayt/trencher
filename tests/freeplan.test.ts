import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import type { DsPair } from '../src/data/dexscreener.js';
import { CreatorRegistry } from '../src/discovery/creators.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { Engine } from '../src/engine.js';
import type { Executor } from '../src/execution/executor.js';
import { addLogSink } from '../src/logger.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import { openDb } from '../src/store/db.js';
import { WatchlistStore } from '../src/store/watchlistStore.js';
import { MomentumStrategy } from '../src/strategy/momentum.js';
import { countingFetch, UsageMeter } from '../src/usage.js';

describe('UsageMeter', () => {
  it('enforces a per-run request budget and counts a cut-short run once', () => {
    const m = new UsageMeter(10);
    m.beginRun();
    for (let i = 0; i < 8; i++) m.subrequest();
    expect(m.canSpend(2)).toBe(true);
    expect(m.canSpend(3)).toBe(false);
    expect(m.canSpend(5)).toBe(false);
    expect(m.snapshot().today).toMatchObject({ subrequests: 8, maxPerRun: 8, budgetStops: 1, alarms: 1 });
    m.beginRun();
    expect(m.remaining).toBe(10);
  });

  it('counts through a wrapped fetch, rolls over at midnight UTC and projects a full day', async () => {
    let now = Date.UTC(2026, 0, 1, 23, 0);
    const m = new UsageMeter(40, () => now);
    const f = countingFetch((async () => new Response('ok')) as unknown as typeof fetch, () => m);
    await f('https://x.example');
    m.rows(100, 10);
    expect(m.projected()).toBeNull(); // too early to project
    now += 30 * 60_000; // 23:30, half an hour of counting
    expect(m.projected()).toMatchObject({ rowsWritten: 480, rowsRead: 4800 });
    now += 60 * 60_000; // past midnight
    m.rows(1, 1);
    const s = m.snapshot();
    expect(s.today).toMatchObject({ day: '2026-01-02', rowsWritten: 1, subrequests: 0 });
    expect(s.previous).toMatchObject({ day: '2026-01-01', rowsWritten: 10, subrequests: 1 });
  });

  it('restores today\'s totals after a restart, but not yesterday\'s', () => {
    const today = new UsageMeter(40).snapshot().today;
    const restored = new UsageMeter(40, Date.now, { today: { ...today, rowsWritten: 500 } });
    expect(restored.snapshot().today.rowsWritten).toBe(500);
    const stale = new UsageMeter(40, Date.now, { today: { ...today, day: '2000-01-01', rowsWritten: 500 } });
    expect(stale.snapshot().today.rowsWritten).toBe(0);
    expect(stale.previous?.rowsWritten).toBe(500);
  });
});

describe('lean storage (Workers Free: 100k rows written a day)', () => {
  it('keeps bonding-curve tokens out of the database', () => {
    const db = openDb(':memory:');
    const wl = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    wl.ingest({ mint: 'CURVE', kind: 'launch', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    wl.ingest({ mint: 'GRAD', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    new WatchlistStore(db, true).flush(wl);
    expect(db.all<{ mint: string }>('SELECT mint FROM watchlist').map((r) => r.mint)).toEqual(['GRAD']);
    // Without lean storage both are kept.
    wl.ingest({ mint: 'CURVE2', kind: 'launch', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    new WatchlistStore(db, false).flush(wl);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM watchlist')!.n).toBe(2);
  });

  it('writes a feed rug only when it is new information about something the bot has seen', () => {
    const db = openDb(':memory:');
    const reg = new CreatorRegistry(db);
    const seen = new Set(['WATCHED']);
    reg.persistRug = (r) => seen.has(r.mint);
    reg.recordLaunch('DEV', 'OLD', Date.now());
    const rug = (mint: string, creator?: string) => ({ mint, creator, ruggedAt: Date.now(), manyRugged: false, source: 'rugcheck-feed' as const });
    reg.recordRug(rug('STRANGER'));          // unknown token and creator: memory only
    reg.recordRug(rug('WATCHED'));           // on our watchlist: stored
    reg.recordRug(rug('NEW', 'DEV'));        // a creator we saw launch: stored
    reg.recordRug(rug('WATCHED'));           // repeat with nothing new: no write
    expect(db.all<{ mint: string }>('SELECT mint FROM rugs ORDER BY mint').map((r) => r.mint)).toEqual(['NEW', 'WATCHED']);
    expect(reg.isRugged('STRANGER')).toBeTruthy(); // still known in memory
  });
});

class SlowExecutor implements Executor {
  readonly kind = 'paper' as const;
  release?: () => void;
  async buy() { return { tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }; }
  async sell(_m: string, amount: bigint) { return { solReceived: Number(amount) * 1e-7, route: 'x' }; }
  valueOf(_m: string, amount: bigint) { return new Promise<number>((res) => { this.release = () => res(Number(amount) * 1e-7); }); }
}

describe('Engine on a request budget', () => {
  const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
  function rig(budget: number) {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    watchlist.ingest({ mint: 'NEWTOKEN', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    const hub = new DiscoveryHub([], watchlist);
    const calls: string[][] = [];
    const fetchPairs = async (mints: string[]) => { calls.push(mints); return new Map<string, DsPair[]>(); };
    const usage = new UsageMeter(budget);
    const ex = new SlowExecutor();
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub, controls, fetchPairs, usage });
    return { pf, hub, ex, engine, calls, usage };
  }

  it('skips new screening when the run\'s budget is nearly spent, but still manages positions', async () => {
    const { pf, ex, engine, calls, usage } = rig(6);
    pf.open({ mint: 'HELD', symbol: 'HELD', tokensRaw: 1_000_000n, costSol: 0.1 });
    usage.beginRun();
    const t = engine.tick();
    await new Promise((r) => setTimeout(r, 0));
    ex.release!();
    await t;
    expect(calls).toEqual([['HELD']]); // positions were priced; the due token was not pre-screened
    expect(usage.snapshot().today.budgetStops).toBe(1);

    const roomy = rig(200);
    roomy.usage.beginRun();
    await roomy.engine.tick();
    expect(roomy.calls).toEqual([['NEWTOKEN']]);
  });

  it('does not crash when a rug alert sells a position while it is being valued', async () => {
    const { pf, hub, ex, engine } = rig(200);
    pf.open({ mint: 'TOK', symbol: 'TOK', tokensRaw: 1_000_000n, costSol: 0.1 });
    const warnings: string[] = [];
    const off = addLogSink((r) => { if (r.level === 'warn' && /could not value/.test(r.msg)) warnings.push(r.msg); });
    const t = engine.tick();
    await new Promise((r) => setTimeout(r, 0)); // engine is now waiting for the valuation
    hub.ingestRug({ mint: 'TOK', ruggedAt: Date.now(), manyRugged: false, source: 'rugcheck-feed' });
    await new Promise((r) => setTimeout(r, 0)); // the emergency exit runs
    ex.release!();
    await t;
    off?.();
    expect(pf.holds('TOK')).toBe(false);
    expect(warnings).toEqual([]);
  });
});

describe('fast position loop', () => {
  it('checks only positions between full cycles while holding, and asks to run sooner', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', POSITION_CHECK_SECONDS: '7' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    watchlist.ingest({ mint: 'NEWTOKEN', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    const calls: string[][] = [];
    const fetchPairs = async (mints: string[]) => { calls.push(mints); return new Map<string, DsPair[]>(); };
    const ex = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }), sell: async () => ({ solReceived: 0.1, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub: new DiscoveryHub([], watchlist), controls, fetchPairs });
    expect(engine.nextDelayMs()).toBe(15_000); // nothing held: normal pace
    pf.open({ mint: 'HELD', symbol: 'HELD', tokensRaw: 1_000_000n, costSol: 0.1 });
    expect(engine.nextDelayMs()).toBe(7_000);
    await engine.tick(); // full cycle: positions, then the due token
    expect(calls).toEqual([['HELD'], ['NEWTOKEN']]);
    await engine.tick(); // seconds later: positions only
    expect(calls).toEqual([['HELD'], ['NEWTOKEN'], ['HELD']]);
    expect(engine.status()).toMatchObject({ ticks: 1, positionChecks: 1 });
  });

  it('throttles routine position writes but always saves a new peak', () => {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    pf.open({ mint: 'M', symbol: 'M', tokensRaw: 1_000_000n, costSol: 0.1 });
    const saved = () => db.get<{ last_value_sol: number; peak_multiple: number }>('SELECT last_value_sol, peak_multiple FROM positions')!;
    const t = Date.now();
    pf.mark('M', 0.12, t);            // new peak: saved
    expect(saved().peak_multiple).toBeCloseTo(1.2);
    pf.mark('M', 0.11, t + 5_000);    // lower, seconds later: memory only
    expect(saved().last_value_sol).toBeCloseTo(0.12);
    expect(pf.get('M')!.lastValueSol).toBeCloseTo(0.11);
    pf.mark('M', 0.13, t + 6_000);    // new peak: saved at once
    expect(saved().peak_multiple).toBeCloseTo(1.3);
    pf.mark('M', 0.1, t + 70_000);    // a minute later: saved
    expect(saved().last_value_sol).toBeCloseTo(0.1);
  });
});

describe('lean storage, round 2', () => {
  it('keeps live-observed launches in memory but still stores RugCheck creator history', () => {
    const db = openDb(':memory:');
    const reg = new CreatorRegistry(db);
    reg.persistObservedLaunches = false;
    reg.recordLaunch('DEV', 'A', Date.now());
    reg.recordLaunch('DEV', 'B', Date.now());
    reg.recordHistory('DEV', [{ mint: 'OLD', createdAt: Date.now() - 3_600_000 }]);
    expect(db.all<{ mint: string }>('SELECT mint FROM creator_launches').map((r) => r.mint)).toEqual(['OLD']);
    expect(reg.launchesLast24h('DEV')).toBe(3); // the serial-launcher check still sees all three
    expect(reg.profile('DEV').knownLaunches).toBe(3);
  });

  it('batches watchlist writes: re-checks within the window are written once', () => {
    const db = openDb(':memory:');
    const wl = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const store = new WatchlistStore(db, true, 120_000);
    const t = Date.now();
    wl.ingest({ mint: 'G', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: t, eventAt: t });
    expect(store.flush(wl, t)).toBe(1);
    wl.recordCheck('G', [{ id: 'min_holders', pass: false, severity: 'hard', reason: '' }], t + 1000);
    expect(store.flush(wl, t + 1000)).toBe(0);            // inside the window: kept dirty
    expect(store.flush(wl, t + 121_000)).toBe(1);         // written after it
    expect(store.flush(wl, t + 121_500, true)).toBe(0);   // forced, nothing pending
  });
});

describe('screening while entries are closed', () => {
  async function run(setup: (c: Controls) => void) {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    setup(controls);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    watchlist.ingest({ mint: 'NEWTOKEN', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
    const calls: string[][] = [];
    const fetchPairs = async (mints: string[]) => { calls.push(mints); return new Map<string, DsPair[]>(); };
    const ex = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }), sell: async () => ({ solReceived: 0.1, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub: new DiscoveryHub([], watchlist), controls, fetchPairs });
    await engine.tick();
    return calls;
  }
  it('keeps checking tokens (for the journal and the learner) while paused, but not under the kill switch', async () => {
    expect(await run((c) => c.pause('test'))).toEqual([['NEWTOKEN']]);
    expect(await run((c) => c.kill('test'))).toEqual([]);
  });
});

describe('rugged position whose sell keeps failing', () => {
  it('alerts once, then writes the position off instead of retrying forever', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', POSITION_CHECK_SECONDS: '7' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const hub = new DiscoveryHub([], watchlist);
    // DexScreener still shows the drained pool with some liquidity: the old rule (no pool) never wrote it off.
    const fetchPairs = async (mints: string[]) => new Map<string, DsPair[]>(mints.map((m) => [m, [{
      chainId: 'solana', dexId: 'raydium', pairAddress: 'P', baseToken: { address: m, symbol: 'RUG', name: 'RUG' },
      quoteToken: { address: 'So11111111111111111111111111111111111111112', symbol: 'SOL' }, priceUsd: '0.0000001',
      liquidity: { usd: 900 }, pairCreatedAt: Date.now() - 3_600_000,
    } as unknown as DsPair]]));
    let sells = 0;
    const ex = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }),
      sell: async () => { sells++; throw new Error('no route'); }, valueOf: async () => 0.0001 };
    const alerts: string[] = [];
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls),
      strategy: new MomentumStrategy(), hub, controls, fetchPairs, alert: (l, t) => alerts.push(`${l}: ${t}`) });
    pf.open({ mint: 'RUGGED', symbol: 'RUG', tokensRaw: 1_000_000n, costSol: 0.1 });
    hub.creators.recordRug({ mint: 'RUGGED', at: Date.now() } as never);
    for (let i = 0; i < 25 && pf.holds('RUGGED'); i++) await engine.tick();
    expect(pf.holds('RUGGED')).toBe(false);
    expect(sells).toBe(20);
    expect(alerts.filter((a) => a.includes('Emergency sell FAILED'))).toHaveLength(1);
    expect(alerts.some((a) => /WRITE-OFF RUG: rugged, no sell route/.test(a))).toBe(true);
  });
});

describe('journal growth', () => {
  it('indexes outcomes by time (the regime check runs every minute) and keeps 30 days', async () => {
    const { Journal } = await import('../src/journal/journal.js');
    const db = openDb(':memory:');
    const plan = db.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT p60, rugged, done FROM outcomes WHERE first_at >= ?', 0);
    expect(plan.map((r) => r.detail).join(' ')).toMatch(/outcomes_first/);
    const now = Date.now(), old = now - 31 * 86_400_000;
    for (const [m, at] of [['OLD', old], ['NEW', now]] as const) {
      db.run(`INSERT INTO screenings (mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails) VALUES (?, ?, ?, 'x', NULL, 1, 80, '', '')`, m, at, m);
      db.run(`INSERT INTO outcomes (mint, first_at, verdict, reasons, price0, next_at, done) VALUES (?, ?, 'pass', '', 1, 0, 1)`, m, at);
      db.run(`INSERT INTO decisions (mint, at, strategy, action) VALUES (?, ?, 'x', 'skip')`, m, at);
    }
    new Journal(db).prune(now);
    for (const t of ['screenings', 'outcomes', 'decisions']) {
      expect(db.all<{ mint: string }>(`SELECT mint FROM ${t}`).map((r) => r.mint)).toEqual(['NEW']);
    }
  });
});

describe('position that cannot be priced but still has a pool', () => {
  it('is sold at market once it is past its max hold, instead of sitting forever', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', MAX_HOLD_MINUTES: '30' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const fetchPairs = async (mints: string[]) => new Map<string, DsPair[]>(mints.map((m) => [m, [{
      chainId: 'solana', dexId: 'raydium', pairAddress: 'P', baseToken: { address: m, symbol: 'X', name: 'X' },
      quoteToken: { address: 'So11111111111111111111111111111111111111112', symbol: 'SOL' }, priceUsd: '0.001',
      liquidity: { usd: 40_000 }, pairCreatedAt: Date.now() - 3_600_000,
    } as unknown as DsPair]]));
    const ex = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }),
      sell: async () => ({ solReceived: 0.06, route: 'x' }), valueOf: async (): Promise<number> => { throw new Error('quote timeout'); } };
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls),
      strategy: new MomentumStrategy(), hub: new DiscoveryHub([], watchlist), controls, fetchPairs });
    pf.open({ mint: 'STUCK', symbol: 'X', tokensRaw: 1_000_000n, costSol: 0.1, openedAt: Date.now() - 45 * 60_000 });
    for (let i = 0; i < 9; i++) await engine.tick();
    expect(pf.holds('STUCK')).toBe(true); // a short outage doesn't trigger a blind sell
    await engine.tick();
    expect(pf.holds('STUCK')).toBe(false);
    expect(pf.closedTrades(1)[0]!.reason).toMatch(/no price for 10 checks/);
  });
});

describe('data feed outages', () => {
  it('alerts once when discovery goes quiet or the rug feed drops, and once when each recovers', () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const src = { connected: true, lastEventAt: Date.now() };
    const source = { id: 'pumpportal' as const, start: () => {}, stop: () => {}, stats: () => ({ connected: src.connected, events: 1, reconnects: 0, lastEventAt: src.lastEventAt }) };
    const hub = new DiscoveryHub([source], watchlist);
    let rugUp = true;
    (hub as unknown as { stats: () => unknown }).stats = () => ({ sources: { pumpportal: source.stats() }, rugFeed: { connected: rugUp, events: 0, reconnects: 0 } });
    const alerts: string[] = [];
    const engine = new Engine({ cfg, jup: {} as never, executor: {} as Executor, portfolio: pf, risk: new RiskManager(cfg.risk, controls),
      strategy: new MomentumStrategy(), hub, controls, fetchPairs: async () => new Map(), alert: (_l, t) => alerts.push(t) });
    const t0 = Date.now();
    engine.watchFeeds(t0);
    expect(alerts).toEqual([]);
    // Rug feed drops: nothing for 9 minutes, then one alert, never repeated.
    rugUp = false;
    engine.watchFeeds(t0 + 60_000);
    engine.watchFeeds(t0 + 9 * 60_000);
    expect(alerts).toEqual([]);
    engine.watchFeeds(t0 + 11 * 60_000);
    engine.watchFeeds(t0 + 12 * 60_000);
    expect(alerts.filter((a) => /rug feed down/i.test(a))).toHaveLength(1);
    rugUp = true;
    engine.watchFeeds(t0 + 13 * 60_000);
    expect(alerts.at(-1)).toMatch(/Rug feed reconnected/);
    // Discovery goes quiet: no events for 20+ minutes.
    src.lastEventAt = t0;
    engine.watchFeeds(t0 + 25 * 60_000);
    expect(alerts.at(-1)).toMatch(/No new tokens/);
    src.lastEventAt = t0 + 26 * 60_000;
    engine.watchFeeds(t0 + 26 * 60_000);
    expect(alerts.at(-1)).toMatch(/discovery is working again/);
    expect(alerts).toHaveLength(4);
  });
});

describe('data feed outages at startup', () => {
  it('does not cry wolf while sources are still connecting', () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const source = { id: 'pumpportal' as const, start: () => {}, stop: () => {}, stats: () => ({ connected: false, events: 0, reconnects: 0 }) };
    const alerts: string[] = [];
    const engine = new Engine({ cfg, jup: {} as never, executor: {} as Executor, portfolio: new Portfolio(db, 'paper', 5), risk: new RiskManager(cfg.risk, controls),
      strategy: new MomentumStrategy(), hub: new DiscoveryHub([source], watchlist), controls, fetchPairs: async () => new Map(), alert: (_l, t) => alerts.push(t) });
    engine.watchFeeds(Date.now() + 60_000);
    engine.watchFeeds(Date.now() + 10 * 60_000);
    expect(alerts).toEqual([]);
    engine.watchFeeds(Date.now() + 21 * 60_000); // still nothing after 20 minutes: now it is real
    expect(alerts).toHaveLength(1);
  });
});

describe('re-entry after a sell', () => {
  it('only a token sold at a profit can be bought again; a loser stays dropped', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    for (const m of ['WIN', 'LOSE']) {
      watchlist.ingest({ mint: m, kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: Date.now(), eventAt: Date.now() });
      watchlist.drop(m, 'bought');
    }
    const proceeds: Record<string, number> = { WIN: 0.15, LOSE: 0.07 };
    const ex = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }),
      sell: async (m: string) => ({ solReceived: proceeds[m]!, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls),
      strategy: new MomentumStrategy(), hub: new DiscoveryHub([], watchlist), controls, fetchPairs: async () => new Map() });
    for (const m of ['WIN', 'LOSE']) { pf.open({ mint: m, symbol: m, tokensRaw: 1_000_000n, costSol: 0.1 }); await engine.exit(m, 1, 'test'); }
    expect(watchlist.get('WIN')!.state).toBe('queued');
    expect(watchlist.get('WIN')!.nextCheckAt).toBeGreaterThan(Date.now() + 5 * 3_600_000); // after the cooldown
    expect(watchlist.get('LOSE')).toMatchObject({ state: 'dropped', lastReason: 'sold at a loss' });
  });
});
