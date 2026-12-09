import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import { evaluateGoPlus, goPlusCheck } from '../src/data/goplus.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { Engine } from '../src/engine.js';
import type { Executor } from '../src/execution/executor.js';
import { HARD_LIMITS, LiveExecutor, sellSlippageLadder } from '../src/execution/live.js';
import { History } from '../src/journal/history.js';
import { DailyRecap } from '../src/journal/recap.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import { evaluate } from '../src/safety/index.js';
import { secondOpinion } from '../src/safety/filters.js';
import { openDb } from '../src/store/db.js';
import { MomentumStrategy } from '../src/strategy/momentum.js';
import { goodToken, safetyCfg } from './fixtures.js';

describe('GoPlus second opinion', () => {
  it('flags balance-mutable, closable and "can be switched on later" traps, and malicious authorities', () => {
    expect(evaluateGoPlus({ mintable: { status: '0' }, freezable: { status: '0' }, transfer_fee: {}, transfer_hook: [] }).flags).toEqual([]);
    const bad = evaluateGoPlus({
      balance_mutable_authority: { status: '1', authority: [{ address: 'A' }] },
      closable: { status: '1' },
      transfer_hook_upgradable: { status: '1' },
      default_account_state: '2',
      metadata_mutable: { status: '1', metadata_upgrade_authority: [{ address: 'X', malicious_address: 1 }] },
    });
    expect(bad.flags).toEqual(expect.arrayContaining([
      'an authority can change token balances', 'token can be closed by an authority', 'transfer hook can be added later',
      'new token accounts start frozen', 'an authority or creator address is flagged malicious',
    ]));
    expect(bad.warnings).toEqual(['metadata mutable']);
  });

  it('never throws, and an unindexed token or an outage is not a veto', async () => {
    const down = await goPlusCheck('M', (async () => { throw new Error('HTTP 503'); }) as never);
    expect(down).toMatchObject({ indexed: false, flags: [] });
    const fresh = await goPlusCheck('M', (async () => ({ code: 1, result: {} })) as never);
    expect(fresh.indexed).toBe(false);
    const flagged = await goPlusCheck('M', (async () => ({ code: 1, result: { M: { closable: { status: '1' } } } })) as never);
    expect(flagged).toMatchObject({ indexed: true, flags: ['token can be closed by an authority'] });

    const t = goodToken();
    expect(secondOpinion(t, safetyCfg).pass).toBe(true); // not checked
    expect(secondOpinion({ ...t, security2: down }, safetyCfg)).toMatchObject({ pass: true, severity: 'soft' });
    const v = evaluate({ ...t, security2: flagged }, safetyCfg);
    expect(v.safe).toBe(false);
    expect(v.results.find((r) => r.id === 'second_opinion')).toMatchObject({ pass: false, severity: 'hard' });
  });
});

describe('Live sells under a fast dump', () => {
  it('escalates slippage on a failed swap, capped by the hard limit', async () => {
    expect(sellSlippageLadder(300)).toEqual([300, 600, HARD_LIMITS.maxSellSlippageBps]);
    expect(sellSlippageLadder(2_000)).toEqual([2_000, 3_000]);

    const quotes: number[] = [];
    const jup = { quote: async (_i: string, _o: string, amount: bigint, bps: number) => { quotes.push(bps); return { inAmount: String(amount), outAmount: '1', routePlan: [] }; } };
    const ex = new LiveExecutor(jup as never, {} as never, { address: 'ME' } as never,
      { maxTradeSol: 0.05, maxDailySpendSol: 0.1, priorityFeeMaxLamports: 1, slippageBps: 300 }, () => 0);
    const anyEx = ex as unknown as { tokenBalance: () => Promise<bigint>; execute: () => Promise<unknown> };
    anyEx.tokenBalance = async () => 1000n;
    let calls = 0;
    anyEx.execute = async () => {
      if (++calls < 3) throw new Error('swap abc failed on-chain: {"InstructionError":[3,{"Custom":6001}]}');
      return { signature: 'sig', meta: { err: null, fee: 5000, preBalances: [1e9], postBalances: [1.05e9] } };
    };
    const fill = await ex.sell('M', 1000n);
    expect(quotes).toEqual([300, 600, 3_000]);
    expect(fill.solReceived).toBeCloseTo(0.05);
    expect(fill.route).toMatch(/retry 2, 30% slippage/);

    // An unknown outcome is never retried (the first swap may have landed).
    quotes.length = 0;
    anyEx.execute = async () => { throw new Error('swap x not confirmed within 75s - outcome unknown, will reconcile'); };
    await expect(ex.sell('M', 1000n)).rejects.toThrow(/outcome unknown/);
    expect(quotes).toEqual([300]);
  });
});

describe('Daily recap', () => {
  it('sends once per day in the chosen UTC hour, with equity change and trades', () => {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const history = new History(db);
    const sent: { title: string; body: string }[] = [];
    const recap = new DailyRecap(db, { portfolio: pf, history }, (title, body) => sent.push({ title, body }));
    const at = Date.UTC(2026, 11, 5, 13, 10);
    history.recordEquity('paper', { equitySol: 4.8, cashSol: 4.8, exposureSol: 0, solUsd: 100 }, at - 86_400_000, true);
    pf.open({ mint: 'W', symbol: 'WIN', tokensRaw: 100n, costSol: 0.1, at: at - 3_600_000 } as never);
    pf.sell('W', 100n, 0.15, 'take profit', { at: at - 1_800_000 });

    expect(recap.maybeSend(at - 3_600_000)).toBe(false); // 12:10 UTC: not the hour
    expect(recap.maybeSend(at)).toBe(true);
    expect(recap.maybeSend(at + 60_000)).toBe(false); // already sent today
    expect(sent[0]!.title).toBe('Daily recap (paper)');
    expect(sent[0]!.body).toMatch(/Equity 5\.050 SOL, \+0\.2500 SOL \(\+5\.2%\) in 24h/);
    expect(sent[0]!.body).toMatch(/1 trade, 1 won, realised \+0\.0500 SOL\. Best: WIN \+50%/);

    expect(recap.setConfig({ hourUtc: 7, enabled: false })).toEqual({ hourUtc: 7, enabled: false });
    expect(() => recap.setConfig({ hourUtc: 24 })).toThrow(/0 to 23/);
    expect(recap.maybeSend(Date.UTC(2026, 11, 6, 7, 5))).toBe(false); // disabled
  });
});

describe('Engine hung-tick recovery', () => {
  it('starts a fresh tick when one has hung for 5+ minutes, and alerts', async () => {
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal' });
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    let hang = true;
    const ex: Executor = {
      kind: 'paper',
      buy: async () => { throw new Error('no'); },
      sell: async () => ({ solReceived: 0.1, route: 'x' }),
      valueOf: async () => (hang ? new Promise<number>(() => {}) : 0.1),
    };
    const alerts: string[] = [];
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 10, maxChecks: 5 });
    const engine = new Engine({
      cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy: new MomentumStrategy(),
      hub: new DiscoveryHub([], watchlist), controls, fetchPairs: async () => new Map(), alert: (_l, t) => alerts.push(t),
    });
    pf.open({ mint: 'TOK', symbol: 'TOK', tokensRaw: 1000n, costSol: 0.1 });
    void engine.tick(); // hangs forever on valueOf
    await new Promise((r) => setTimeout(r, 5));
    await engine.tick();
    expect(engine.status().ticks).toBe(1); // skipped: still within the grace period

    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60_000;
    try {
      hang = false;
      await engine.tick();
    } finally { Date.now = realNow; }
    expect(engine.status()).toMatchObject({ ticks: 2, stuckTicks: 1 });
    expect(alerts.some((a) => /hung/.test(a))).toBe(true);
  });
});

describe('Daily recap and the strategy lab', () => {
  it('mentions a lab suggestion, and never fails because of the lab', () => {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const history = new History(db);
    const ok = new DailyRecap(db, { portfolio: pf, history, lab: () => ({ suggested: { test: { avgRet: 0.123 } } }) }, () => {});
    expect(ok.build().body).toMatch(/Strategy lab found better exit settings \(\+12\.3% per trade/);
    const broken = new DailyRecap(db, { portfolio: pf, history, lab: () => { throw new Error('boom'); } }, () => {});
    expect(broken.build().body).not.toMatch(/Strategy lab/);
  });
});
