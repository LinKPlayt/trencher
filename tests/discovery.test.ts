import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodePumpFunLogs } from '../src/discovery/pumpfunChain.js';
import { parsePumpPortal } from '../src/discovery/pumpportal.js';
import { Watchlist } from '../src/discovery/watchlist.js';
import { DiscoveryHub } from '../src/discovery/hub.js';
import { CreatorRegistry } from '../src/discovery/creators.js';
import type { LaunchEvent } from '../src/discovery/types.js';

const lines = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('pump.fun on-chain decoder (real mainnet transactions)', () => {
  it('decodes CreateV2 launches incl. creator and dev buy', () => {
    const [tx] = lines('pumpfun-create.jsonl');
    const evs = decodePumpFunLogs(tx.logs, tx.sig, 0);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      kind: 'launch', source: 'chain', platform: 'pump.fun',
      mint: 'GmQSZRBZEMyKAiRi8TDLhHCQWn1MPKqxZAWhxokhpump',
      symbol: 'STENKS',
      creator: '3iA6SR6JjDZvbQe5Q3zhTpbfe1u8VTkc3GWotWph7ezf',
      tokenProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      eventAt: 1796413681000,
    });
    expect(evs[0]!.devBuySol).toBeGreaterThan(0);
  });

  it('decodes graduation (curve complete + AMM migration) and keeps one event with the pool', () => {
    const txs = lines('pumpfun-graduation.jsonl');
    const all = txs.flatMap((t) => decodePumpFunLogs(t.events.map((e: { b: string }) => `Program data: ${e.b}`), t.sig, 0));
    expect(all.every((e) => e.kind === 'graduation' && e.mint === '6bSdBwQ3AjqqdN5hJ84ZYVkDv7yvLjx8oiSzCbfTpump')).toBe(true);
    const migration = all.find((e) => e.pool);
    expect(migration?.pool).toBe('EaJ2SXV25s2KWTKSRNWA7QcfpjxvdMcjia5SgjQQ56aZ');
  });

  it('ignores unrelated / garbage log lines', () => {
    expect(decodePumpFunLogs(['Program log: Instruction: Buy', 'Program data: AAAA', 'Program data: !!!'], 'x')).toEqual([]);
  });
});

describe('PumpPortal parser', () => {
  it('parses create and migrate, ignores acks', () => {
    expect(parsePumpPortal('{"message":"Successfully subscribed"}')).toBeNull();
    const c = parsePumpPortal(JSON.stringify({ txType: 'create', mint: 'M1', traderPublicKey: 'Dev', solAmount: 0.6, name: 'N', symbol: 'S', pool: 'pump' }), 5);
    expect(c).toMatchObject({ kind: 'launch', mint: 'M1', creator: 'Dev', devBuySol: 0.6, detectedAt: 5 });
    const m = parsePumpPortal(JSON.stringify({ txType: 'migrate', mint: 'M1', pool: 'pump-amm' }));
    expect(m).toMatchObject({ kind: 'graduation', mint: 'M1' });
  });
});

const MIN = 60_000;
const opts = { entryOnBondingCurve: false, minAgeMs: 10 * MIN, maxAgeMs: 72 * 60 * MIN, maxEntries: 100, maxChecks: 5 };
const ev = (kind: LaunchEvent['kind'], mint: string, at: number, extra: Partial<LaunchEvent> = {}): LaunchEvent =>
  ({ kind, mint, source: 'chain', platform: 'pump.fun', detectedAt: at, eventAt: at, ...extra });

describe('Watchlist', () => {
  it('tracks launches without queueing them, then queues on graduation after min age', () => {
    const w = new Watchlist(opts);
    w.ingest(ev('launch', 'A', 0, { creator: 'Dev', symbol: 'AAA' }));
    expect(w.get('A')!.state).toBe('curve');
    expect(w.due(100 * MIN)).toHaveLength(0);

    w.ingest(ev('graduation', 'A', 30 * MIN));
    expect(w.due(35 * MIN)).toHaveLength(0);          // pool too young
    expect(w.due(40 * MIN).map((e) => e.mint)).toEqual(['A']);
    expect(w.get('A')).toMatchObject({ launchedAt: 0, graduatedAt: 30 * MIN, creator: 'Dev', symbol: 'AAA' });
  });

  it('listings are due immediately; graduations are prioritised', () => {
    const w = new Watchlist(opts);
    w.ingest(ev('listing', 'L', 0));
    w.ingest(ev('graduation', 'G', 0));
    expect(w.due(20 * MIN).map((e) => e.mint)).toEqual(['G', 'L']);
  });

  it('drops on permanent failures, backs off on transient ones', () => {
    const w = new Watchlist(opts);
    w.ingest(ev('listing', 'T', 0));
    w.ingest(ev('listing', 'P', 0));
    expect(w.recordCheck('T', [{ id: 'min_liquidity', pass: false, severity: 'hard', reason: '' }], 0)).toBe('queued');
    expect(w.get('T')!.nextCheckAt).toBe(2 * MIN);
    w.recordCheck('T', [{ id: 'min_liquidity', pass: false, severity: 'hard', reason: '' }], 2 * MIN);
    expect(w.get('T')!.nextCheckAt).toBe(6 * MIN);    // 2m -> 4m backoff
    expect(w.recordCheck('P', [{ id: 'freeze_authority', pass: false, severity: 'hard', reason: '' }], 0)).toBe('dropped');
  });

  it('defers a too-young token without spending a check, and follows a changed minimum age', () => {
    const w = new Watchlist({ ...opts, maxChecks: 2 });
    w.ingest(ev('listing', 'Y', 0));
    for (let i = 0; i < 5; i++) expect(w.deferUntil('Y', 90 * MIN, 'token_age: age 5m', i * MIN)).toBe(true);
    expect(w.get('Y')).toMatchObject({ checks: 0, state: 'queued', nextCheckAt: 90 * MIN, lastReason: 'token_age: age 5m' });
    expect(w.due(89 * MIN)).toHaveLength(0);
    expect(w.due(90 * MIN).map((e) => e.mint)).toEqual(['Y']);
    expect(w.deferUntil('Y', 80 * 60 * MIN, 'x', 0)).toBe(false); // would be past max age
    expect(w.get('Y')!.state).toBe('dropped');

    const live = { minutes: 10 };
    const w2 = new Watchlist({ ...opts, get minAgeMs() { return live.minutes * MIN; } });
    live.minutes = 90;
    w2.ingest(ev('graduation', 'G', 0));
    expect(w2.get('G')!.nextCheckAt).toBe(90 * MIN);
  });

  it('drops after max checks and when too old', () => {
    const w = new Watchlist({ ...opts, maxChecks: 2 });
    w.ingest(ev('listing', 'X', 0));
    w.recordCheck('X', [], 0);
    expect(w.recordCheck('X', [], MIN)).toBe('dropped');
    w.ingest(ev('listing', 'Old', 0));
    expect(w.recordCheck('Old', [], 73 * 60 * MIN)).toBe('dropped');
  });

  it('a graduation gives a token dropped on its bonding curve a fresh start, but never a rugged or failed one', () => {
    const w = new Watchlist({ ...opts, maxChecks: 1 });
    for (const m of ['Slow', 'Bad', 'Rug']) w.ingest(ev('listing', m, 0)); // e.g. a paid DexScreener profile while on the curve
    w.recordCheck('Slow', [{ id: 'min_liquidity', pass: false, severity: 'hard', reason: '' }], MIN);
    w.recordCheck('Bad', [{ id: 'mint_authority', pass: false, severity: 'hard', reason: '' }], MIN);
    w.drop('Rug', 'rugged (rug feed)');
    for (const m of ['Slow', 'Bad', 'Rug']) expect(w.get(m)!.state).toBe('dropped');
    for (const m of ['Slow', 'Bad', 'Rug']) w.ingest(ev('graduation', m, 60 * MIN));
    expect(w.get('Slow')).toMatchObject({ state: 'queued', checks: 0, nextCheckAt: 60 * MIN + opts.minAgeMs });
    expect(w.get('Bad')!.state).toBe('dropped');
    expect(w.get('Rug')!.state).toBe('dropped');
    // A repeated graduation event doesn't revive it again once it has been judged as a pool.
    w.recordCheck('Slow', [{ id: 'min_liquidity', pass: false, severity: 'hard', reason: '' }], 80 * MIN);
    w.ingest(ev('graduation', 'Slow', 60 * MIN));
    expect(w.get('Slow')!.state).toBe('dropped');
  });

  it('evicts oldest non-queued entries when full', () => {
    const w = new Watchlist({ ...opts, maxEntries: 3 });
    w.ingest(ev('listing', 'Q', 0));
    for (const m of ['c1', 'c2', 'c3']) w.ingest(ev('launch', m, 0));
    expect(w.size).toBe(3);
    expect(w.get('Q')).toBeDefined();
    expect(w.get('c1')).toBeUndefined();
  });
});

describe('DiscoveryHub', () => {
  it('dedupes the same event across sources and counts creator launches once', () => {
    const w = new Watchlist(opts);
    const creators = new CreatorRegistry();
    const hub = new DiscoveryHub([], w, { creators });
    const firsts: string[] = [];
    hub.onEvent((e, _entry, first) => first && firsts.push(e.source));
    hub.ingest(ev('launch', 'A', 1, { source: 'pumpportal', creator: 'Dev' }));
    hub.ingest(ev('launch', 'A', 2, { source: 'chain', creator: 'Dev' }));
    hub.ingest(ev('launch', 'B', 3, { creator: 'Dev' }));
    expect(firsts).toEqual(['pumpportal', 'chain']);
    expect(creators.launchesLast24h('Dev', 10)).toBe(2);
    expect(w.get('A')!.sources).toEqual(['pumpportal', 'chain']);
  });
});
