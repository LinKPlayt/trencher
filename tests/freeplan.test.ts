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
