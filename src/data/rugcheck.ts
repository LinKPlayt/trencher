import { getJson } from './http.js';
import { NULL_AUTHORITY } from '../constants.js';
import type { RiskData } from '../types.js';

const BASE = 'https://api.rugcheck.xyz/v1';

/** Subset of the RugCheck /report response we rely on. Everything optional: the API is not versioned. */
export interface RugcheckReport {
  mint?: string;
  tokenProgram?: string;
  creator?: string;
  creatorBalance?: number;
  token?: { mintAuthority: string | null; freezeAuthority: string | null; supply: number; decimals: number };
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  tokenMeta?: { name?: string; symbol?: string; mutable?: boolean };
  token_extensions?: {
    nonTransferable?: boolean;
    permanentDelegate?: unknown;
    transferHook?: unknown;
    pausableConfig?: unknown;
  } | null;
  transferFee?: { pct?: number };
  topHolders?: { address: string; owner: string; pct: number; insider?: boolean }[] | null;
  risks?: { name: string; level: string; description?: string; score?: number }[] | null;
  score_normalised?: number;
  rugged?: boolean;
  totalHolders?: number;
  totalMarketLiquidity?: number;
  markets?: {
    pubkey?: string | null;
    liquidityAAccount?: string;
    liquidityBAccount?: string;
    lp?: { lpLockedPct?: number; lpLockedUSD?: number; quoteUSD?: number };
  }[] | null;
  knownAccounts?: Record<string, { name: string; type: string }> | null;
  insiderNetworks?: { tokenAmount?: number }[] | null;
  launchpad?: { platform?: string } | null;
  /** Other tokens by the same creator (populated for active creators). */
  creatorTokens?: { mint: string; marketCap?: number; createdAt: string }[] | null;
}

export async function getReport(mint: string): Promise<RugcheckReport> {
  return getJson<RugcheckReport>(`${BASE}/tokens/${mint}/report`, { timeoutMs: 20_000, minIntervalMs: 1_000 });
}

const isRevoked = (a: string | null | undefined) => !a || a === NULL_AUTHORITY;

export function normaliseReport(r: RugcheckReport, extraPoolAddresses: string[] = []): RiskData {
  const supply = r.token?.supply ?? 0;

  const pools = new Set<string>(extraPoolAddresses);
  for (const m of r.markets ?? []) {
    for (const a of [m.pubkey, m.liquidityAAccount, m.liquidityBAccount]) if (a) pools.add(a);
  }
  for (const [addr, info] of Object.entries(r.knownAccounts ?? {})) {
    if (info.type === 'AMM' || info.type === 'LOCKER') pools.add(addr);
  }

  // Liquidity-weighted LP lock %. Bonding-curve launchpads report 100% (no LP to pull).
  const markets = r.markets ?? [];
  const totalLiq = markets.reduce((s, m) => s + (m.lp?.quoteUSD ?? 0), 0);
  const lpLockedPct =
    markets.length === 0
      ? 0
      : totalLiq > 0
        ? markets.reduce((s, m) => s + (m.lp?.lpLockedPct ?? 0) * (m.lp?.quoteUSD ?? 0), 0) / totalLiq
        : Math.min(...markets.map((m) => m.lp?.lpLockedPct ?? 0));

  const insiderTokens = (r.insiderNetworks ?? []).reduce((s, n) => s + (n.tokenAmount ?? 0), 0);

  const ext = r.token_extensions ?? {};
  const mintAuthority = r.token?.mintAuthority ?? r.mintAuthority ?? null;
  const freezeAuthority = r.token?.freezeAuthority ?? r.freezeAuthority ?? null;

  return {
    mintAuthority: isRevoked(mintAuthority) ? null : mintAuthority,
    freezeAuthority: isRevoked(freezeAuthority) ? null : freezeAuthority,
    tokenProgram: r.tokenProgram ?? '',
    metadataMutable: r.tokenMeta?.mutable ?? true,
    transferFeePct: r.transferFee?.pct ?? 0,
    hasPermanentDelegate: !!ext.permanentDelegate,
    hasTransferHook: !!ext.transferHook,
    isNonTransferable: !!ext.nonTransferable,
    isPausable: !!ext.pausableConfig,
    scoreNormalised: r.score_normalised ?? 100,
    risks: (r.risks ?? []).map((x) => ({ name: x.name, level: x.level, description: x.description, score: x.score })),
    rugged: !!r.rugged,
    totalHolders: r.totalHolders ?? 0,
    topHolders: (r.topHolders ?? []).map((h) => ({ address: h.address, owner: h.owner, pct: h.pct, insider: !!h.insider })),
    poolAddresses: [...pools],
    lpLockedPct,
    totalMarketLiquidityUsd: r.totalMarketLiquidity ?? 0,
    creator: r.creator,
    creatorBalancePct: supply > 0 ? ((r.creatorBalance ?? 0) / supply) * 100 : 0,
    // Networks can share wallets, so their sums can pass 100%: cap it (it is a share of supply).
    insiderNetworkPct: supply > 0 ? Math.min(100, (insiderTokens / supply) * 100) : 0,
    launchpad: r.launchpad?.platform,
  };
}
