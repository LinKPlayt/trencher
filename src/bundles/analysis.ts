import type { BundleData, EarlyActivity, FundingCluster, Holder } from '../types.js';
import { isFresh, type WalletFunding, type WalletIntel } from './walletIntel.js';
import type { SniperRegistry } from './snipers.js';

export interface BundleInputs {
  early?: EarlyActivity;
  /** Real (non-pool) holders, largest first, with current % of supply. */
  holders: Holder[];
  devWallets: string[];
  funding: Map<string, WalletFunding>;
  isGenericBot: (wallet: string) => boolean;
  /** Fewer txs than this = fresh wallet. */
  freshTxThreshold: number;
  /** How many wallets were looked up (defaults to funding.size). */
  walletsRequested?: number;
}

/**
 * Pure. Combines three views of the same question - "how much of this token do coordinated wallets control?":
 *  1. Early activity: who bought in the creation block (bundle) and the next few slots (snipers).
 *  2. Current holdings of those wallets (from top holders): what can still be dumped on us.
 *  3. Funding graph: wallets sharing a funder (all fresh), or funded by / sharing a funder with the dev.
 */
export function analyzeBundles(i: BundleInputs): BundleData {
  const holding = new Map(i.holders.map((h) => [h.owner, h.pct]));
  const held = (w: string) => holding.get(w) ?? 0;
  const dev = new Set(i.devWallets);

  // ---- 1 + 2: early activity and what those wallets still hold ----
  let early: BundleData['early'];
  const insiders = new Set<string>(dev);
  if (i.early) {
    let bundlePct = 0, sniperPct = 0, excludedBots = 0;
    const bundleWallets: string[] = [];
    for (const b of i.early.buyers) {
      if (b.isDev) continue;
      // Shared-tx buyers are coordinated by construction, even if the wallet also snipes elsewhere.
      if (!b.sharedTx && i.isGenericBot(b.wallet)) { excludedBots++; continue; }
      insiders.add(b.wallet);
      if (b.firstSlotOffset === 0) { bundlePct += b.netPct; bundleWallets.push(b.wallet); }
      else sniperPct += b.netPct;
    }
    early = { complete: i.early.complete, bundlePct: round(bundlePct), bundleWallets, sniperPct: round(sniperPct), multiWalletTxs: i.early.multiWalletTxs, excludedBots };
  }
  const insiderHoldingPct = round([...insiders].reduce((s, w) => s + held(w), 0));

  // ---- 3: funding clusters ----
  const devFunders = new Set<string>();
  for (const d of dev) { const f = i.funding.get(d)?.funder; if (f) devFunders.add(f); }
  const isDevLinked = (w: string, f: WalletFunding | undefined) =>
    !!f?.funder && (dev.has(f.funder) || devFunders.has(f.funder) || [...dev].some((d) => i.funding.get(d)?.funder === w));

  const groups = new Map<string, string[]>();
  for (const [w, f] of i.funding) {
    if (dev.has(w) || !f.funder) continue;
    const g = groups.get(f.funder) ?? [];
    g.push(w);
    groups.set(f.funder, g);
  }
  const earlyBuyers = new Set((i.early?.buyers ?? []).filter((b) => !b.isDev).map((b) => b.wallet));
  const clusters: FundingCluster[] = [];
  for (const [funder, wallets] of groups) {
    const devLinked = wallets.some((w) => isDevLinked(w, i.funding.get(w)));
    // A shared funder alone could be an exchange hot wallet serving unrelated users. Require each wallet to be
    // either fresh (made for this) or an early buyer of THIS token (bundlers reuse wallets, so age alone misses them).
    const suspicious = wallets.every((w) => earlyBuyers.has(w) || isFresh(i.funding.get(w), i.freshTxThreshold));
    if (devLinked || (wallets.length >= 2 && suspicious)) {
      clusters.push({ funder, wallets, holdingPct: round(wallets.reduce((s, w) => s + held(w), 0)), devLinked });
    }
  }
  clusters.sort((a, b) => b.holdingPct - a.holdingPct);
  const devLinkedPct = round(clusters.filter((c) => c.devLinked).reduce((s, c) => s + c.holdingPct, 0));

  const top10 = i.holders.slice(0, 10);
  const checked = top10.filter((h) => i.funding.has(h.owner));
  const fresh = checked.filter((h) => isFresh(i.funding.get(h.owner), i.freshTxThreshold)).length;

  return {
    early,
    insiderHoldingPct,
    clusters,
    maxClusterPct: clusters[0]?.holdingPct ?? 0,
    devLinkedPct,
    freshTop10Ratio: checked.length ? round(fresh / checked.length, 2) : 0,
    walletsRequested: i.walletsRequested ?? i.funding.size,
    walletsAnalyzed: i.funding.size,
    fundingResolved: [...i.funding.values()].filter((f) => f.funder).length,
  };
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Pure: which wallets are worth a funding lookup (bounded RPC cost). */
export function walletsToAnalyze(holders: Holder[], early: EarlyActivity | undefined, devWallets: string[], isGenericBot: (w: string) => boolean, max = 20): string[] {
  const out: string[] = [];
  const add = (w: string) => { if (out.length < max && !out.includes(w)) out.push(w); };
  devWallets.forEach(add);
  holders.slice(0, 10).forEach((h) => add(h.owner));
  for (const b of early?.buyers ?? []) if (!b.isDev && (b.sharedTx || !isGenericBot(b.wallet))) add(b.wallet);
  return out;
}

/** Runs the analysis for one token: picks wallets, resolves funding (cached), computes metrics. */
export class BundleAnalyzer {
  constructor(private intel: WalletIntel, private snipers: SniperRegistry, private freshTxThreshold = 50) {}

  async analyze(holders: Holder[], early: EarlyActivity | undefined, devWallets: string[]): Promise<BundleData> {
    const isGenericBot = (w: string) => this.snipers.isGenericBot(w);
    const wallets = walletsToAnalyze(holders, early, devWallets, isGenericBot);
    const funding = await this.intel.lookup(wallets);
    return analyzeBundles({ early, holders, devWallets, funding, isGenericBot, freshTxThreshold: this.freshTxThreshold, walletsRequested: wallets.length });
  }
}
