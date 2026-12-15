import { describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Signer } from '../src/execution/signer.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { RiskManager } from '../src/risk/riskManager.js';
import { openDb } from '../src/store/db.js';
import { looksLikeSecret, parseAddress, readBalances } from '../src/wallet/wallet.js';
import bs58 from 'bs58';

const MINT = 'So11111111111111111111111111111111111111112';
const MINT2 = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const open = (pf: Portfolio, mint = MINT, costSol = 1) => pf.open({ mint, symbol: 'T', tokensRaw: 1_000_000n, costSol });

describe('paper account: set and reset the balance', () => {
  it('a top-up changes cash and what was put in, so it is not counted as profit', () => {
    const pf = new Portfolio(openDb(':memory:'), 'paper', 5);
    open(pf, MINT, 2);
    pf.mark(MINT, 1.5);
    expect(pf.basisSol).toBe(5);
    expect(pf.equitySol() - pf.basisSol).toBeCloseTo(-0.5);
    const ev = pf.setBalance(10, 'test');
    expect(ev).toMatchObject({ kind: 'adjust', cashBefore: 3, cashAfter: 10, basisAfter: 12 });
    expect(pf.cashSol).toBe(10);
    expect(pf.positions).toHaveLength(1); // positions are kept
    expect(pf.equitySol() - pf.basisSol).toBeCloseTo(-0.5); // profit unchanged by the top-up
    pf.setBalance(1);
    expect(pf.basisSol).toBe(3);
    expect(pf.capitalEvents().map((e) => e.cashAfter)).toEqual([1, 10]);
  });

  it('refuses bad amounts and live mode', () => {
    const pf = new Portfolio(openDb(':memory:'), 'paper', 5);
    for (const bad of [-1, Number.NaN, Infinity, 10_001]) expect(() => pf.setBalance(bad)).toThrow(/between 0 and/);
    expect(() => pf.setBalance('3' as unknown as number)).toThrow(/between 0 and/);
    const live = new Portfolio(openDb(':memory:'), 'live', 0);
    expect(() => live.setBalance(1)).toThrow(/paper mode/);
    expect(() => live.resetAccount(1)).toThrow(/paper mode/);
  });

  it('a reset needs no open positions, and the daily loss limit and loss streak start again from it', () => {
    const pf = new Portfolio(openDb(':memory:'), 'paper', 5);
    const t0 = Date.now();
    open(pf, MINT, 1);
    expect(() => pf.resetAccount(5)).toThrow(/close the 1 open position/);
    pf.close(MINT, 0.2, 'stop', { at: t0 });
    open(pf, MINT2, 1);
    pf.close(MINT2, 0.3, 'stop', { at: t0 + 1 });
    expect(pf.realisedPnlToday(t0 + 10)).toBeCloseTo(-1.5);
    expect(pf.lossStreak().count).toBe(2);
    const ev = pf.resetAccount(7, 'test', t0 + 5);
    expect(ev).toMatchObject({ kind: 'reset', cashAfter: 7, basisAfter: 7 });
    expect(pf.accountSince).toBe(t0 + 5);
    expect(pf.cashSol).toBe(7);
    expect(pf.basisSol).toBe(7);
    expect(pf.realisedPnlToday(t0 + 10)).toBe(0);
    expect(pf.lossStreak().count).toBe(0);
    expect(pf.closedTrades()).toHaveLength(2); // history is kept
  });

  it('says when an empty account, not the exposure cap, stops entries', () => {
    const pf = new Portfolio(openDb(':memory:'), 'paper', 0.02);
    const risk = new RiskManager(loadConfig({}).risk);
    expect(risk.canOpen(pf)).toMatchObject({ ok: false, reason: expect.stringMatching(/^not enough cash \(0\.020 SOL\)/) });
    pf.setBalance(5);
    expect(risk.canOpen(pf).ok).toBe(true);
    risk.hold('account reset in progress');
    expect(risk.canOpen(pf)).toEqual({ ok: false, reason: 'account reset in progress' });
    risk.hold(undefined);
    expect(risk.canOpen(pf).ok).toBe(true);
  });
});

describe('app: account reset', () => {
  const make = async () => createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), openDb(':memory:'));

  it('sells open positions at market, closes unsellable ones at their last value, then starts fresh', async () => {
    const a: App = await make();
    open(a.portfolio, MINT, 1);
    open(a.portfolio, MINT2, 1);
    a.portfolio.mark(MINT2, 0.4);
    a.executor.sell = async (mint) => {
      if (mint === MINT2) throw new Error('no route');
      return { solReceived: 1.2, route: 'test' };
    };
    const r = await a.resetAccount(3);
    expect(r).toMatchObject({ sold: 1, closedAtLastValue: 1, cashSol: 3, basisSol: 3, pnlSol: 0, openPositions: 0, resetting: false });
    const trades = a.portfolio.closedTrades();
    expect(trades.find((t) => t.mint === MINT)).toMatchObject({ proceedsSol: 1.2, reason: 'account reset' });
    expect(trades.find((t) => t.mint === MINT2)?.proceedsSol).toBeCloseTo(0.4);
    expect(a.risk.canOpen(a.portfolio).reason).not.toMatch(/reset in progress/); // the hold is released
    expect(a.account().events[0]).toMatchObject({ kind: 'reset', cashAfter: 3 });
    await expect(a.resetAccount(-1)).rejects.toThrow(/between 0 and/);
    a.engine.stop();
  });

  it('sets the balance from the app and defaults a reset to PAPER_STARTING_SOL', async () => {
    const a = await make();
    expect(a.setBalance(12)).toMatchObject({ cashSol: 12, basisSol: 12, editable: true });
    expect((await a.resetAccount()).cashSol).toBe(5);
    a.engine.stop();
  });
});

describe('wallet', () => {
  const seed = new Uint8Array(32).fill(7);

  it('accepts public addresses and refuses private keys', async () => {
    const s = await Signer.fromSecret(seed);
    expect(parseAddress(` ${s.address} `)).toBe(s.address);
    expect(parseAddress('not an address')).toBeUndefined();
    const secret64 = bs58.encode(new Uint8Array([...seed, ...s.publicKey]));
    expect(parseAddress(secret64)).toBeUndefined();
    expect(looksLikeSecret(secret64)).toBe(true);
    expect(looksLikeSecret(JSON.stringify([...seed, ...s.publicKey]))).toBe(true);
    expect(looksLikeSecret(s.address)).toBe(false);
    expect(looksLikeSecret('abandon '.repeat(11) + 'about')).toBe(true); // a 12-word recovery phrase
    expect(looksLikeSecret('hello world')).toBe(false);
  });

  it('reads SOL and token balances, adding up accounts of the same mint and counting empty ones', async () => {
    const acct = (mint: string, amount: string, decimals = 6) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals, uiAmount: null } } } } } });
    const calls: string[] = [];
    const rpc = {
      call: async (method: string, params: unknown[]) => {
        calls.push(method);
        if (method === 'getBalance') return { value: 1_500_000_000 };
        const program = (params[1] as { programId: string }).programId;
        return { value: program.startsWith('Tokenkeg') ? [acct(MINT2, '2000000'), acct(MINT2, '500000'), acct(MINT, '0')] : [acct(MINT, '7000000000', 9)] };
      },
    };
    const b = await readBalances(rpc as never, 'x');
    expect(calls.sort()).toEqual(['getBalance', 'getTokenAccountsByOwner', 'getTokenAccountsByOwner']);
    expect(b).toMatchObject({ balanceSol: 1.5, tokenAccounts: 4, emptyTokenAccounts: 1 });
    expect(b.tokens).toEqual([
      { mint: MINT, amount: '7000000000', decimals: 9, uiAmount: 7, program: 'token-2022' },
      { mint: MINT2, amount: '2500000', decimals: 6, uiAmount: 2.5, program: 'token' },
    ]);
  });

  it('watches a pasted address read-only, never saves a private key, and lists what live trading still needs', async () => {
    const a = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), openDb(':memory:'));
    a.discovery.rpc.call = (async (method: string) => (method === 'getBalance' ? { value: 2e9 } : { value: [] })) as never;
    const none = await a.wallet();
    expect(none).toMatchObject({ address: undefined, canTrade: false, ready: false, runtime: 'node' });
    expect(none.readiness.map((r) => r.id)).toEqual(['key', 'funded', 'rpc', 'runner', 'paper_proof', 'ack', 'mode']);
    expect(none.readiness.find((r) => r.id === 'rpc')).toMatchObject({ ok: false, detail: expect.stringMatching(/not checked yet/) }); // unproven until a wallet is read
    const s = await Signer.fromSecret(seed);
    await expect(a.watchWallet(bs58.encode(new Uint8Array([...seed, ...s.publicKey])))).rejects.toThrow(/private key or recovery phrase, so it was not saved/);
    expect(a.sql.all("SELECT * FROM kv WHERE key = 'wallet.watch'")).toHaveLength(0);
    await expect(a.watchWallet('hello')).rejects.toThrow(/not a Solana address/);
    const w = await a.watchWallet(s.address);
    expect(w).toMatchObject({ address: s.address, source: 'app', canTrade: false, balanceSol: 2 });
    expect(w.readiness.find((r) => r.id === 'key')?.ok).toBe(false); // watching is not a bot wallet
    expect(w.readiness.find((r) => r.id === 'runner')?.ok).toBe(true); // Node can send swaps
    expect(w.readiness.find((r) => r.id === 'rpc')?.ok).toBe(true); // balance and token reads both answered
    expect(w.readiness.find((r) => r.id === 'mode')?.fix).toMatch(/restart the bot/); // Node wording
    expect((await a.watchWallet(null)).address).toBeUndefined();
    a.engine.stop();
  });

  it('in paper mode, a configured key gives the wallet address only; on Workers Free it says swaps cannot be sent', async () => {
    const s = await Signer.fromSecret(seed);
    const a = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), openDb(':memory:'), { secretKey: seed, runtime: 'cloudflare', leanStorage: true });
    a.discovery.rpc.call = (async (method: string) => (method === 'getBalance' ? { value: 1e9 } : { value: [] })) as never;
    const w = await a.wallet();
    expect(w).toMatchObject({ address: s.address, source: 'key', canTrade: false });
    expect(a.live).toBeUndefined(); // nothing can be signed in paper mode
    const by = Object.fromEntries(w.readiness.map((r) => [r.id, r.ok]));
    expect(by).toMatchObject({ key: true, funded: true, rpc: true, runner: false, mode: false });
    await expect(a.watchWallet(s.address)).rejects.toThrow(/bot wallet is set up/);
    const bad = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), openDb(':memory:'), { secretKey: 'nonsense' });
    const wb = await bad.wallet();
    expect(wb.keyError).toMatch(/could not be read/);
    expect(wb.readiness[0]).toMatchObject({ id: 'key', ok: false });
    [a, bad].forEach((x) => x.engine.stop());
  });
});

describe('RPC endpoints that refuse one kind of request', () => {
  it('sends only that call elsewhere and keeps the endpoint for everything else', async () => {
    const { SolanaRpc } = await import('../src/data/rpc.js');
    const hits: string[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const { method } = JSON.parse(String(init.body)) as { method: string };
      const host = new URL(url).host;
      hits.push(`${host} ${method}`);
      if (host === 'free.example' && method === 'getTokenAccountsByOwner') {
        return new Response('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Indexed requests require a personal token. Get one at: https://x"},"id":1}', { status: 403 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: method === 'getBalance' ? 1 : [] } }), { status: 200 });
    }) as unknown as typeof fetch;
    const rpc = new SolanaRpc(['https://free.example', 'https://other.example'], 1000, 1000, fetchFn);
    await rpc.call('getTokenAccountsByOwner', []);
    await rpc.call('getBalance', []);
    await rpc.call('getTokenAccountsByOwner', []);
    expect(hits).toEqual([
      'free.example getTokenAccountsByOwner', 'other.example getTokenAccountsByOwner',
      'free.example getBalance', // not benched: it still serves everything else
      'other.example getTokenAccountsByOwner', // remembered: no wasted request
    ]);
    expect(rpc.health()).toMatchObject({ host: 'free.example', failovers: 0, errors: 0, refused: 2 });
  });

  it('says a private RPC is needed when no endpoint allows the call', async () => {
    const { SolanaRpc } = await import('../src/data/rpc.js');
    const fetchFn = (async () => new Response('{"error":{"code":-32602,"message":"Indexed requests require a personal token"}}', { status: 403 })) as unknown as typeof fetch;
    const rpc = new SolanaRpc(['https://free.example'], 1000, 1000, fetchFn);
    await expect(rpc.call('getTokenAccountsByOwner', [])).rejects.toThrow(/without an API key\. A private RPC_URL/);
  });

  it('still shows the SOL balance when token accounts cannot be read', async () => {
    const rpc = { call: async (method: string) => { if (method === 'getBalance') return { value: 3e9 }; throw new Error('RPC getTokenAccountsByOwner: refuses getTokenAccountsByOwner without an API key'); } };
    const b = await readBalances(rpc as never, 'x');
    expect(b).toMatchObject({ balanceSol: 3, tokens: [], tokensError: expect.stringMatching(/without an API key/) });
  });
});

describe('RPC refusal kinds', () => {
  it('a 403 "Request blocked" with an invalid-params code is about the request; "your IP is blocked" is about us', async () => {
    const { SolanaRpc } = await import('../src/data/rpc.js');
    const mk = (body: string) => {
      const hits: string[] = [];
      const fetchFn = (async (url: string) => {
        hits.push(new URL(url).host);
        return url.includes('a.example') ? new Response(body, { status: 403 }) : new Response('{"jsonrpc":"2.0","id":1,"result":1}', { status: 200 });
      }) as unknown as typeof fetch;
      return { hits, rpc: new SolanaRpc(['https://a.example', 'https://b.example'], 1000, 1000, fetchFn) };
    };
    const req = mk('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request blocked"},"id":1}');
    await req.rpc.call('getTokenAccountsByOwner', []);
    expect(req.rpc.health()).toMatchObject({ host: 'a.example', failovers: 0 });
    const us = mk('{"jsonrpc":"2.0","error":{"code":403,"message":"Your IP or provider is blocked from this endpoint"}}');
    await us.rpc.call('getBalance', []);
    expect(us.rpc.health()).toMatchObject({ host: 'b.example', failovers: 1 });
  });
});
