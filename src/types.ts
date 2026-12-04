/** Normalised view of a token that every filter and strategy works from. */
export interface TokenSnapshot {
  mint: string;
  symbol: string;
  name: string;
  /** Best (deepest) pair for this token, from DexScreener. */
  market?: MarketData;
  /** On-chain / risk data, from RugCheck. */
  risk?: RiskData;
  /** Round-trip swap simulation, from Jupiter quotes. */
  tradability?: TradabilityData;
  /** Launch context from real-time discovery (absent for aggregator-only sightings). */
  launch?: LaunchInfo;
  fetchedAt: number;
}

export interface LaunchInfo {
  platform: string;
  creator?: string;
  launchedAt?: number;
  graduatedAt?: number;
  devBuySol?: number;
  /** Launches by this creator in the last 24h (observed live + RugCheck history). */
  creatorLaunches24h?: number;
  /** All launches we know of for this creator. */
  creatorKnownLaunches?: number;
  /** Confirmed rugs by this creator (RugCheck rug feed / reports). */
  creatorRugs?: number;
  /** RugCheck flags this creator as a repeat rugger. */
  creatorManyRugged?: boolean;
  /** This token itself appeared in the rug feed. */
  tokenRugged?: boolean;
}

export interface MarketData {
  pairAddress: string;
  dexId: string;
  quoteSymbol: string;
  priceUsd: number;
  liquidityUsd: number;
  fdvUsd: number;
  marketCapUsd: number;
  volumeH1Usd: number;
  volumeH24Usd: number;
  buysH1: number;
  sellsH1: number;
  priceChangeM5Pct: number;
  priceChangeH1Pct: number;
  pairCreatedAt?: number;
  hasSocials: boolean;
  hasWebsite: boolean;
}

export interface Holder {
  address: string;
  owner: string;
  pct: number;
  insider: boolean;
}

export interface RiskItem {
  name: string;
  level: 'danger' | 'warn' | 'info' | string;
  description?: string;
  score?: number;
}

export interface RiskData {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  tokenProgram: string;
  metadataMutable: boolean;
  transferFeePct: number;
  hasPermanentDelegate: boolean;
  hasTransferHook: boolean;
  isNonTransferable: boolean;
  isPausable: boolean;
  scoreNormalised: number;
  risks: RiskItem[];
  rugged: boolean;
  totalHolders: number;
  topHolders: Holder[];
  /** Addresses that belong to pools/AMMs/lockers - excluded from concentration checks. */
  poolAddresses: string[];
  lpLockedPct: number;
  totalMarketLiquidityUsd: number;
  creator?: string;
  creatorBalancePct: number;
  insiderNetworkPct: number;
  launchpad?: string;
}

export interface TradabilityData {
  /** SOL in -> tokens out quote succeeded */
  buyable: boolean;
  /** tokens -> SOL quote succeeded */
  sellable: boolean;
  buyPriceImpactPct: number;
  sellPriceImpactPct: number;
  /** % of SOL lost going SOL -> token -> SOL at our position size (fees + impact + tax). */
  roundTripLossPct: number;
  error?: string;
}

export interface FilterResult {
  id: string;
  pass: boolean;
  /** hard = veto the trade, soft = reduce score only */
  severity: 'hard' | 'soft';
  reason: string;
}

export interface SafetyVerdict {
  mint: string;
  safe: boolean;
  /** 0-100, higher is safer. Informational; `safe` is the gate. */
  score: number;
  results: FilterResult[];
}
