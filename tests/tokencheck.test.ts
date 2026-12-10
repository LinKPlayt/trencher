import { afterEach, describe, expect, it, vi } from 'vitest';
import { Alerter } from '../src/alerts.js';
import { loadConfig } from '../src/config.js';
import { parseMint, tokenInfo } from '../src/journal/tokenInfo.js';
import { Portfolio } from '../src/portfolio/portfolio.js';
import { screenToken } from '../src/safety/screener.js';
import { openDb } from '../src/store/db.js';
import { goodToken } from './fixtures.js';

const MINT = '3D4uB96U3ieoC6VcscDDSq1LmikkgsiRqujfNYvhpump';

describe('parseMint', () => {
  it('accepts a bare address or a DexScreener / pump.fun / Solscan link', () => {
    expect(parseMint(MINT)).toBe(MINT);
    expect(parseMint(`  https://dexscreener.com/solana/${MINT}  `)).toBe(MINT);
    expect(parseMint(`https://pump.fun/coin/${MINT}`)).toBe(MINT);
    expect(parseMint(`https://solscan.io/token/${MINT}?cluster=mainnet`)).toBe(MINT);
    expect(parseMint('hello')).toBeNull();
  });
});

describe('tokenInfo', () => {
  it('gathers screenings, the shadow outcome, decisions and trades with their fills for one token', () => {
    const db = openDb(':memory:');
    const now = Date.now();
    db.run(`INSERT INTO screenings (mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, reason, features) VALUES (?, ?, 'LAURA', 'graduation', 'risk', 0, 0, 'lp_locked', '', 'LP locked 58%', ?)`, MINT, now - 60_000,
      JSON.stringify({ ageMin: 130, chg1h: 12.5, chg5m: -2, buys1h: 120, sells1h: 80, liq: 25_000, vol1h: 9_000, insiders: 3 }));
    db.run(`INSERT INTO outcomes (mint, first_at, verdict, reasons, price0, p15, max_mult, min_mult, next_at, done) VALUES (?, ?, 'reject', '', 1, 1.2, 1.4, 0.9, 0, 0)`, MINT, now - 60_000);
    db.run(`INSERT INTO decisions (mint, at, strategy, action, conviction, rationale) VALUES (?, ?, 'momentum-v1', 'buy', 0.7, 'h1 +5%')`, MINT, now);
    const pf = new Portfolio(db, 'paper', 1);
    pf.open({ mint: MINT, symbol: 'LAURA', tokensRaw: 1000n, costSol: 0.1, reason: 'h1 +5%', strategy: 'momentum-v1', conviction: 0.7 });
    pf.close(MINT, 0.12, 'take profit');
    const info = tokenInfo(db, 'paper', MINT);
    expect(info.symbol).toBe('LAURA');
    expect(info.screenings[0]).toMatchObject({ safe: 0, reason: 'LP locked 58%' });
    expect(info.outcome).toMatchObject({ p15: 1.2, max_mult: 1.4 });
    expect(info.market).toMatchObject({ ageMin: 130, chg1h: 12.5, chg5m: -2, buys1h: 120, sells1h: 80, liq: 25_000, vol1h: 9_000, mcap: null });
    expect(info.market).not.toHaveProperty('insiders');
    expect(info.decisions[0]).toMatchObject({ action: 'buy', rationale: 'h1 +5%', entriesClosed: null });
    db.run(`INSERT INTO decisions (mint, at, strategy, action, conviction, rationale, data) VALUES (?, ?, 'momentum-v2', 'buy', 0.8, 'h1 +20%', ?)`, MINT, now + 1, JSON.stringify({ entriesClosed: 'max open positions reached' }));
    expect(tokenInfo(db, 'paper', MINT).decisions[0]).toMatchObject({ action: 'buy', entriesClosed: 'max open positions reached' });
    expect(info.trades[0]).toMatchObject({ status: 'closed', entryReason: 'h1 +5%', exitReason: 'take profit' });
    expect(info.trades[0]!.pnlSol).toBeCloseTo(0.02);
    expect(info.trades[0]!.fills.map((f) => f.side)).toEqual(['buy', 'sell']);
    expect(tokenInfo(db, 'live', MINT).trades).toEqual([]); // paper trades never show up in live mode
  });
});

describe('full safety report ("Check a token")', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps going after a hard fail so every filter is reported, and names the first failing stage', async () => {
    const t = goodToken();
    const report = {
      token: { supply: 1_000_000, mintAuthority: 'SomeAuthority1111111111111111111111111111111' }, // mint authority active: hard fail at stage 2
      tokenMeta: { mutable: false }, score_normalised: 5, risks: [], totalHolders: 1200,
      topHolders: [{ address: 'H1', owner: 'O1', pct: 3, insider: false }], markets: [{ pubkey: t.market!.pairAddress, lp: { lpLockedPct: 100 } }],
      insiderNetworks: [{ tokenAmount: 900_000 }, { tokenAmount: 900_000 }], // overlapping networks: 180% before the cap
    };
    vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(String(url).includes('rugcheck') ? report : { code: 1, result: {} }), { status: 200 }));
    const jup = { roundTrip: async () => ({ buyable: true, sellable: true, buyPriceImpactPct: 1, sellPriceImpactPct: 1, roundTripLossPct: 2 }) };
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'dexscreener' });
    const ctx = { prefetched: { market: t.market, symbol: 'T', name: 'T' }, launch: t.launch };

    const quick = await screenToken(MINT, cfg, jup as never, ctx);
    expect(quick.stoppedAt).toBe('risk');
    expect(quick.snapshot.tradability).toBeUndefined(); // the bot's own screening stops early (saves requests)

    const full = await screenToken(MINT, cfg, jup as never, { ...ctx, full: true });
    expect(full.stoppedAt).toBe('risk');
    expect(full.verdict.safe).toBe(false);
    expect(full.snapshot.tradability?.roundTripLossPct).toBe(2);
    const ids = full.verdict.results.map((r) => r.id);
    expect(ids).toContain('mint_authority');
    expect(ids).toContain('sellable'); // the sell test ran too
    expect(full.verdict.results.find((r) => r.id === 'sellable')!.pass).toBe(true);
    expect(full.snapshot.risk!.insiderNetworkPct).toBe(100); // a share of supply never exceeds 100%
  });
});

describe('notification links', () => {
  it('passes a token link to push sinks so tapping the notification opens that token', async () => {
    const a = new Alerter({ level: 'all' }, 'trencher', 60, (async () => new Response('')) as typeof fetch);
    const got: (string | undefined)[] = [];
    a.addSink({ active: () => true, send: async (_l, _t, _b, url) => { got.push(url); } });
    a.send('trade', 'BUY X', undefined, `/?token=${MINT}`);
    a.send('warn', 'Market risk-off');
    await a.flush();
    expect(got).toEqual([`/?token=${MINT}`, undefined]);
  });
});
