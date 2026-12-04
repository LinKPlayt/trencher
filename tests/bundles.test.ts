import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { analyzeBundles, walletsToAnalyze, type BundleInputs } from '../src/bundles/analysis.js';
import { EarlyTradeTracker, summarizeEarly } from '../src/bundles/earlyTracker.js';
import { SniperRegistry } from '../src/bundles/snipers.js';
import { findFunder, type WalletFunding } from '../src/bundles/walletIntel.js';
import { decodePumpFunLogs, decodePumpFunTrades } from '../src/discovery/pumpfunChain.js';
import type { CurveTrade, LaunchEvent } from '../src/discovery/types.js';
import { evaluate } from '../src/safety/index.js';
import { PERMANENT_FAILURES } from '../src/discovery/watchlist.js';
import { openDb } from '../src/store/db.js';
import type { BundleData, EarlyActivity, Holder } from '../src/types.js';
import { goodToken, safetyCfg } from './fixtures.js';

const SUPPLY = 1_000_000_000_000_000n; // pump.fun: 1B tokens x 1e6
const pctRaw = (p: number) => (SUPPLY * BigInt(Math.round(p * 100))) / 10_000n;
const trade = (wallet: string, slot: number, p: number, sig = `sig-${wallet}-${slot}`, isBuy = true): CurveTrade =>
  ({ mint: 'M', wallet, isBuy, solLamports: 1n, tokenAmountRaw: pctRaw(p), slot, signature: sig });

describe('pump.fun TradeEvent decoding (real mainnet tx)', () => {
  const [tx] = readFileSync(new URL('./fixtures/pumpfun-create.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('decodes the dev buy in the create tx, with slot and supply on the launch', () => {
    const [launch] = decodePumpFunLogs(tx.logs, tx.sig, 0, 123);
    expect(launch).toMatchObject({ slot: 123, supplyRaw: SUPPLY.toString(), devWallets: ['3iA6SR6JjDZvbQe5Q3zhTpbfe1u8VTkc3GWotWph7ezf'] });
    const trades = decodePumpFunTrades(tx.logs, tx.sig, 123);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ mint: launch!.mint, wallet: '3iA6SR6JjDZvbQe5Q3zhTpbfe1u8VTkc3GWotWph7ezf', isBuy: true, slot: 123 });
    expect(trades[0]!.tokenAmountRaw).toBeGreaterThan(0n);
  });

  it('respects the wants() filter', () => {
    expect(decodePumpFunTrades(tx.logs, tx.sig, 1, () => false)).toEqual([]);
  });
});

describe('summarizeEarly', () => {
  const dev = new Set(['Dev']);

  it('separates creation-block buys, later snipes, dev, shared txs; nets sells; ignores out-of-window', () => {
    const e = summarizeEarly(100, 2, [
      trade('Dev', 100, 5, 'create'),
      trade('B1', 100, 10, 'bundle-tx'),
      trade('B2', 100, 8, 'bundle-tx'),       // same tx as B1 -> shared
      trade('S1', 101, 3),
      trade('S1', 102, 1, 's1-sell', false),   // net 2%
      trade('Late', 103, 20),                  // outside window
      trade('Old', 101, 4, 'old-sell', false), // only sold -> not an early buyer
    ], dev, SUPPLY, true);
    expect(e.multiWalletTxs).toBe(1);
    expect(e.buyers.map((b) => b.wallet)).toEqual(['B1', 'B2', 'Dev', 'S1']);
    expect(e.buyers.find((b) => b.wallet === 'B1')).toMatchObject({ firstSlotOffset: 0, netPct: 10, sharedTx: true, isDev: false });
    expect(e.buyers.find((b) => b.wallet === 'Dev')).toMatchObject({ isDev: true, sharedTx: false });
    expect(e.buyers.find((b) => b.wallet === 'S1')).toMatchObject({ firstSlotOffset: 1, netPct: 2 });
  });
});

describe('EarlyTradeTracker', () => {
  const launch = (mint: string, slot: number): LaunchEvent =>
    ({ mint, kind: 'launch', source: 'chain', platform: 'pump.fun', detectedAt: 0, slot, devWallets: ['Dev'], creator: 'Dev', supplyRaw: SUPPLY.toString() });

  it('opens on chain launches, closes after the window + margin, records snipers, flags stream gaps', () => {
    let epoch = 0;
    const closed: [string, EarlyActivity][] = [];
    const snipers = new SniperRegistry();
    const t = new EarlyTradeTracker({ windowSlots: 2, epoch: () => epoch, snipers, onClose: (m, e) => closed.push([m, e]) });
    t.onLaunch({ ...launch('X', 10), source: 'pumpportal' }); // no slot source -> ignored
    expect(t.active()).toBe(false);
    t.onLaunch(launch('M', 10));
    expect(t.wants('M')).toBe(true);
    t.onTrades([trade('B1', 10, 5), trade('S1', 12, 1), trade('Late', 13, 9)]);
    t.onSlot(15);                     // 10 + 2 + 4 = 16 not yet passed
    expect(closed).toHaveLength(0);
    epoch++;                          // reconnect during window
    t.onSlot(17);
    t.stop();
    expect(closed).toHaveLength(1);
    const [, e] = closed[0]!;
    expect(e.complete).toBe(false);
    expect(e.buyers.map((b) => b.wallet)).toEqual(['B1', 'S1']);
    expect(snipers.creatorsSniped('B1')).toBe(1);
    expect(t.active()).toBe(false);
  });
});

describe('SniperRegistry', () => {
  it('flags wallets early-buying many different creators as generic bots, persisted', () => {
    const db = openDb(':memory:');
    const r = new SniperRegistry(db, 3);
    for (let i = 0; i < 3; i++) r.record('Bot', `m${i}`, `creator${i}`, Date.now());
    r.record('Bundler', 'm9', 'creatorX', Date.now());
    r.record('Bundler', 'm10', 'creatorX', Date.now()); // same creator twice = still 1
    expect(r.isGenericBot('Bot')).toBe(true);
    expect(r.isGenericBot('Bundler')).toBe(false);
    expect(new SniperRegistry(db, 3).isGenericBot('Bot')).toBe(true);
  });
});

describe('findFunder', () => {
  const tx = (ixs: unknown[], keys = ['Payer', 'W'], pre = [10, 0], post = [5, 5]) => ({
    transaction: { message: { accountKeys: keys.map((pubkey) => ({ pubkey })), instructions: ixs as never[] } },
    meta: { innerInstructions: [], preBalances: pre, postBalances: post },
  });
  it('picks the largest system transfer into the wallet (real-world shape: dust + funding)', () => {
    expect(findFunder(tx([
      { program: 'system', parsed: { type: 'transfer', info: { source: 'Payer', destination: 'Other', lamports: 2619 } } },
      { program: 'system', parsed: { type: 'transfer', info: { source: 'Funder', destination: 'W', lamports: 33_353_023_131 } } },
      { program: 'system', parsed: { type: 'transfer', info: { source: 'Dust', destination: 'W', lamports: 100 } } },
    ]), 'W')).toEqual({ funder: 'Funder', lamports: 33_353_023_131 });
  });
  it('handles createAccount and falls back to fee payer on balance increase', () => {
    expect(findFunder(tx([{ program: 'system', parsed: { type: 'createAccount', info: { source: 'F', newAccount: 'W', lamports: 5 } } }]), 'W')?.funder).toBe('F');
    expect(findFunder(tx([]), 'W')).toEqual({ funder: 'Payer', lamports: 5 });
    expect(findFunder(tx([], ['W', 'X'], [10, 0], [5, 5]), 'W')).toBeNull(); // wallet paid itself
  });
});

const fund = (address: string, funder: string | null, txCount = 5): WalletFunding => ({ address, funder, txCount, checkedAt: 0 });
const holders = (list: [string, number][]): Holder[] => list.map(([owner, pct]) => ({ address: `ata-${owner}`, owner, pct, insider: false }));
const base = (over: Partial<BundleInputs> = {}): BundleInputs => ({
  holders: [], devWallets: ['Dev'], funding: new Map(), isGenericBot: () => false, freshTxThreshold: 50, ...over,
});

describe('analyzeBundles', () => {
  const early: EarlyActivity = {
    createSlot: 1, windowSlots: 2, complete: true, multiWalletTxs: 1,
    buyers: [
      { wallet: 'Dev', firstSlotOffset: 0, netPct: 3, isDev: true, sharedTx: false },
      { wallet: 'B1', firstSlotOffset: 0, netPct: 12, isDev: false, sharedTx: true },
      { wallet: 'B2', firstSlotOffset: 0, netPct: 9, isDev: false, sharedTx: true },
      { wallet: 'Bot', firstSlotOffset: 0, netPct: 4, isDev: false, sharedTx: false },
      { wallet: 'S1', firstSlotOffset: 1, netPct: 2, isDev: false, sharedTx: false },
    ],
  };

  it('computes launch bundle (excluding dev + generic bots) and what insiders still hold', () => {
    const b = analyzeBundles(base({ early, holders: holders([['B1', 8], ['Bot', 4], ['Dev', 1], ['Rando', 3]]), isGenericBot: (w) => w === 'Bot' }));
    expect(b.early).toMatchObject({ bundlePct: 21, bundleWallets: ['B1', 'B2'], sniperPct: 2, multiWalletTxs: 1, excludedBots: 1 });
    expect(b.insiderHoldingPct).toBe(9); // B1 8 + Dev 1 (Bot excluded, B2/S1 sold)
  });

  it('shared-tx buyers count even if they look like generic bots', () => {
    const b = analyzeBundles(base({ early, isGenericBot: () => true }));
    expect(b.early!.bundleWallets).toEqual(['B1', 'B2']);
  });

  it('finds fresh-wallet clusters and dev-linked wallets; ignores shared funders of established wallets', () => {
    const funding = new Map([
      ['H1', fund('H1', 'F', 3)], ['H2', fund('H2', 'F', 4)],          // fresh cluster
      ['O1', fund('O1', 'Exch', 99)], ['O2', fund('O2', 'Exch', 99)],  // exchange-funded, established
      ['D1', fund('D1', 'Dev', 99)],                                   // funded by the dev
      ['Dev', fund('Dev', 'DevFunder', 99)], ['D2', fund('D2', 'DevFunder', 99)], // shares dev's funder
    ]);
    const b = analyzeBundles(base({ funding, holders: holders([['H1', 6], ['H2', 5], ['O1', 7], ['O2', 7], ['D1', 2], ['D2', 4]]) }));
    expect(b.clusters.map((c) => c.funder).sort()).toEqual(['Dev', 'DevFunder', 'F']);
    expect(b.maxClusterPct).toBe(11);
    expect(b.devLinkedPct).toBe(6);
  });

  it('established wallets sharing a funder ARE a cluster when they were early buyers of this token', () => {
    const funding = new Map([['B1', fund('B1', 'X', 100)], ['B2', fund('B2', 'X', 100)]]);
    const b = analyzeBundles(base({ early, funding, holders: holders([['B1', 6], ['B2', 6]]) }));
    expect(b.clusters).toHaveLength(1);
    expect(b.maxClusterPct).toBe(12);
  });

  it('wallet selection is bounded and prioritises dev, top holders, then non-bot early buyers', () => {
    const w = walletsToAnalyze(holders([['H1', 5], ['H2', 4]]), early, ['Dev', 'Dev2'], (x) => x === 'Bot', 6);
    expect(w).toEqual(['Dev', 'Dev2', 'H1', 'H2', 'B1', 'B2']);
  });
});

describe('bundle filters', () => {
  const data = (over: Partial<BundleData> = {}): BundleData => ({
    insiderHoldingPct: 2, clusters: [], maxClusterPct: 0, devLinkedPct: 0, freshTop10Ratio: 0.1, walletsRequested: 14, walletsAnalyzed: 12, fundingResolved: 8, ...over,
  });
  const ids = (b: BundleData) => { const t = goodToken(); t.bundle = b; return evaluate(t, safetyCfg).results.filter((r) => !r.pass).map((r) => r.id); };
  const safe = (b: BundleData) => { const t = goodToken(); t.bundle = b; return evaluate(t, safetyCfg).safe; };

  it('pass a clean analysis; no data = n/a pass', () => {
    expect(ids(data())).toEqual([]);
    expect(evaluate(goodToken(), safetyCfg).safe).toBe(true);
  });
  it('hard: insiders still holding a lot', () => {
    expect(ids(data({ insiderHoldingPct: 22 }))).toContain('insider_holdings');
    expect(safe(data({ insiderHoldingPct: 22 }))).toBe(false);
  });
  it('hard: big funding cluster or dev-linked wallets', () => {
    const cl = { funder: 'F', wallets: ['a', 'b'], holdingPct: 14, devLinked: false };
    expect(ids(data({ clusters: [cl], maxClusterPct: 14 }))).toContain('funding_cluster');
    expect(ids(data({ devLinkedPct: 8 }))).toContain('funding_cluster');
  });
  it('failed lookups fail closed under a separate, transient id (not a permanent drop)', () => {
    const f = ids(data({ walletsRequested: 14, walletsAnalyzed: 3 }));
    expect(f).toContain('funding_data');
    expect(f).not.toContain('funding_cluster');
    expect(PERMANENT_FAILURES.has('funding_data')).toBe(false);
    expect(PERMANENT_FAILURES.has('funding_cluster')).toBe(true);
  });
  it('soft: dumped launch bundle and fresh holders only lower the score', () => {
    const t = goodToken();
    t.bundle = data({ freshTop10Ratio: 0.8, early: { complete: true, bundlePct: 38.6, bundleWallets: ['a'], sniperPct: 0, multiWalletTxs: 3, excludedBots: 0 } });
    const v = evaluate(t, safetyCfg);
    expect(v.safe).toBe(true);
    expect(v.results.filter((r) => !r.pass).map((r) => r.id).sort()).toEqual(['bundle_launch', 'fresh_holders']);
  });
});
