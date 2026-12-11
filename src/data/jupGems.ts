import { getJson } from './http.js';

/**
 * Jupiter's public token data API (same provider as quotes and swaps, free, no key): pump.fun tokens still on their
 * bonding curve, with how far along the curve they are. Used by the graduation play (strategy/graduation.ts).
 */
const BASE = 'https://datapi.jup.ag';
const SOL = 'So11111111111111111111111111111111111111112';
const ICON_HOST = 'https://static.datapi.jup.ag/';

export interface CurveToken {
  mint: string;
  symbol: string;
  name: string;
  /** Share of the curve's tokens sold, 0-100. 100 = complete (migrating or migrated). */
  progressPct: number;
  /** The curve's quote asset: only SOL-quoted curves are traded. */
  quoteMint: string;
  createdAt: number;
  graduatedAt?: number;
  mcapUsd?: number;
  holders?: number;
  imageUrl?: string;
  /** Whole tokens. A standard pump.fun curve mints 1 billion; other curve designs (e.g. 2 billion) price differently. */
  totalSupply?: number;
  circSupply?: number;
  /** USD traded (buys + sells) in Jupiter's rolling last 5 minutes. */
  volume5mUsd?: number;
}

export interface CurveStatus {
  progressPct?: number;
  graduatedAt?: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const time = (v: unknown) => {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};

interface RawPool {
  id?: string; dex?: string; quoteAsset?: string; createdAt?: string; bondingCurve?: number;
  baseAsset?: { id?: string; symbol?: string; name?: string; icon?: string; mcap?: number; holderCount?: number; graduatedAt?: string; createdAt?: string; totalSupply?: number; circSupply?: number;
    stats5m?: { buyVolume?: number; sellVolume?: number } };
}

const volume5m = (s?: { buyVolume?: number; sellVolume?: number }) => {
  const buy = num(s?.buyVolume), sell = num(s?.sellVolume);
  return buy === undefined && sell === undefined ? undefined : (buy ?? 0) + (sell ?? 0);
};

export function parsePools(pools: unknown): CurveToken[] {
  if (!Array.isArray(pools)) return [];
  const out: CurveToken[] = [];
  for (const p of pools as RawPool[]) {
    const b = p?.baseAsset;
    const progress = num(p?.bondingCurve);
    const createdAt = time(b?.createdAt) ?? time(p?.createdAt);
    if (!b?.id || p.dex !== 'pump.fun' || progress === undefined || createdAt === undefined) continue;
    out.push({
      mint: b.id, symbol: String(b.symbol ?? '?').slice(0, 20), name: String(b.name ?? '?').slice(0, 60),
      progressPct: progress, quoteMint: String(p.quoteAsset ?? ''), createdAt,
      graduatedAt: time(b.graduatedAt), mcapUsd: num(b.mcap), holders: num(b.holderCount),
      // Only Jupiter's own icon host: the dashboard's content security policy blocks any other.
      imageUrl: typeof b.icon === 'string' && b.icon.startsWith(ICON_HOST) ? b.icon : undefined,
      totalSupply: num(b.totalSupply), circSupply: num(b.circSupply),
      volume5mUsd: volume5m(b.stats5m),
    });
  }
  return out;
}

/**
 * Pump.fun curves between minPct and maxPct that traded in the last 5 minutes (stale curves stuck near the top would
 * otherwise fill the list, which Jupiter caps at 30, sorted by progress). One request.
 */
export async function nearGraduation(minPct: number, maxPct: number, minVolume5mUsd = 300): Promise<CurveToken[]> {
  const res = await getJson<{ aboutToGraduate?: { pools?: unknown } }>(`${BASE}/v1/pools/gems`, {
    minIntervalMs: 300, timeoutMs: 8_000, retries: 1,
    body: { aboutToGraduate: { launchpads: ['pump.fun'], minBondingCurve: minPct, maxBondingCurve: maxPct, minVolume5m: minVolume5mUsd } },
  });
  return parsePools(res.aboutToGraduate?.pools).filter((t) => t.quoteMint === SOL);
}

/** Curve progress and graduation time for up to 50 tokens. One request. */
export async function curveStatus(mints: string[]): Promise<Map<string, CurveStatus>> {
  const out = new Map<string, CurveStatus>();
  if (mints.length === 0) return out;
  const res = await getJson<unknown>(`${BASE}/v1/assets/search?query=${mints.slice(0, 50).join(',')}`, { minIntervalMs: 300, timeoutMs: 8_000, retries: 1 });
  if (!Array.isArray(res)) return out;
  for (const x of res as { id?: string; bondingCurve?: number; graduatedAt?: string }[]) {
    if (x?.id) out.set(x.id, { progressPct: num(x.bondingCurve), graduatedAt: time(x.graduatedAt) });
  }
  return out;
}
