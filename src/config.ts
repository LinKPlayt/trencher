import { z } from 'zod';
import { DEFAULT_RPC_FALLBACKS } from './data/rpc.js';

/**
 * Configuration from a plain env object: process.env on Node (see src/node/env.ts),
 * Worker bindings/vars on Cloudflare. No runtime-specific imports here.
 */

const num = (def: number) => z.coerce.number().default(def);
const bool = (def: boolean) => z.enum(['true', 'false']).default(def ? 'true' : 'false').transform((v) => v === 'true');

/** The exact phrase LIVE_TRADING_ACK must contain before real swaps are sent. */
export const LIVE_ACK_PHRASE = 'I_UNDERSTAND_THIS_TRADES_REAL_MONEY';

const schema = z.object({
  TRADING_MODE: z.enum(['paper', 'live']).default('paper'),
  /** Primary Solana RPC. A private one (Helius, Triton, QuickNode) is best; the default is free and keyless. */
  RPC_URL: z.string().url().default('https://solana-rpc.publicnode.com'),
  /** Comma-separated endpoints tried, in order, when the primary blocks us, rate-limits or is down. Empty = none. */
  RPC_FALLBACK_URLS: z.string().default(DEFAULT_RPC_FALLBACKS.join(',')),
  /** Optional separate RPC for sending transactions (e.g. a staked / Jito-enabled endpoint). */
  SEND_RPC_URL: z.string().url().optional(),
  WALLET_KEYPAIR_PATH: z.string().optional(),
  WALLET_PUBLIC_KEY: z.string().optional(),
  /** Base58 (or JSON array) secret key. On Cloudflare set it with `wrangler secret put`. */
  WALLET_SECRET_KEY: z.string().optional(),
  LIVE_TRADING_ACK: z.string().optional(),
  PAPER_STARTING_SOL: num(5),
  /** Extra slippage applied to every paper fill on top of the Jupiter quote (real fills land worse than quotes). */
  PAPER_EXTRA_SLIPPAGE_PCT: num(1.5),

  // ---- Sizing / portfolio limits ----
  POSITION_SIZE_SOL: num(0.1),
  /** Scale size by strategy conviction: 0.5x at conviction 0, 1.5x at conviction 1. */
  SIZE_BY_CONVICTION: bool(true),
  MAX_OPEN_POSITIONS: num(3),
  /** Total SOL cost across open positions. */
  MAX_EXPOSURE_SOL: num(0.3),
  MAX_DAILY_LOSS_SOL: num(0.5),
  MAX_ENTRIES_PER_DAY: num(12),
  /** After this many consecutive losing trades, pause entries for LOSS_STREAK_COOLDOWN_MINUTES. */
  LOSS_STREAK_LIMIT: num(3),
  LOSS_STREAK_COOLDOWN_MINUTES: num(120),
  SLIPPAGE_BPS: num(300),

  // ---- Exits ----
  STOP_LOSS_PCT: num(25),
  /** "gainPct:fractionToSell" ladder, e.g. 50:0.5,150:0.5 = sell half at +50%, half of the rest at +150%. */
  TAKE_PROFIT_LEVELS: z.string().default('50:0.5,150:0.5'),
  /** Legacy single take-profit (used only when TAKE_PROFIT_LEVELS is empty). */
  TAKE_PROFIT_PCT: num(50),
  /** After the first take-profit fills, the stop moves to entry (can't turn a winner into a loser). */
  BREAKEVEN_AFTER_TP: bool(true),
  /** Trailing stop: once up TRAILING_ACTIVATE_PCT, exit on a TRAILING_STOP_PCT drop from the peak. 0 = off. */
  TRAILING_ACTIVATE_PCT: num(40),
  TRAILING_STOP_PCT: num(25),
  MAX_HOLD_MINUTES: num(120),
  /** Momentum-decay exit: after this long, exit if the position moved less than STALE_MAX_MOVE_PCT either way. 0 = off. */
  STALE_AFTER_MINUTES: num(45),
  STALE_MAX_MOVE_PCT: num(10),
  /** Exit if pool liquidity falls this much below its level at entry (LP pull in progress). 0 = off. */
  LIQUIDITY_DROP_EXIT_PCT: num(35),

  // ---- Market regime ----
  /** Halve size / stop entries when SOL dumps or the launch market goes cold. */
  REGIME_FILTER: bool(true),
  REGIME_SOL_CAUTION_PCT: num(3),
  REGIME_SOL_RISKOFF_PCT: num(6),
  REGIME_COLD_MEDIAN_X60: num(0.8),

  // ---- Safety filters ----
  MIN_LIQUIDITY_USD: num(10_000),
  /** Most rugs happen in the first 1-2 hours after launch (docs/STRATEGY.md, "Why these rules"). */
  MIN_TOKEN_AGE_MINUTES: num(90),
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
  BUNDLE_ANALYSIS: bool(true),
  MAX_BUNDLE_PCT: num(10),
  MAX_INSIDER_HOLDING_PCT: num(15),
  /** Share of top-10 holders that are brand-new wallets above which a token is refused (0-1). Over 50% is a warning. */
  MAX_FRESH_TOP10: z.coerce.number().min(0.5).max(1).default(0.8),
  MAX_CLUSTER_PCT: num(10),
  MAX_DEV_LINKED_PCT: num(5),
  FRESH_WALLET_TXS: num(50),
  EARLY_WINDOW_SLOTS: num(2),
  GENERIC_SNIPER_CREATORS: num(5),
  /** Rebuild early trades from blocks over RPC when the live chain stream didn't see a launch. */
  EARLY_FROM_BLOCKS: bool(true),
  RPC_MAX_RPS: num(4),
  /** Re-read the mint account on-chain right before every buy (authorities, Token-2022 traps). */
  ONCHAIN_PREBUY_CHECK: bool(true),
  /** Second security opinion from GoPlus (free API), next to RugCheck. Any red flag vetoes the trade. */
  GOPLUS_CHECK: bool(true),
  MIN_MINUTES_TO_GRADUATE: num(10),
  MAX_DEV_BUY_SOL: num(3),

  // ---- Discovery ----
  DISCOVERY_SOURCES: z.string().default('pumpportal,chain,dexscreener'),
  PUMPPORTAL_WS_URL: z.string().default('wss://pumpportal.fun/api/data'),
  RPC_WS_URL: z.string().optional(),
  ENTRY_ON_BONDING_CURVE: bool(false),
  WATCHLIST_MAX_ENTRIES: num(50_000),
  MAX_SCREENS_PER_TICK: num(6),
  RUG_FEED: bool(true),
  DB_PATH: z.string().default('data/trencher.db'),

  // ---- Measurement ----
  /** Follow every screened token's price afterwards (+15m/+1h/+4h), traded or not. */
  SHADOW_TRACKING: bool(true),

  // ---- Strategy ----
  /** "momentum" (fixed rules) or "adaptive" (learns from this bot's own outcomes; free, no external API). Any other value means momentum. */
  STRATEGY: z.string().default('momentum').transform((v) => (v.trim() === 'adaptive' ? 'adaptive' as const : 'momentum' as const)),
  /** Finished shadow outcomes the adaptive strategy needs before it may decide. */
  ADAPTIVE_MIN_SAMPLES: num(60),

  // ---- Graduation play (docs/RESEARCH.md, round 2) ----
  /**
   * Buy pump.fun tokens whose bonding curve just crossed GRADUATION_ENTRY_PCT, sell a minute after they graduate.
   * Runs next to the main strategy with its own slots and daily cap; shares the kill switch, pause, daily loss limit
   * and (live) paper-proof gate. Can also be switched on and off in the app.
   * Unset: off. It passed its cohort D holdout only with a backtest that sold stopped trades at exactly the stop price;
   * with stops filled the way the app's own paper plays fill, it failed the cohort E holdout fixed in advance
   * (research/curve/PREREGISTERED_E.md, docs/RESEARCH.md). Still available here and in the app, for paper testing.
   */
  GRADUATION_PLAY: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  GRADUATION_ENTRY_PCT: z.coerce.number().min(50).max(98).default(90),
  GRADUATION_STOP_PCT: z.coerce.number().min(5).max(60).default(25),
  GRADUATION_MAX_MINUTES: z.coerce.number().min(5).max(240).default(60),
  GRADUATION_EXIT_DELAY_SECONDS: z.coerce.number().min(0).max(900).default(60),
  GRADUATION_POSITION_SOL: num(0.1),
  GRADUATION_MAX_OPEN: z.coerce.number().int().min(1).max(10).default(2),
  GRADUATION_MAX_ENTRIES_PER_DAY: z.coerce.number().int().min(1).max(500).default(40),

  // ---- Live execution ----
  /** Per-trade ceiling in live mode (code caps it further, see HARD_LIMITS in execution/live.ts). */
  LIVE_MAX_TRADE_SOL: num(0.05),
  LIVE_MAX_DAILY_SPEND_SOL: num(0.5),
  PRIORITY_FEE_MAX_LAMPORTS: num(1_000_000),
  /**
   * Live mode opens no position until paper trading on this same database has passed the trading checks of the
   * go-live checklist (enough trades over enough days, net profit, profit factor, not one lucky trade, drawdown).
   * Exits always run. Turning this off means trading real money on an unproven strategy.
   */
  LIVE_REQUIRE_PAPER_PROOF: bool(true),

  // ---- Alerts ----
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  ALERT_LEVEL: z.enum(['all', 'important']).default('all'),

  // ---- Engine ----
  LOOP_INTERVAL_SECONDS: num(15),
  /** While holding positions, check them (only them) this often, so stops react faster. 0 = every loop only. */
  POSITION_CHECK_SECONDS: z.coerce.number().min(0).max(60).default(7),
  /** Cloudflare plan the Worker runs on. "free" keeps each run under the Free plan's 50 outbound requests. */
  CLOUDFLARE_PLAN: z.enum(['free', 'paid']).default('free'),
  /** Max outbound requests per engine run on Cloudflare. Default: 40 on free, 900 on paid. */
  SUBREQUEST_BUDGET: z.coerce.number().int().min(10).max(9_000).optional(),
  JUPITER_API_URL: z.string().url().default('https://lite-api.jup.ag/swap/v1'),
  JUPITER_API_KEY: z.string().optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface TakeProfitLevel { gainPct: number; sellFraction: number }

export function parseTakeProfitLevels(spec: string, fallbackPct: number): TakeProfitLevel[] {
  const levels = spec.split(',').map((x) => x.trim()).filter(Boolean).map((part) => {
    const [g, f] = part.split(':');
    const gainPct = Number(g);
    const sellFraction = f === undefined ? 1 : Number(f);
    if (!(gainPct > 0) || !(sellFraction > 0 && sellFraction <= 1)) throw new Error(`bad TAKE_PROFIT_LEVELS entry "${part}"`);
    return { gainPct, sellFraction };
  });
  if (levels.length === 0) return fallbackPct > 0 ? [{ gainPct: fallbackPct, sellFraction: 1 }] : [];
  return levels.sort((a, b) => a.gainPct - b.gainPct);
}

export function loadConfig(rawEnv: Record<string, unknown>) {
  // Empty strings mean "unset" so defaults apply; only strings/numbers/booleans are config.
  const env = Object.fromEntries(
    Object.entries(rawEnv).filter(([, v]) => (typeof v === 'string' && v !== '') || typeof v === 'number' || typeof v === 'boolean').map(([k, v]) => [k, String(v)]),
  );
  const p = schema.parse(env);

  return {
    mode: p.TRADING_MODE,
    rpcUrl: p.RPC_URL,
    /** Primary first, then fallbacks (deduplicated). */
    rpcUrls: [...new Set([p.RPC_URL, ...p.RPC_FALLBACK_URLS.split(',').map((x) => x.trim()).filter(Boolean)])],
    sendRpcUrl: p.SEND_RPC_URL ?? p.RPC_URL,
    wallet: {
      keypairPath: p.WALLET_KEYPAIR_PATH,
      publicKey: p.WALLET_PUBLIC_KEY,
      secretKey: p.WALLET_SECRET_KEY,
      paperStartingSol: p.PAPER_STARTING_SOL,
      paperExtraSlippagePct: p.PAPER_EXTRA_SLIPPAGE_PCT,
    },
    live: {
      acknowledged: p.LIVE_TRADING_ACK === LIVE_ACK_PHRASE,
      maxTradeSol: p.LIVE_MAX_TRADE_SOL,
      maxDailySpendSol: p.LIVE_MAX_DAILY_SPEND_SOL,
      priorityFeeMaxLamports: p.PRIORITY_FEE_MAX_LAMPORTS,
      requirePaperProof: p.LIVE_REQUIRE_PAPER_PROOF,
    },
    risk: {
      positionSizeSol: p.POSITION_SIZE_SOL,
      sizeByConviction: p.SIZE_BY_CONVICTION,
      maxOpenPositions: p.MAX_OPEN_POSITIONS,
      maxExposureSol: p.MAX_EXPOSURE_SOL,
      maxDailyLossSol: p.MAX_DAILY_LOSS_SOL,
      maxEntriesPerDay: p.MAX_ENTRIES_PER_DAY,
      lossStreakLimit: p.LOSS_STREAK_LIMIT,
      lossStreakCooldownMinutes: p.LOSS_STREAK_COOLDOWN_MINUTES,
      slippageBps: p.SLIPPAGE_BPS,
      stopLossPct: p.STOP_LOSS_PCT,
      takeProfitLevels: parseTakeProfitLevels(p.TAKE_PROFIT_LEVELS, p.TAKE_PROFIT_PCT),
      breakevenAfterTp: p.BREAKEVEN_AFTER_TP,
      trailingActivatePct: p.TRAILING_ACTIVATE_PCT,
      trailingStopPct: p.TRAILING_STOP_PCT,
      maxHoldMinutes: p.MAX_HOLD_MINUTES,
      staleAfterMinutes: p.STALE_AFTER_MINUTES,
      staleMaxMovePct: p.STALE_MAX_MOVE_PCT,
      liquidityDropExitPct: p.LIQUIDITY_DROP_EXIT_PCT,
    },
    regime: {
      enabled: p.REGIME_FILTER,
      solCautionPct: p.REGIME_SOL_CAUTION_PCT,
      solRiskOffPct: p.REGIME_SOL_RISKOFF_PCT,
      coldMedianX60: p.REGIME_COLD_MEDIAN_X60,
    },
    safety: {
      minLiquidityUsd: p.MIN_LIQUIDITY_USD,
      minTokenAgeMinutes: p.MIN_TOKEN_AGE_MINUTES,
      maxTokenAgeHours: p.MAX_TOKEN_AGE_HOURS,
      maxTop10HolderPct: p.MAX_TOP10_HOLDER_PCT,
      maxSingleHolderPct: p.MAX_SINGLE_HOLDER_PCT,
      minLpLockedPct: p.MIN_LP_LOCKED_PCT,
      maxRugcheckScoreNormalised: p.MAX_RUGCHECK_SCORE_NORMALISED,
      maxInsiderNetworkPct: p.MAX_INSIDER_NETWORK_PCT,
      maxRoundTripLossPct: p.MAX_ROUNDTRIP_LOSS_PCT,
      maxPriceImpactPct: p.MAX_PRICE_IMPACT_PCT,
      minHolders: p.MIN_HOLDERS,
      maxCreatorLaunches24h: p.MAX_CREATOR_LAUNCHES_24H,
      maxCreatorRugs: p.MAX_CREATOR_RUGS,
      maxBundlePct: p.MAX_BUNDLE_PCT,
      maxInsiderHoldingPct: p.MAX_INSIDER_HOLDING_PCT,
      maxClusterPct: p.MAX_CLUSTER_PCT,
      maxFreshTop10: p.MAX_FRESH_TOP10,
      maxDevLinkedPct: p.MAX_DEV_LINKED_PCT,
      minMinutesToGraduate: p.MIN_MINUTES_TO_GRADUATE,
      maxDevBuySol: p.MAX_DEV_BUY_SOL,
      onchainPrebuyCheck: p.ONCHAIN_PREBUY_CHECK,
      goplusCheck: p.GOPLUS_CHECK,
    },
    discovery: {
      sources: p.DISCOVERY_SOURCES.split(',').map((x) => x.trim()).filter(Boolean),
      pumpPortalWsUrl: p.PUMPPORTAL_WS_URL,
      rpcWsUrl: p.RPC_WS_URL ?? p.RPC_URL.replace(/^http/, 'ws'),
      entryOnBondingCurve: p.ENTRY_ON_BONDING_CURVE,
      watchlistMaxEntries: p.WATCHLIST_MAX_ENTRIES,
      maxScreensPerTick: p.MAX_SCREENS_PER_TICK,
      rugFeed: p.RUG_FEED,
    },
    dbPath: p.DB_PATH,
    bundles: {
      enabled: p.BUNDLE_ANALYSIS,
      freshWalletTxs: p.FRESH_WALLET_TXS,
      earlyWindowSlots: p.EARLY_WINDOW_SLOTS,
      earlyFromBlocks: p.EARLY_FROM_BLOCKS,
      genericSniperCreators: p.GENERIC_SNIPER_CREATORS,
      rpcMaxRps: p.RPC_MAX_RPS,
    },
    journal: { shadowTracking: p.SHADOW_TRACKING },
    strategy: {
      kind: p.STRATEGY,
      adaptiveMinSamples: p.ADAPTIVE_MIN_SAMPLES,
    },
    graduation: {
      enabled: p.GRADUATION_PLAY ?? false,
      entryPct: p.GRADUATION_ENTRY_PCT,
      stopPct: p.GRADUATION_STOP_PCT,
      maxMinutes: p.GRADUATION_MAX_MINUTES,
      exitDelaySeconds: p.GRADUATION_EXIT_DELAY_SECONDS,
      positionSol: p.GRADUATION_POSITION_SOL,
      maxOpen: p.GRADUATION_MAX_OPEN,
      maxEntriesPerDay: p.GRADUATION_MAX_ENTRIES_PER_DAY,
    },
    alerts: {
      webhookUrl: p.ALERT_WEBHOOK_URL,
      telegramBotToken: p.TELEGRAM_BOT_TOKEN,
      telegramChatId: p.TELEGRAM_CHAT_ID,
      level: p.ALERT_LEVEL,
    },
    engine: {
      loopIntervalSeconds: p.LOOP_INTERVAL_SECONDS,
      positionCheckSeconds: p.POSITION_CHECK_SECONDS,
      cloudflarePlan: p.CLOUDFLARE_PLAN,
      subrequestBudget: p.SUBREQUEST_BUDGET ?? (p.CLOUDFLARE_PLAN === 'free' ? 40 : 900),
      jupiterApiUrl: p.JUPITER_API_URL,
      jupiterApiKey: p.JUPITER_API_KEY,
      logLevel: p.LOG_LEVEL,
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;
export type SafetyConfig = Config['safety'];
export type RiskConfig = Config['risk'];
