import 'dotenv/config';
import { z } from 'zod';

const num = (def: number) => z.coerce.number().default(def);

const schema = z.object({
  TRADING_MODE: z.enum(['paper', 'live']).default('paper'),
  RPC_URL: z.string().url().default('https://api.mainnet-beta.solana.com'),
  WALLET_KEYPAIR_PATH: z.string().optional(),
  WALLET_PUBLIC_KEY: z.string().optional(),
  PAPER_STARTING_SOL: num(5),

  POSITION_SIZE_SOL: num(0.1),
  MAX_OPEN_POSITIONS: num(3),
  MAX_DAILY_LOSS_SOL: num(0.5),
  TAKE_PROFIT_PCT: num(50),
  STOP_LOSS_PCT: num(25),
  MAX_HOLD_MINUTES: num(120),
  SLIPPAGE_BPS: num(300),

  MIN_LIQUIDITY_USD: num(10_000),
  MIN_TOKEN_AGE_MINUTES: num(10),
  MAX_TOKEN_AGE_HOURS: num(72),
  MAX_TOP10_HOLDER_PCT: num(30),
  MAX_SINGLE_HOLDER_PCT: num(10),
  MIN_LP_LOCKED_PCT: num(90),
  MAX_RUGCHECK_SCORE_NORMALISED: num(40),
  MAX_INSIDER_NETWORK_PCT: num(10),
  MAX_ROUNDTRIP_LOSS_PCT: num(10),
  MAX_PRICE_IMPACT_PCT: num(5),
  MIN_HOLDERS: num(150),
  MAX_CREATOR_LAUNCHES_24H: num(2),
  MAX_CREATOR_RUGS: num(0),
  BUNDLE_ANALYSIS: z.enum(['true', 'false']).default('true'),
  MAX_BUNDLE_PCT: num(10),
  MAX_INSIDER_HOLDING_PCT: num(15),
  MAX_CLUSTER_PCT: num(10),
  MAX_DEV_LINKED_PCT: num(5),
  FRESH_WALLET_TXS: num(50),
  EARLY_WINDOW_SLOTS: num(2),
  GENERIC_SNIPER_CREATORS: num(5),
  RPC_MAX_RPS: num(4),
  MIN_MINUTES_TO_GRADUATE: num(10),
  MAX_DEV_BUY_SOL: num(3),

  DISCOVERY_SOURCES: z.string().default('pumpportal,chain,dexscreener'),
  PUMPPORTAL_WS_URL: z.string().default('wss://pumpportal.fun/api/data'),
  RPC_WS_URL: z.string().optional(),
  ENTRY_ON_BONDING_CURVE: z.enum(['true', 'false']).default('false'),
  WATCHLIST_MAX_ENTRIES: num(50_000),
  MAX_SCREENS_PER_TICK: num(6),
  RUG_FEED: z.enum(['true', 'false']).default('true'),
  DB_PATH: z.string().default('data/trencher.db'),

  LOOP_INTERVAL_SECONDS: num(15),
  JUPITER_API_URL: z.string().url().default('https://lite-api.jup.ag/swap/v1'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

// Treat empty strings in .env as "unset" so defaults apply.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([, v]) => v !== undefined && v !== ''),
);

const parsed = schema.parse(env);

export const config = {
  mode: parsed.TRADING_MODE,
  rpcUrl: parsed.RPC_URL,
  wallet: {
    keypairPath: parsed.WALLET_KEYPAIR_PATH,
    publicKey: parsed.WALLET_PUBLIC_KEY,
    paperStartingSol: parsed.PAPER_STARTING_SOL,
  },
  risk: {
    positionSizeSol: parsed.POSITION_SIZE_SOL,
    maxOpenPositions: parsed.MAX_OPEN_POSITIONS,
    maxDailyLossSol: parsed.MAX_DAILY_LOSS_SOL,
    takeProfitPct: parsed.TAKE_PROFIT_PCT,
    stopLossPct: parsed.STOP_LOSS_PCT,
    maxHoldMinutes: parsed.MAX_HOLD_MINUTES,
    slippageBps: parsed.SLIPPAGE_BPS,
  },
  safety: {
    minLiquidityUsd: parsed.MIN_LIQUIDITY_USD,
    minTokenAgeMinutes: parsed.MIN_TOKEN_AGE_MINUTES,
    maxTokenAgeHours: parsed.MAX_TOKEN_AGE_HOURS,
    maxTop10HolderPct: parsed.MAX_TOP10_HOLDER_PCT,
    maxSingleHolderPct: parsed.MAX_SINGLE_HOLDER_PCT,
    minLpLockedPct: parsed.MIN_LP_LOCKED_PCT,
    maxRugcheckScoreNormalised: parsed.MAX_RUGCHECK_SCORE_NORMALISED,
    maxInsiderNetworkPct: parsed.MAX_INSIDER_NETWORK_PCT,
    maxRoundTripLossPct: parsed.MAX_ROUNDTRIP_LOSS_PCT,
    maxPriceImpactPct: parsed.MAX_PRICE_IMPACT_PCT,
    minHolders: parsed.MIN_HOLDERS,
    maxCreatorLaunches24h: parsed.MAX_CREATOR_LAUNCHES_24H,
    maxCreatorRugs: parsed.MAX_CREATOR_RUGS,
    maxBundlePct: parsed.MAX_BUNDLE_PCT,
    maxInsiderHoldingPct: parsed.MAX_INSIDER_HOLDING_PCT,
    maxClusterPct: parsed.MAX_CLUSTER_PCT,
    maxDevLinkedPct: parsed.MAX_DEV_LINKED_PCT,
    minMinutesToGraduate: parsed.MIN_MINUTES_TO_GRADUATE,
    maxDevBuySol: parsed.MAX_DEV_BUY_SOL,
  },
  discovery: {
    sources: parsed.DISCOVERY_SOURCES.split(',').map((x) => x.trim()).filter(Boolean),
    pumpPortalWsUrl: parsed.PUMPPORTAL_WS_URL,
    rpcWsUrl: parsed.RPC_WS_URL ?? parsed.RPC_URL.replace(/^http/, 'ws'),
    entryOnBondingCurve: parsed.ENTRY_ON_BONDING_CURVE === 'true',
    watchlistMaxEntries: parsed.WATCHLIST_MAX_ENTRIES,
    maxScreensPerTick: parsed.MAX_SCREENS_PER_TICK,
    rugFeed: parsed.RUG_FEED === 'true',
  },
  dbPath: parsed.DB_PATH,
  bundles: {
    enabled: parsed.BUNDLE_ANALYSIS === 'true',
    freshWalletTxs: parsed.FRESH_WALLET_TXS,
    earlyWindowSlots: parsed.EARLY_WINDOW_SLOTS,
    genericSniperCreators: parsed.GENERIC_SNIPER_CREATORS,
    rpcMaxRps: parsed.RPC_MAX_RPS,
  },
  engine: {
    loopIntervalSeconds: parsed.LOOP_INTERVAL_SECONDS,
    jupiterApiUrl: parsed.JUPITER_API_URL,
    logLevel: parsed.LOG_LEVEL,
  },
};

export type Config = typeof config;
export type SafetyConfig = Config['safety'];
export type RiskConfig = Config['risk'];
