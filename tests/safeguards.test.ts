import { describe, expect, it } from 'vitest';
import { Alerter } from '../src/alerts.js';
import { loadConfig } from '../src/config.js';
import { Controls } from '../src/control/controls.js';
import type { DsPair } from '../src/data/dexscreener.js';
import type { JupiterClient } from '../src/data/jupiter.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { Engine } from '../src/engine.js';
import type { Executor } from '../src/execution/executor.js';
import { PaperExecutor } from '../src/execution/paper.js';
import { buildReport } from '../src/journal/report.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import { evaluateMint } from '../src/safety/onchain.js';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/constants.js';
import type { ScreenResult } from '../src/safety/screener.js';
import { openDb } from '../src/store/db.js';
import type { Strategy } from '../src/strategy/strategy.js';
import { goodToken } from './fixtures.js';

const SPL = TOKEN_PROGRAM;
const T22 = TOKEN_2022_PROGRAM;
const mintAcct = (owner: string, info: Record<string, unknown>) => ({ owner, data: { parsed: { type: 'mint', info: { mintAuthority: null, freezeAuthority: null, ...info } } } });

describe('on-chain pre-buy mint check', () => {
  it('passes a clean SPL mint and a harmless Token-2022 mint', () => {
    expect(evaluateMint(mintAcct(SPL, {})).problems).toEqual([]);
    const t22 = mintAcct(T22, { extensions: [
      { extension: 'metadataPointer', state: {} },
      { extension: 'transferHook', state: { programId: null } },
      { extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 0 } } },
    ] });
    expect(evaluateMint(t22)).toEqual({ problems: [], program: 'token-2022' });
  });

  it('refuses live authorities and Token-2022 traps', () => {
    expect(evaluateMint(mintAcct(SPL, { mintAuthority: 'X' })).problems[0]).toMatch(/mint authority/);
    expect(evaluateMint(mintAcct(SPL, { freezeAuthority: 'Y' })).problems[0]).toMatch(/freeze authority/);
    const bad = evaluateMint(mintAcct(T22, { extensions: [
      { extension: 'permanentDelegate', state: { delegate: 'D' } },
      { extension: 'transferHook', state: { programId: 'H' } },
      { extension: 'defaultAccountState', state: { accountState: 'frozen' } },
      { extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 500 } } },
      { extension: 'nonTransferable' },
    ] })).problems;
    expect(bad).toHaveLength(5);
    expect(bad.join()).toMatch(/transfer fee 5.00%/);
  });

  it('refuses missing or non-token accounts', () => {
    expect(evaluateMint(null).problems).toEqual(['mint account not found']);
    expect(evaluateMint({ owner: '11111111111111111111111111111111', data: {} }).problems[0]).toMatch(/not a standard token mint/);
  });
});

describe('PaperExecutor extra slippage', () => {
  const jup = { quote: async (_i: string, _o: string, amount: bigint) => ({ outAmount: String(amount * 1000n), routePlan: [] }) } as unknown as JupiterClient;
  it('fills worse than the quote on both sides', async () => {
    const ex = new PaperExecutor(jup, 300, 2, 0);
    const buy = await ex.buy('M', 1);
    expect(buy.tokenAmountRaw).toBe(980_000_000_000n); // 1e9 lamports * 1000, minus 2%
    const sell = await ex.sell('M', 1_000_000n); // quote: 1e9 lamports = 1 SOL
    expect(sell.solReceived).toBeCloseTo(0.98);
  });

  it('values a position at what selling it would return (same haircut and fee as a sell)', async () => {
    const j = { solValueOf: async () => 1 } as unknown as JupiterClient;
    expect(await new PaperExecutor(j, 300, 2, 0.0005).valueOf('M', 1n)).toBeCloseTo(0.98 - 0.0005);
  });
});

describe('Alerter', () => {
  it('posts to the webhook and Telegram, filters trades at level "important", and never throws', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response('', { status: url.includes('telegram') ? 500 : 204 });
    }) as unknown as typeof fetch;
    const a = new Alerter({ webhookUrl: 'https://hooks.example/x', telegramBotToken: 'T', telegramChatId: '42', level: 'important' }, 'test', 60, fakeFetch);
    a.send('trade', 'BUY X'); // filtered
    a.send('critical', 'kill');
    await a.flush(); // telegram 500 must not throw
    expect(calls.map((c) => c.url)).toEqual(['https://hooks.example/x', 'https://api.telegram.org/botT/sendMessage']);
    expect(calls[0]!.body.content).toMatch(/\[test\] kill/);
    expect(calls[1]!.body.chat_id).toBe('42');
    expect(new Alerter({ level: 'all' }).enabled).toBe(false);
  });
});

describe('Engine safeguards', () => {
  const cfg = loadConfig({ DISCOVERY_SOURCES: 'pumpportal', MIN_TOKEN_AGE_MINUTES: '0', MIN_MINUTES_TO_GRADUATE: '0' });

  function rig(preBuyCheck: (mint: string) => Promise<string[]>) {
    const db = openDb(':memory:');
    const pf = new Portfolio(db, 'paper', 5);
    const controls = new Controls(db);
    const buys: string[] = [];
    const ex: Executor = {
      kind: 'paper',
      buy: async (mint, size) => { buys.push(mint); return { tokenAmountRaw: 1000n, solSpent: size, route: 'fake' }; },
      sell: async () => ({ solReceived: 0, route: 'fake' }),
      valueOf: async () => 0.1,
    };
    const watchlist = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 5 });
    const hub = new DiscoveryHub([], watchlist);
    const alerts: string[] = [];
    const strategy: Strategy = { name: 'always', decide: async (c: ScreenResult[]) => c.map((x) => ({ mint: x.snapshot.mint, symbol: x.snapshot.symbol, action: 'buy' as const, conviction: 1, rationale: 'test' })) };
    const engine = new Engine({
      cfg, jup: {} as never, executor: ex, portfolio: pf, risk: new RiskManager(cfg.risk, controls), strategy, hub, controls,
      fetchPairs: async () => new Map<string, DsPair[]>(), preBuyCheck, alert: (lvl, text) => alerts.push(`${lvl}:${text}`),
    });
    return { engine, pf, buys, alerts, controls, watchlist };
  }

  // Exercise enter() directly: the screening path needs network data.
  const pick = { mint: 'TRAP', symbol: 'TRAP', action: 'buy' as const, conviction: 1, rationale: 'test' };
  const enter = (e: Engine) => (e as unknown as { enter: (p: typeof pick, s: number) => Promise<boolean> }).enter(pick, 0.1);

  it('refuses a buy the on-chain check flags, and fails closed when the check errors', async () => {
    const trap = rig(async () => ['freeze authority active on-chain (X)']);
    expect(await enter(trap.engine)).toBe(false);
    expect(trap.buys).toEqual([]);
    expect(trap.engine.status().preBuyBlocked).toBe(1);

    const down = rig(async () => { throw new Error('rpc down'); });
    expect(await enter(down.engine)).toBe(false);
    expect(down.buys).toEqual([]);

    const ok = rig(async () => []);
    expect(await enter(ok.engine)).toBe(true);
    expect(ok.alerts[0]).toMatch(/^trade:BUY TRAP/);
  });

  it('alerts once when entries stop and once when they resume', async () => {
    const { engine, controls, alerts } = rig(async () => []);
    controls.kill('test');
    await engine.tick();
    await engine.tick();
    controls.reset();
    await engine.tick();
    expect(alerts).toEqual(['critical:New entries stopped: kill switch engaged (test)', 'warn:New entries resumed']);
  });
});

describe('go-live readiness', () => {
  it('is not ready with no history and ready with a broad, profitable, rug-free record', () => {
    const db = openDb(':memory:');
    const now = Date.now();
    expect(buildReport(db, 'paper', now).readiness.ready).toBe(false);

    const pf = new Portfolio(db, 'paper', 100);
    for (let i = 0; i < 45; i++) {
      pf.open({ mint: `M${i}`, symbol: `M${i}`, tokensRaw: 1000n, costSol: 0.1, state: {} });
      pf.sell(`M${i}`, 1000n, i % 2 ? 0.16 : 0.07, 'test');
    }
    // Spread the trades over 10 days.
    db.run("UPDATE positions SET opened_at = ? - (id * 5 * 3600000), closed_at = ? - (id * 5 * 3600000) + 600000", now, now);
    for (let i = 0; i < 40; i++) {
      db.run(`INSERT INTO outcomes (mint, first_at, verdict, reasons, price0, liq0, max_mult, min_mult, rugged, next_at, done)
              VALUES (?, ?, ?, ?, 1, 1, 1.2, 0.8, ?, 0, 1)`, `S${i}`, now - 3600000, i < 35 ? 'pass' : 'reject', i < 35 ? '' : 'mint_authority', i >= 35 ? 1 : 0);
    }
    const r = buildReport(db, 'paper', now);
    const failing = r.readiness.checks.filter((c) => !c.ok).map((c) => c.id);
    expect(failing).toEqual([]);
    expect(r.readiness.ready).toBe(true);
    expect(r.trades.maxDrawdownSol).toBeGreaterThan(0);
  });
});
