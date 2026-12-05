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
  /** Bundle / funding-cluster analysis. */
  bundle?: BundleData;
  /** Independent security check (GoPlus), next to RugCheck. */
  security2?: SecondOpinion;
  fetchedAt: number;
}

/** A second security source's verdict. `indexed: false` = unavailable or not indexed yet (not a pass, not a fail). */
export interface SecondOpinion {
  source: 'goplus';
  indexed: boolean;
  /** Red flags: any one vetoes the trade. */
  flags: string[];
  warnings: string[];
  error?: string;
}

/** One wallet's buying in the first blocks after a launch. */
export interface EarlyBuyer {
  wallet: string;
  /** Slots after the create slot of this wallet's first buy (0 = same block as creation). */
  firstSlotOffset: number;
  /** % of total supply bought within the window (net of sells in the window). */
  netPct: number;
  isDev: boolean;
  /** Bought in a transaction where another wallet also bought: coordinated by construction. */
  sharedTx: boolean;
}

/** Raw record of the first blocks after a launch (chain source). Generic-bot exclusion happens at analysis. */
export interface EarlyActivity {
  createSlot: number;
  windowSlots: number;
  /** False if the chain stream reconnected during the window (some trades may be missing). */
  complete: boolean;
  buyers: EarlyBuyer[];
  /** Transactions in which 2+ distinct wallets bought. */
  multiWalletTxs: number;
}

export interface FundingCluster {
  funder: string;
  wallets: string[];
  /** % of supply these wallets hold now (from top holders). */
  holdingPct: number;
  /** Funded by, or sharing a funder with, the dev. */
  devLinked: boolean;
}

/** Bundle / sniper / funding-cluster analysis, computed at screening time. */
export interface BundleData {
  early?: {
    complete: boolean;
    /** % of supply bought in the creation block by non-dev, non-generic-bot wallets. */
    bundlePct: number;
    bundleWallets: string[];
    /** % bought in the following slots of the window by non-dev, non-generic-bot wallets. */
    sniperPct: number;
    multiWalletTxs: number;
    excludedBots: number;
  };
  /** % of supply held NOW by dev + bundle + sniper wallets. */
  insiderHoldingPct: number;
  clusters: FundingCluster[];
  maxClusterPct: number;
  devLinkedPct: number;
  /** Share of the top-10 real holders that are fresh wallets. */
  freshTop10Ratio: number;
  /** Wallets we asked about / got an answer for (lookups can fail under RPC rate limits). */
  walletsRequested: number;
  walletsAnalyzed: number;
  fundingResolved: number;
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
  /** Token logo (DexScreener CDN only). */
  imageUrl?: string;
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
