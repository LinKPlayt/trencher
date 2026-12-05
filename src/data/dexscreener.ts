import { getJson } from './http.js';
import type { MarketData } from '../types.js';

const BASE = 'https://api.dexscreener.com';

export interface DsPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceUsd?: string;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  volume?: { h1?: number; h24?: number };
  txns?: { h1?: { buys: number; sells: number } };
  priceChange?: { m5?: number; h1?: number };
  pairCreatedAt?: number;
  info?: { imageUrl?: string; websites?: unknown[]; socials?: unknown[] };
}

interface DsProfile {
  chainId: string;
  tokenAddress: string;
}

/** Newest token profiles / boosts on Solana - a cheap discovery feed. */
export async function discoverNewSolanaTokens(): Promise<string[]> {
  const [profiles, boosts] = await Promise.allSettled([
    getJson<DsProfile[]>(`${BASE}/token-profiles/latest/v1`),
    getJson<DsProfile[]>(`${BASE}/token-boosts/latest/v1`),
  ]);
  const mints = new Set<string>();
  for (const r of [profiles, boosts]) {
    if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
    for (const p of r.value) if (p.chainId === 'solana') mints.add(p.tokenAddress);
  }
  return [...mints];
}

export async function getPairs(mint: string): Promise<DsPair[]> {
  const pairs = await getJson<DsPair[]>(`${BASE}/tokens/v1/solana/${mint}`);
  return Array.isArray(pairs) ? pairs : [];
}

/** Pairs for up to 30 mints in one request. Returns mint -> pairs where the mint is the base token. */
export async function getPairsBatch(mints: string[]): Promise<Map<string, DsPair[]>> {
  const out = new Map<string, DsPair[]>(mints.map((m) => [m, []]));
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const pairs = await getJson<DsPair[]>(`${BASE}/tokens/v1/solana/${chunk.join(',')}`);
    for (const p of Array.isArray(pairs) ? pairs : []) out.get(p.baseToken.address)?.push(p);
  }
  return out;
}

/** Token logos are only used from DexScreener's own CDN (the app's CSP allows nothing else). */
export function safeImageUrl(u: unknown): string | undefined {
  if (typeof u !== 'string') return undefined;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && /(^|\.)dexscreener\.com$/.test(url.hostname) ? url.toString() : undefined;
  } catch { return undefined; }
}

/** Picks the deepest-liquidity pair where `mint` is the base token. */
export function bestMarket(mint: string, pairs: DsPair[]): { market?: MarketData; symbol?: string; name?: string } {
  const own = pairs.filter((p) => p.chainId === 'solana' && p.baseToken.address === mint);
  if (own.length === 0) return {};
  // DexScreener sometimes omits liquidity for bonding curves; fall back to 0.
  own.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  const p = own[0]!;
  return {
    symbol: p.baseToken.symbol,
    name: p.baseToken.name,
    market: {
      pairAddress: p.pairAddress,
      dexId: p.dexId,
      quoteSymbol: p.quoteToken.symbol,
      priceUsd: Number(p.priceUsd ?? 0),
      liquidityUsd: p.liquidity?.usd ?? 0,
      fdvUsd: p.fdv ?? 0,
      marketCapUsd: p.marketCap ?? 0,
      volumeH1Usd: p.volume?.h1 ?? 0,
      volumeH24Usd: p.volume?.h24 ?? 0,
      buysH1: p.txns?.h1?.buys ?? 0,
      sellsH1: p.txns?.h1?.sells ?? 0,
      priceChangeM5Pct: p.priceChange?.m5 ?? 0,
      priceChangeH1Pct: p.priceChange?.h1 ?? 0,
      pairCreatedAt: p.pairCreatedAt,
      hasSocials: (p.info?.socials?.length ?? 0) > 0,
      hasWebsite: (p.info?.websites?.length ?? 0) > 0,
      imageUrl: safeImageUrl(p.info?.imageUrl),
    },
  };
}
