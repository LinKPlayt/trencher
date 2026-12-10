import { describe, expect, it, vi } from 'vitest';
import type { ScreenResult } from '../src/safety/screener.js';
import { goodToken } from './fixtures.js';

// The full screening calls RugCheck, Jupiter and RPC: replace it with a token that passes every filter.
vi.mock('../src/safety/screener.js', async (orig) => {
  const actual = await orig<typeof import('../src/safety/screener.js')>();
  return {
    ...actual,
    screenToken: async (mint: string): Promise<ScreenResult> => {
      const s = { ...goodToken(), mint, symbol: mint, fetchedAt: Date.now() };
      return { snapshot: s, verdict: { mint, safe: true, score: 100, results: [] } };
    },
  };
});

const { loadConfig } = await import('../src/config.js');
const { Controls } = await import('../src/control/controls.js');
const { DiscoveryHub } = await import('../src/discovery/hub.js');
const { Watchlist } = await import('../src/discovery/watchlist.js');
const { Engine } = await import('../src/engine.js');
const { Journal } = await import('../src/journal/journal.js');
const { Portfolio } = await import('../src/portfolio/portfolio.js');
const { RiskManager } = await import('../src/risk/riskManager.js');
const { openDb } = await import('../src/store/db.js');
const { MomentumStrategy } = await import('../src/strategy/momentum.js');

describe('entries closed: the strategy is still asked, nothing is bought', () => {
  it('journals a "would buy" decision with the reason entries were closed', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', MAX_OPEN_POSITIONS: '1' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const hub = new DiscoveryHub([], watchlist);
    const t = goodToken();
    const fetchPairs = async (mints: string[]) => new Map(mints.map((m) => [m, [{
      chainId: 'solana', dexId: 'pumpswap', pairAddress: 'P', baseToken: { address: m, symbol: m, name: m }, quoteToken: { symbol: 'SOL' },
      priceUsd: '1', liquidity: { usd: 50_000 }, pairCreatedAt: t.market!.pairCreatedAt, volume: { h1: 40_000 }, txns: { h1: { buys: 300, sells: 200 } },
      priceChange: { m5: 2, h1: 25 },
    } as never]]));
    const buys: string[] = [];
    const executor = { kind: 'paper' as const, buy: async (m: string) => { buys.push(m); return { tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }; }, sell: async () => ({ solReceived: 0, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub, controls, journal: new Journal(db), fetchPairs });
    pf.open({ mint: 'HELD', symbol: 'HELD', tokensRaw: 1000n, costSol: 0.1 }); // the only slot is taken
    watchlist.ingest({ mint: 'NEWTOKEN', kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: Date.now() });
    await engine.tick();
    expect(buys).toEqual([]);
    const d = db.get<{ action: string; data: string }>("SELECT action, data FROM decisions WHERE mint = 'NEWTOKEN'");
    expect(d?.action).toBe('buy');
    expect(JSON.parse(d!.data).entriesClosed).toBe('max open positions reached');
  });

  it('never screens or re-buys a token sold at a loss, even after the watchlist forgot it', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const hub = new DiscoveryHub([], watchlist);
    const t = goodToken();
    let batched: string[] = [];
    const fetchPairs = async (mints: string[]) => { batched = mints; return new Map(mints.map((m) => [m, [{
      chainId: 'solana', dexId: 'pumpswap', pairAddress: 'P', baseToken: { address: m, symbol: m, name: m }, quoteToken: { symbol: 'SOL' },
      priceUsd: '1', liquidity: { usd: 50_000 }, pairCreatedAt: t.market!.pairCreatedAt, volume: { h1: 40_000 }, txns: { h1: { buys: 300, sells: 200 } },
      priceChange: { m5: 2, h1: 25 },
    } as never]])); };
    const buys: string[] = [];
    const executor = { kind: 'paper' as const, buy: async (m: string) => { buys.push(m); return { tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }; }, sell: async () => ({ solReceived: 0, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub, controls, journal: new Journal(db), fetchPairs });
    // An earlier trade in LOSER lost money; WINNER made money an hour ago (still in its re-entry cooldown).
    pf.open({ mint: 'LOSER', symbol: 'LOSER', tokensRaw: 1000n, costSol: 0.1 });
    pf.close('LOSER', 0.05, 'stop loss');
    pf.open({ mint: 'WINNER', symbol: 'WINNER', tokensRaw: 1000n, costSol: 0.1 });
    pf.close('WINNER', 0.2, 'take profit', { at: Date.now() - 3_600_000 });
    // Rediscovered as brand-new watchlist entries (the old ones were evicted).
    for (const mint of ['LOSER', 'WINNER']) watchlist.ingest({ mint, kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: Date.now() });
    await engine.tick();
    expect(batched).toEqual([]);
    expect(buys).toEqual([]);
    expect(watchlist.get('LOSER')?.state).toBe('dropped');
    expect(watchlist.get('WINNER')?.state).toBe('queued');
    expect(watchlist.get('WINNER')!.nextCheckAt).toBeGreaterThan(Date.now() + 20 * 60_000);
  });

  it('drops a drained pool for good, but keeps watching a young or merely thin one', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', MIN_LIQUIDITY_USD: '10000', MIN_TOKEN_AGE_MINUTES: '90' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const hub = new DiscoveryHub([], watchlist);
    const now = Date.now();
    const pools: Record<string, { liq: number; created: number }> = {
      DRAINED: { liq: 1_200, created: now - 3 * 3_600_000 }, // 3h old, $1.2k: dead
      THIN: { liq: 6_000, created: now - 3 * 3_600_000 }, // under the minimum but not drained: retry later
      YOUNG: { liq: 1_200, created: now - 20 * 60_000 }, // tiny but only 20 minutes old: not judged yet
    };
    const fetchPairs = async (mints: string[]) => new Map(mints.map((m) => [m, [{
      chainId: 'solana', dexId: 'pumpswap', pairAddress: 'P', baseToken: { address: m, symbol: m, name: m }, quoteToken: { symbol: 'SOL' },
      priceUsd: '1', liquidity: { usd: pools[m]!.liq }, pairCreatedAt: pools[m]!.created, volume: { h1: 4_000 }, txns: { h1: { buys: 30, sells: 20 } },
      priceChange: { m5: 0, h1: -40 },
    } as never]]));
    const executor = { kind: 'paper' as const, buy: async () => ({ tokenAmountRaw: 1n, solSpent: 0.1, route: 'x' }), sell: async () => ({ solReceived: 0, route: 'x' }), valueOf: async () => 0.1 };
    const engine = new Engine({ cfg, jup: {} as never, executor, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(), hub, controls, journal: new Journal(db), fetchPairs });
    for (const mint of Object.keys(pools)) watchlist.ingest({ mint, kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: now });
    await engine.tick();
    expect(watchlist.get('DRAINED')?.state).toBe('dropped');
    expect(watchlist.get('DRAINED')?.lastReason).toMatch(/dead pool/);
    expect(watchlist.get('THIN')?.state).toBe('queued');
    expect(watchlist.get('YOUNG')?.state).toBe('queued');
  });
});
