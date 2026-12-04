import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import type { DsPair } from '../src/data/dexscreener.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { Engine } from '../src/engine.js';
import type { Executor } from '../src/execution/executor.js';
import { Journal } from '../src/journal/journal.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import type { ScreenResult } from '../src/safety/screener.js';
import { openDb } from '../src/store/db.js';
import { AiStrategy } from '../src/strategy/ai.js';
import { MomentumStrategy } from '../src/strategy/momentum.js';
import { goodToken } from './fixtures.js';

const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', LIVE_TRADING_ACK: 'nope' });

/** Paper-like executor whose price we control: value = tokens * price. */
class FakeExecutor implements Executor {
  readonly kind = 'paper' as const;
  price = 1e-7; // SOL per raw token
  sells: bigint[] = [];
  async buy(_mint: string, sizeSol: number) { return { tokenAmountRaw: BigInt(Math.round(sizeSol / this.price)), solSpent: sizeSol, route: 'fake' }; }
  async sell(_mint: string, amount: bigint) { this.sells.push(amount); return { solReceived: Number(amount) * this.price, route: 'fake' }; }
  async valueOf(_mint: string, amount: bigint) { return Number(amount) * this.price; }
}

function rig(liquidity = 50_000) {
  const db = openDb(':memory:');
  const pf = new Portfolio(db, 'paper', 5);
  const controls = new Controls(db);
  const ex = new FakeExecutor();
  const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
  const hub = new DiscoveryHub([], watchlist);
  const market = { liquidity };
  const fetchPairs = async (mints: string[]) => new Map<string, DsPair[]>(mints.map((m) => [m, [{
    chainId: 'solana', dexId: 'pumpswap', pairAddress: 'P', baseToken: { address: m, symbol: m, name: m }, quoteToken: { symbol: 'SOL' },
    priceUsd: '1', liquidity: { usd: market.liquidity },
  } as unknown as DsPair]]));
  const engine = new Engine({
    cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(),
    hub, controls, journal: new Journal(db), fetchPairs,
  });
  pf.open({ mint: 'TOK', symbol: 'TOK', tokensRaw: 1_000_000n, costSol: 0.1, state: { entryLiquidityUsd: 50_000 } });
  return { db, pf, ex, engine, hub, controls, market };
}

describe('Engine position management', () => {
  it('takes partial profits, moves the stop to break-even, then exits on it', async () => {
    const { pf, ex, engine } = rig();
    ex.price = 1.6e-7; // +60%
    await engine.tick();
    let p = pf.get('TOK')!;
    expect(p.tokensHeld).toBe('500000');
    expect(p.state).toMatchObject({ tpFilled: 1, breakeven: true });
    expect(pf.cashSol).toBeCloseTo(4.9 + 0.08);

    ex.price = 0.99e-7; // back below entry
    await engine.tick();
    expect(pf.holds('TOK')).toBe(false);
    const t = pf.closedTrades()[0]!;
    expect(t.reason).toMatch(/break-even stop/);
    expect(t.pnlSol).toBeGreaterThan(0); // the first take-profit locked in a winner
  });

  it('exits immediately on a rug-feed alert for a held token', async () => {
    const { pf, hub } = rig();
    hub.ingestRug({ mint: 'TOK', ruggedAt: Date.now(), manyRugged: false, source: 'rugcheck-feed' });
    await new Promise((r) => setTimeout(r, 10));
    expect(pf.holds('TOK')).toBe(false);
    expect(pf.closedTrades()[0]!.reason).toMatch(/rug detected/);
  });

  it('exits when liquidity is pulled, even if price looks fine', async () => {
    const { pf, engine, market } = rig();
    market.liquidity = 10_000;
    await engine.tick();
    expect(pf.closedTrades()[0]!.reason).toMatch(/liquidity dropped 80%/);
  });

  it('kill switch exits everything on the next tick', async () => {
    const { pf, engine, controls } = rig();
    controls.kill('test');
    await engine.tick();
    expect(pf.holds('TOK')).toBe(false);
    expect(engine.status().gate.ok).toBe(false);
  });
});

describe('AiStrategy', () => {
  const candidate = (mint: string): ScreenResult => ({
    snapshot: { ...goodToken(), mint, symbol: mint },
    verdict: { mint, safe: true, score: 85, results: [] },
  });

  const fakeClient = (impl: () => unknown) =>
    ({ beta: { messages: { parse: async () => impl() } } }) as unknown as Anthropic;

  it('maps structured decisions, enforces the conviction floor and ignores unknown mints', async () => {
    const s = new AiStrategy({ model: 'm', minConviction: 0.6, maxCallsPerHour: 10, client: fakeClient(() => ({
      stop_reason: 'end_turn', model: 'm', usage: { input_tokens: 1, output_tokens: 1 },
      parsed_output: { decisions: [
        { mint: 'A', action: 'buy', conviction: 0.8, rationale: 'strong', risks: [] },
        { mint: 'B', action: 'buy', conviction: 0.4, rationale: 'meh', risks: [] },
        { mint: 'HALLUCINATED', action: 'buy', conviction: 1, rationale: 'x', risks: [] },
      ] },
    })) });
    const out = await s.decide([candidate('A'), candidate('B'), candidate('C')], { slots: 3, now: Date.now(), recentTrades: [] });
    const by = Object.fromEntries(out.map((d) => [d.mint, d]));
    expect(by.A).toMatchObject({ action: 'buy', conviction: 0.8 });
    expect(by.B).toMatchObject({ action: 'skip' }); // below AI_MIN_CONVICTION
    expect(by.C).toMatchObject({ action: 'skip', rationale: 'not addressed by model' });
    expect(by.HALLUCINATED).toBeUndefined();
  });

  it('falls back to the momentum strategy on errors, refusals and when over budget', async () => {
    const failing = new AiStrategy({ model: 'm', minConviction: 0.6, maxCallsPerHour: 10, client: fakeClient(() => { throw new Error('boom'); }) });
    const out = await failing.decide([candidate('A')], { slots: 1, now: Date.now(), recentTrades: [] });
    expect(out[0]!.data).toMatchObject({ fallback: expect.stringContaining('boom') });

    const refusing = new AiStrategy({ model: 'm', minConviction: 0.6, maxCallsPerHour: 10, client: fakeClient(() => ({ stop_reason: 'refusal', stop_details: { category: 'cyber' } })) });
    expect((await refusing.decide([candidate('A')], { slots: 1, now: Date.now(), recentTrades: [] }))[0]!.data).toMatchObject({ fallback: expect.stringContaining('refused') });

    const budget = new AiStrategy({ model: 'm', minConviction: 0.6, maxCallsPerHour: 0, client: fakeClient(() => { throw new Error('should not be called'); }) });
    expect((await budget.decide([candidate('A')], { slots: 1, now: Date.now(), recentTrades: [] }))[0]!.data).toMatchObject({ fallback: 'call budget reached' });
  });
});
