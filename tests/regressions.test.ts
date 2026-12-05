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
    expect(a.strategy.name).toBe('momentum-v0');
    expect(() => a.setStrategy('ai')).toThrow(/momentum/); // the paid Claude option is gone
    a.setStrategy('adaptive');
    expect(a.engine.status().strategy).toBe('adaptive-v1');
    const restarted = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener' }), db);
    expect(restarted.strategy.name).toBe('adaptive-v1'); // the choice survives a restart
    // An "ai" choice saved by an older version, or STRATEGY=ai in old config, falls back to the rules.
    db.run("UPDATE kv SET value = '\"ai\"' WHERE key = 'strategy.choice'");
    const old = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', STRATEGY: 'ai' }), db);
    expect(old.strategy.name).toBe('momentum-v0');
    [a, restarted, old].forEach((x) => x.engine.stop());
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
