import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/constants.js';
import { SolanaRpc } from '../src/data/rpc.js';
import { Watchlist } from '../src/discovery/watchlist.js';

describe('program IDs', () => {
  it('match the token programs seen in recorded mainnet pump.fun transactions', () => {
    const logs = readFileSync(new URL('./fixtures/pumpfun-create.jsonl', import.meta.url), 'utf8');
    expect(logs).toContain(TOKEN_2022_PROGRAM);
    expect(TOKEN_2022_PROGRAM).toBe('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
    expect(TOKEN_PROGRAM).toBe('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  });
});

describe('SolanaRpc failover', () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });

  it('moves past an endpoint that blocks Cloudflare and remembers the working one', async () => {
    const hits: string[] = [];
    const fetchFn = (async (url: string) => {
      hits.push(new URL(url).host);
      if (url.includes('blocked')) return new Response('{"jsonrpc":"2.0","error":{"code":403,"message":"Your IP or provider is blocked from this endpoint"}}', { status: 403 });
      return ok(42);
    }) as unknown as typeof fetch;
    const rpc = new SolanaRpc(['https://blocked.example/?api-key=SECRET', 'https://good.example'], 1000, 1000, fetchFn);
    expect(await rpc.call('getBlockHeight', [])).toBe(42);
    expect(await rpc.call('getBlockHeight', [])).toBe(42);
    expect(hits).toEqual(['blocked.example', 'good.example', 'good.example']);
    const h = rpc.health();
    expect(h).toMatchObject({ host: 'good.example', failovers: 1, errors: 1 });
    expect(JSON.stringify(h)).not.toContain('SECRET'); // never leak API keys into the app
  });

  it('fails over on network errors and persistent 429s, but not on ordinary RPC errors', async () => {
    let n = 0;
    const flaky = (async (url: string) => {
      n++;
      if (url.includes('down')) throw new TypeError('fetch failed');
      if (url.includes('busy')) return new Response('', { status: 429 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid param' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const rpc = new SolanaRpc(['https://down.example', 'https://busy.example', 'https://strict.example'], 1000, 1000, flaky);
    await expect(rpc.call('getAccountInfo', ['x'])).rejects.toThrow(/invalid param/);
    expect(rpc.host).toBe('strict.example');
    const calls = n;
    await expect(rpc.call('getAccountInfo', ['x'])).rejects.toThrow(/invalid param/);
    expect(n - calls).toBe(1); // a real RPC error is the answer: no failover, no retry storm

    const single = new SolanaRpc('https://down.example', 1000, 1000, flaky);
    await expect(single.call('getBlockHeight', [])).rejects.toThrow(/unreachable/);
  }, 20_000);
});

describe('Watchlist re-sightings', () => {
  it('a repeat sighting of the same event never resets the retry backoff', () => {
    const wl = new Watchlist({ entryOnBondingCurve: false, minAgeMs: 0, maxAgeMs: 1e12, maxEntries: 100, maxChecks: 10 });
    const t0 = 1_000_000;
    wl.ingest({ mint: 'M', kind: 'graduation', source: 'pumpportal', platform: 'pump.fun', detectedAt: t0, eventAt: t0 });
    expect(wl.due(t0).map((e) => e.mint)).toEqual(['M']);
    wl.recordCheck('M', [{ id: 'min_holders', pass: false, severity: 'hard', reason: '' }], t0);
    expect(wl.due(t0 + 1000)).toEqual([]);
    // The same graduation from a second source, and a DexScreener listing re-sent after a restart.
    wl.ingest({ mint: 'M', kind: 'graduation', source: 'chain', platform: 'pump.fun', detectedAt: t0 + 2000, eventAt: t0 });
    wl.ingest({ mint: 'M', kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: t0 + 3000 });
    wl.ingest({ mint: 'M', kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: t0 + 4000 });
    expect(wl.due(t0 + 5000)).toEqual([]);
    expect(wl.due(t0 + 2 * 60_000).map((e) => e.mint)).toEqual(['M']); // the backoff still applies
  });
});

describe('Round 3 fixes', () => {
  it('GoPlus: a 0% transfer-fee entry is not a veto; a real fee or an unknown shape is', async () => {
    const { evaluateGoPlus, transferFeeRate } = await import('../src/data/goplus.js');
    expect(transferFeeRate({})).toBe(0);
    expect(transferFeeRate(null)).toBe(0);
    expect(transferFeeRate({ current_fee_rate: { fee_rate: '0' }, scheduled_fee_rate: [{ fee_rate: '0' }] })).toBe(0);
    expect(transferFeeRate({ current_fee_rate: { fee_rate: '0' }, scheduled_fee_rate: [{ fee_rate: '0.05' }] })).toBe(0.05);
    expect(transferFeeRate({ weird: true })).toBe(1);
    expect(evaluateGoPlus({ transfer_fee: { current_fee_rate: { fee_rate: '0.01' } } }).flags).toEqual(['transfer fee 1.00%']);
    expect(evaluateGoPlus({ transfer_fee: { current_fee_rate: { fee_rate: '0' } } }).flags).toEqual([]);
  });

  it('switches between the rules and the self-learning model at runtime and remembers it', async () => {
    const { createApp } = await import('../src/app.js');
    const { loadConfig } = await import('../src/config.js');
    const { openDb } = await import('../src/store/db.js');
    const db = openDb(':memory:');
    const a = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), db);
    expect(a.strategy.name).toBe('momentum-v2');
    expect(() => a.setStrategy('ai')).toThrow(/momentum/); // the paid Claude option is gone
    a.setStrategy('adaptive');
    expect(a.engine.status().strategy).toBe('adaptive-v1');
    const restarted = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), db);
    expect(restarted.strategy.name).toBe('adaptive-v1'); // the choice survives a restart
    // An "ai" choice saved by an older version, or STRATEGY=ai in old config, falls back to the rules.
    db.run("UPDATE kv SET value = '\"ai\"' WHERE key = 'strategy.choice'");
    const old = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', STRATEGY: 'ai' }), db);
    expect(old.strategy.name).toBe('momentum-v2');
    [a, restarted, old].forEach((x) => x.engine.stop());
  });

  it('switches the graduation play from the app, remembers it, and applies its settings at once', async () => {
    const { createApp } = await import('../src/app.js');
    const { loadConfig } = await import('../src/config.js');
    const { openDb } = await import('../src/store/db.js');
    const db = openDb(':memory:');
    const a = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', GRADUATION_PLAY: 'false' }), db);
    expect(a.graduationInfo()).toMatchObject({ enabled: false, entryPct: 90, signals24h: { bought: 0, skipped: 0 }, trades: { closed: 0 } });
    expect(a.setGraduation(true).enabled).toBe(true);
    a.overrides.update({ gradEntryPct: 92, gradMaxOpen: 3 });
    expect(a.graduation.cfg).toMatchObject({ enabled: true, entryPct: 92, maxOpen: 3 });
    expect(() => a.overrides.update({ gradEntryPct: 70 })).toThrow(/between 80 and 97/);
    // Paper fills take extra slippage: the curve stop allows for it.
    expect(a.graduation.cfg.feeAllowance).toBeCloseTo(0.067);
    const restarted = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', GRADUATION_PLAY: 'false' }), db);
    expect(restarted.graduation.cfg).toMatchObject({ enabled: true, entryPct: 92 }); // the app's choice wins over the env
    [a, restarted].forEach((x) => x.engine.stop());
  });

  it('leaves the graduation play off unless chosen (it failed its cohort E holdout with realistic stop fills)', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(loadConfig({}).graduation.enabled).toBe(false);
    expect(loadConfig({ GRADUATION_PLAY: '' }).graduation.enabled).toBe(false);
    expect(loadConfig({ GRADUATION_PLAY: 'true' }).graduation.enabled).toBe(true);
    expect(loadConfig({ GRADUATION_PLAY: 'false' }).graduation.enabled).toBe(false);
    expect(loadConfig({ TRADING_MODE: 'live' }).graduation.enabled).toBe(false);
    expect(loadConfig({ TRADING_MODE: 'live', GRADUATION_PLAY: 'true' }).graduation.enabled).toBe(true);
    expect(() => loadConfig({ GRADUATION_PLAY: 'yes' })).toThrow();
  });

  it('refuses live trading on the Workers Free plan (a swap needs more requests than one run allows)', async () => {
    const { createApp } = await import('../src/app.js');
    const { loadConfig } = await import('../src/config.js');
    const { openDb } = await import('../src/store/db.js');
    const cfg = loadConfig({ DISCOVERY_SOURCES: 'dexscreener', TRADING_MODE: 'live', LIVE_TRADING_ACK: 'I_UNDERSTAND_THIS_TRADES_REAL_MONEY' });
    await expect(createApp(cfg, openDb(':memory:'), { leanStorage: true })).rejects.toThrow(/Workers Paid plan/);
  });

  it('journals the rejection reason in words, and counts unique tokens screened', async () => {
    const { Journal } = await import('../src/journal/journal.js');
    const { buildReport } = await import('../src/journal/report.js');
    const { openDb } = await import('../src/store/db.js');
    const db = openDb(':memory:');
    const j = new Journal(db, { shadow: false });
    const verdict = { mint: 'M', safe: false, score: 40, results: [{ id: 'min_liquidity', pass: false, severity: 'hard' as const, reason: 'liquidity $4000 (min $10000)' }] };
    const snap = { mint: 'M', symbol: 'TKN', name: 'x', fetchedAt: Date.now() };
    j.recordScreening({ snapshot: snap, verdict, stoppedAt: 'market' });
    j.recordScreening({ snapshot: snap, verdict, stoppedAt: 'market' });
    expect(db.get<{ reason: string }>('SELECT reason FROM screenings LIMIT 1')!.reason).toBe('liquidity $4000 (min $10000)');
    expect(buildReport(db, 'paper', Date.now(), 86_400_000).screenings24h).toEqual({ total: 1, passed: 0 });
  });
});

describe('Round 4: paper trades that passed every filter and rugged', () => {
  const at = Date.now();
  async function snap(o: { liq: number; vol1h: number; buys: number; sells: number; chg5m: number; chg1h: number; ageMin: number; freshTop10?: number }) {
    const { goodToken } = await import('./fixtures.js');
    const t = goodToken();
    t.fetchedAt = at;
    t.market = { ...t.market!, liquidityUsd: o.liq, volumeH1Usd: o.vol1h, buysH1: o.buys, sellsH1: o.sells, priceChangeM5Pct: o.chg5m, priceChangeH1Pct: o.chg1h, pairCreatedAt: at - o.ageMin * 60_000 };
    if (o.freshTop10 !== undefined) t.bundle = { freshTop10Ratio: o.freshTop10 } as never;
    return t;
  }

  it('"Seg": all-new-wallet top 10 is now a veto, and the rules no longer buy into 3:1 selling', async () => {
    const { freshHolders } = await import('../src/safety/filters.js');
    const { safetyCfg } = await import('./fixtures.js');
    const { MomentumStrategy } = await import('../src/strategy/momentum.js');
    const t = await snap({ liq: 35180, vol1h: 53951, buys: 1629, sells: 4635, chg5m: 7, chg1h: 51, ageMin: 610, freshTop10: 1 });
    expect(freshHolders(t, safetyCfg)).toMatchObject({ pass: false, severity: 'hard' });
    expect(freshHolders({ ...t, bundle: { freshTop10Ratio: 0.6 } as never }, safetyCfg)).toMatchObject({ pass: false, severity: 'soft' });
    const s = new MomentumStrategy().score({ snapshot: t, verdict: { mint: 'x', safe: true, score: 85, results: [] } });
    expect(s.conviction).toBeLessThanOrEqual(0.5);
    expect(s.why).toMatch(/sellers dominate/);
  });

  it('"P": a 10-minute-old pool up 107% on 13x churned volume is skipped by the rules', async () => {
    const { MomentumStrategy } = await import('../src/strategy/momentum.js');
    const t = await snap({ liq: 13143, vol1h: 176842, buys: 2224, sells: 1941, chg5m: -2, chg1h: 107, ageMin: 10 });
    const s = new MomentumStrategy().score({ snapshot: t, verdict: { mint: 'x', safe: true, score: 70, results: [] } });
    expect(s.conviction).toBeLessThanOrEqual(0.5);
    expect(s.why).toMatch(/fresh pump/);
    expect(s.why).toMatch(/churned volume/);
  });

  it('a steady, older token with real two-sided flow still gets bought', async () => {
    const { MomentumStrategy } = await import('../src/strategy/momentum.js');
    const t = await snap({ liq: 60000, vol1h: 60000, buys: 900, sells: 600, chg5m: 2, chg1h: 30, ageMin: 180 });
    expect(new MomentumStrategy().score({ snapshot: t, verdict: { mint: 'x', safe: true, score: 85, results: [] } }).conviction).toBeGreaterThan(0.5);
  });
});
