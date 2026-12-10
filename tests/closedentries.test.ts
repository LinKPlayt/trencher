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
});
