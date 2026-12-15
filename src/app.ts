import { Alerter } from './alerts.js';
import type { Config } from './config.js';
import { Controls } from './control/controls.js';
import { Overrides } from './control/overrides.js';
import { costOf, exitParamsOf, runLab, type StrategyLab } from './journal/lab.js';
import { paperProof, strategyStats, type PaperProof, type TradeStats } from './journal/report.js';
import { curveStatus, nearGraduation } from './data/jupGems.js';
import { GRADUATION_STRATEGY, GraduationPlay } from './strategy/graduation.js';
import { SolPrice } from './data/solPrice.js';
import { History } from './journal/history.js';
import { DailyRecap } from './journal/recap.js';
import { PushHub } from './push/hub.js';
import { MarketRegime } from './risk/regime.js';
import { JupiterClient } from './data/jupiter.js';
import { SolanaRpc } from './data/rpc.js';
import { createDiscovery, type Discovery } from './discovery/index.js';
import { Engine } from './engine.js';
import type { Executor } from './execution/executor.js';
import { LiveExecutor } from './execution/live.js';
import { PaperExecutor } from './execution/paper.js';
import { Signer } from './execution/signer.js';
import { Journal, OutcomeTracker } from './journal/journal.js';
import { log, setLogLevel } from './logger.js';
import { PAPER_MAX_SOL, Portfolio, type CapitalEvent } from './portfolio/portfolio.js';
import { sleep } from './data/http.js';
import { looksLikeSecret, parseAddress, WalletReader, type WalletSource, type WalletToken } from './wallet/wallet.js';
import { HARD_LIMITS } from './execution/live.js';
import { RiskManager } from './risk/riskManager.js';
import { checkMintOnChain } from './safety/onchain.js';
import { screenToken, type ScreenResult } from './safety/screener.js';
import { KeyValue, type Sql } from './store/sql.js';
import type { UsageMeter } from './usage.js';
import { AdaptiveStrategy } from './strategy/adaptive.js';
import { MomentumStrategy } from './strategy/momentum.js';
import type { Strategy } from './strategy/strategy.js';

export interface App {
  config: Config;
  sql: Sql;
  jup: JupiterClient;
  executor: Executor;
  live?: LiveExecutor;
  portfolio: Portfolio;
  controls: Controls;
  risk: RiskManager;
  strategy: Strategy;
  journal: Journal;
  discovery: Discovery;
  engine: Engine;
  alerter: Alerter;
  history: History;
  solPrice: SolPrice;
  regime: MarketRegime;
  overrides: Overrides;
  push: PushHub;
  recap: DailyRecap;
  strategies: { momentum: Strategy; adaptive: AdaptiveStrategy };
  /** Switch between the rules and the self-learning model from the app; remembered across restarts. */
  setStrategy(kind: string): Strategy;
  /** Runs every safety filter on any token, on demand (the app's "Check a token"). Nothing is bought or journaled. */
  checkToken(mint: string): Promise<TokenCheck>;
  /** Replays the exit rules on recent tracked tokens and suggests better ones (cached until settings change). */
  lab(): StrategyLab;
  /** Has the paper record passed the trading checks? Live entries wait for it unless LIVE_REQUIRE_PAPER_PROOF=false. */
  paperProof(): PaperProof & { required: boolean };
  graduation: GraduationPlay;
  /** Turn the graduation play on or off from the app; remembered across restarts. Open plays keep their exits. */
  setGraduation(enabled: boolean): GraduationInfo;
  graduationInfo(): GraduationInfo;
  /** The account: cash, what was put in, profit since the start, and balance changes made from the app. */
  account(): AccountInfo;
  /** Paper only: sets the cash balance (top-up or withdrawal); open positions are kept. */
  setBalance(sol: number): AccountInfo;
  /**
   * Paper only: sells every open position at market (any that can't be sold are closed at their last value), then
   * starts a fresh account with `sol` (default PAPER_STARTING_SOL). Trade history is kept.
   */
  resetAccount(sol?: number): Promise<AccountInfo & { sold: number; closedAtLastValue: number }>;
  /** The wallet the app shows (the live wallet, a configured key's, or an address to watch), its balances, and what live trading still needs. */
  wallet(force?: boolean): Promise<WalletInfo>;
  /** Watch a wallet by its public address (read-only), or stop watching with null. Refused when a wallet key is configured. */
  watchWallet(address: string | null): Promise<WalletInfo>;
}

export interface ReadinessItem { id: string; label: string; ok: boolean; detail: string; fix?: string }

export interface WalletInfo {
  address?: string;
  source?: WalletSource;
  /** The bot can sign with this wallet (live mode, key loaded). */
  canTrade: boolean;
  checkedAt?: number;
  balanceSol?: number;
  tokens: (WalletToken & { symbol?: string; held: boolean })[];
  tokenAccounts?: number;
  emptyTokenAccounts?: number;
  error?: string;
  /** Token balances could not be read (the RPC refused); the SOL balance may still be known. */
  tokensError?: string;
  /** A wallet key is configured but could not be read. */
  keyError?: string;
  /** What live trading with this wallet still needs, in order. */
  readiness: ReadinessItem[];
  ready: boolean;
  limits: { maxTradeSol: number; maxDailySpendSol: number; reserveSol: number };
  runtime: 'node' | 'cloudflare';
}

export interface AccountInfo {
  mode: 'paper' | 'live';
  cashSol: number;
  equitySol: number;
  /** SOL put in since the last reset (starting balance plus top-ups minus withdrawals). Paper only (null live). */
  basisSol: number | null;
  /** Equity minus basis (null live). */
  pnlSol: number | null;
  /** The amount a reset starts with unless another is chosen (PAPER_STARTING_SOL). */
  startingSol: number;
  /** When the account was last reset, or null. */
  since: number | null;
  openPositions: number;
  events: CapitalEvent[];
  maxSol: number;
  /** The balance can be changed from the app (paper mode only). */
  editable: boolean;
  resetting: boolean;
}

export type GraduationInfo = ReturnType<GraduationPlay['info']> & {
  trades: TradeStats;
  /** The play's own paper record against the trading checks; in live mode, plays wait for it. */
  paperProof: PaperProof & { required: boolean };
  /** Signals in the last 24 hours: bought, and seen but not bought (entries closed, slots full). */
  signals24h: { bought: number; skipped: number };
};

export interface TokenCheck extends ScreenResult {
  at: number;
  held: boolean;
  /** The bot's own view: watchlist state, and whether the rug feed flagged it. */
  watch?: { state: string; checks: number; lastReason?: string };
  rugged: boolean;
}

export interface AppOptions {
  /** Wallet secret (64-byte key) for live mode. Falls back to config.wallet.secretKey. */
  secretKey?: string | Uint8Array;
  /** Request/row meter (Cloudflare): the engine keeps each run within its request budget. */
  usage?: UsageMeter;
  /** Keep the busiest, least valuable writes in memory only (Cloudflare Free: 100k rows written a day). */
  leanStorage?: boolean;
  /** Where the bot runs: live trading on Cloudflare needs the Workers Paid plan; on Node it is free. */
  runtime?: 'node' | 'cloudflare';
}

/**
 * Composes the whole trading system on top of a Sql handle. Shared by the Node runner and the
 * Cloudflare Durable Object: everything runtime-specific (DB driver, timers loop, signals) stays outside.
 */
export async function createApp(config: Config, sql: Sql, opts: AppOptions = {}): Promise<App> {
  setLogLevel(config.engine.logLevel);
  const jup = new JupiterClient(config.engine.jupiterApiUrl, config.engine.jupiterApiKey);
  const portfolio = new Portfolio(sql, config.mode, config.wallet.paperStartingSol);
  const controls = new Controls(sql);
  // Settings changed from the app are re-applied on top of env config before anything reads it.
  const overrides = new Overrides(sql, config);
  const journal = new Journal(sql, { shadow: config.journal.shadowTracking });
  const discovery = createDiscovery(config, sql, { leanStorage: opts.leanStorage });

  let executor: Executor;
  let live: LiveExecutor | undefined;
  if (config.mode === 'live') {
    if (opts.leanStorage) {
      // One swap polls for confirmation for up to ~75 s (60+ requests); the Workers Free plan allows 50 per run.
      // A swap cut off half way can land on-chain without the bot booking it. Refuse rather than risk that.
      throw new Error('Live trading needs the Workers Paid plan (set CLOUDFLARE_PLAN=paid) or the Node runner: confirming one swap '
        + 'takes more outbound requests than the Free plan allows per run. Paper mode works on Free.');
    }
    if (!config.live.acknowledged) {
      throw new Error('TRADING_MODE=live requires LIVE_TRADING_ACK=I_UNDERSTAND_THIS_TRADES_REAL_MONEY');
    }
    const secret = opts.secretKey ?? config.wallet.secretKey;
    if (!secret) throw new Error('TRADING_MODE=live requires a wallet secret (WALLET_SECRET_KEY or WALLET_KEYPAIR_PATH)');
    const signer = await Signer.fromSecret(secret);
    const sendRpc = config.sendRpcUrl !== config.rpcUrl ? new SolanaRpc([config.sendRpcUrl, ...config.rpcUrls], 10) : undefined;
    live = new LiveExecutor(jup, new SolanaRpc(config.rpcUrls, 10), signer, {
      maxTradeSol: config.live.maxTradeSol,
      maxDailySpendSol: config.live.maxDailySpendSol,
      priorityFeeMaxLamports: config.live.priorityFeeMaxLamports,
      slippageBps: config.risk.slippageBps,
    }, () => portfolio.spentToday(), sendRpc);
    executor = live;
    log.warn(`LIVE TRADING ENABLED for wallet ${signer.address}`, { maxTradeSol: config.live.maxTradeSol, maxDailySpendSol: config.live.maxDailySpendSol });
  } else {
    executor = new PaperExecutor(jup, config.risk.slippageBps, config.wallet.paperExtraSlippagePct);
  }

  const momentum: Strategy = new MomentumStrategy();
  const adaptive = new AdaptiveStrategy(sql, {
    minSamples: config.strategy.adaptiveMinSamples,
    exits: () => ({ params: exitParamsOf(config), cost: costOf(config) }),
  });
  const kv = new KeyValue(sql);
  // A saved choice wins over the deployed STRATEGY ("ai" from older versions means rules now).
  const choice = kv.get<string>('strategy.choice') ?? config.strategy.kind;
  const strategy: Strategy = choice === 'adaptive' ? adaptive : momentum;

  const alerter = new Alerter(config.alerts, `trencher ${config.mode}`);
  adaptive.onReadyChange = (ready, st) => alerter.send('info', ready
    ? `The self-learning decision maker is ready: accuracy ${st.auc?.toFixed(2)} on recent tokens, trained on ${st.samples} outcomes.${(kv.get<string>('strategy.choice') ?? config.strategy.kind) === 'adaptive' ? ' It is deciding now.' : ' Switch to it in Settings → Decision maker.'}`
    : `The self-learning decision maker paused: ${st.why}. The rules decide until it recovers.`, 'trencher: decision maker');
  const push = new PushHub(sql);
  alerter.addSink({
    active: () => push.count > 0,
    send: (level, title, body, url) => push.send({ title, body, level, tag: level === 'trade' ? undefined : level, url: url ?? '/' }),
  });
  const history = new History(sql);
  const solPrice = new SolPrice();
  // Seed the SOL trend from stored snapshots, so the regime gate isn't blind for an hour after a restart or deploy.
  for (const pt of history.equity(config.mode, 3 * 3_600_000, Date.now(), 1000)) if (pt.solUsd) solPrice.add(pt.solUsd, pt.at);
  const regime = new MarketRegime(sql, solPrice, config.regime);
  const recap = new DailyRecap(sql, { portfolio, history, regime, solPrice, lab: () => app.lab() }, (title, body) => alerter.send('info', body, title));
  if (alerter.enabled) log.info('alerts enabled', { level: config.alerts.level });
  // Real money only once paper trading has proven the strategy asking: the main strategy and the graduation play are
  // each judged on their own paper record (re-checked every 10 minutes; a cheap query).
  const proofs = new Map<string, { at: number; p: PaperProof }>();
  const proofNow = (strategy?: string) => {
    const play = strategy === GRADUATION_STRATEGY, key = play ? GRADUATION_STRATEGY : 'main';
    const hit = proofs.get(key);
    if (hit && Date.now() - hit.at <= 10 * 60_000) return hit.p;
    const p = play ? paperProof(sql, Date.now(), { only: GRADUATION_STRATEGY }, 'the graduation play') : paperProof(sql);
    proofs.set(key, { at: Date.now(), p });
    return p;
  };
  const gated = config.mode === 'live' && config.live.requirePaperProof;
  if (gated) log.info(`live entries require paper proof: ${proofNow().summary}; graduation play: ${proofNow(GRADUATION_STRATEGY).summary}`);
  const risk = new RiskManager(config.risk, controls, gated ? (strategy) => {
    const p = proofNow(strategy);
    return { ok: p.ok, reason: p.ok ? 'ok' : `${p.summary}. Keep paper trading, or set LIVE_REQUIRE_PAPER_PROOF=false at your own risk` };
  } : undefined);
  // A saved on/off choice from the app wins over GRADUATION_PLAY. The config object is shared, so settings apply at once.
  const gradSaved = kv.get<boolean>('graduation.enabled');
  if (gradSaved !== undefined) config.graduation.enabled = gradSaved;
  // What a fresh position is worth below its cost: pump.fun fees (~2.7% round trip) plus paper's extra haircut and tx fees.
  const feeAllowance = 0.027 + (config.mode === 'paper' ? (2 * config.wallet.paperExtraSlippagePct) / 100 : 0) + 0.01;
  const graduation = new GraduationPlay(Object.assign(config.graduation, { feeAllowance }), { near: (a, b) => nearGraduation(a, b), status: curveStatus });
  const engine = new Engine({
    cfg: config, jup, executor, portfolio, risk, strategy, controls, journal,
    hub: discovery.hub, bundles: discovery.bundles, earlyBlocks: discovery.earlyBlocks,
    outcomes: config.journal.shadowTracking ? new OutcomeTracker(journal) : undefined,
    reconcile: live ? () => live.reconcile(portfolio) : undefined,
    preBuyCheck: config.safety.onchainPrebuyCheck
      ? async (mint) => (await checkMintOnChain(discovery.rpc, mint)).problems
      : undefined,
    alert: (level, text, mint) => alerter.send(level, text, undefined, mint ? `/?token=${encodeURIComponent(mint)}` : undefined),
    history, solPrice, regime, recap, usage: opts.usage, graduation,
    maxTradeSol: live ? config.live.maxTradeSol : undefined,
  });
  let resetting = false;
  // The wallet the app shows. In paper mode a configured key only gives its address: nothing is ever signed with it.
  const runtime = opts.runtime ?? (opts.leanStorage ? 'cloudflare' : 'node');
  const walletReader = new WalletReader(discovery.rpc);
  let keyAddress: string | undefined, keyError: string | undefined;
  if (!live) {
    const secret = opts.secretKey ?? config.wallet.secretKey;
    if (secret) {
      try { keyAddress = (await Signer.fromSecret(secret)).address; }
      catch (err) { keyError = `the wallet key is set but could not be read (${String(err instanceof Error ? err.message : err).slice(0, 120)})`; }
    }
  }
  const walletSource = (): { address?: string; source?: WalletSource } => {
    if (live) return { address: live.address, source: 'live' };
    if (keyAddress) return { address: keyAddress, source: 'key' };
    const watched = parseAddress(kv.get<string>('wallet.watch'));
    if (watched) return { address: watched, source: 'app' };
    const env = parseAddress(config.wallet.publicKey);
    if (env) return { address: env, source: 'env' };
    return {};
  };
  const liveLimits = { maxTradeSol: Math.min(config.live.maxTradeSol, HARD_LIMITS.maxTradeSol), maxDailySpendSol: Math.min(config.live.maxDailySpendSol, HARD_LIMITS.maxDailySpendSol), reserveSol: HARD_LIMITS.minReserveSol };
  const checks = new Map<string, TokenCheck>();
  const CHECK_CACHE_MS = 60_000;
  let labCache: { key: string; report: StrategyLab } | undefined;
  const LAB_CACHE_MS = 15 * 60_000;
  const app: App = {
    config, sql, jup, executor, live, portfolio, controls, risk, strategy, journal, discovery, engine, alerter, history, solPrice, regime, overrides, push, recap,
    strategies: { momentum, adaptive },
    setStrategy(kind: string) {
      const next = kind === 'adaptive' ? adaptive : kind === 'momentum' ? momentum : undefined;
      if (!next) throw new Error('strategy must be "momentum" or "adaptive"');
      kv.set('strategy.choice', kind);
      engine.setStrategy(next);
      app.strategy = next;
      log.warn(`strategy switched to ${next.name}`);
      return next;
    },
    async checkToken(mint: string) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) throw new Error('not a Solana token address');
      const cached = checks.get(mint);
      if (cached && Date.now() - cached.at < CHECK_CACHE_MS) return cached;
      const hub = discovery.hub;
      const entry = hub.watchlist.get(mint);
      const r = await screenToken(mint, config, jup, {
        creators: hub.creators, bundles: discovery.bundles, full: true,
        launch: entry ? engine.launchInfo(entry) : undefined, early: entry?.early, devWallets: entry?.devWallets,
      });
      const res: TokenCheck = {
        ...r, at: Date.now(), held: portfolio.holds(mint), rugged: !!hub.creators.isRugged(mint),
        watch: entry ? { state: entry.state, checks: entry.checks, lastReason: entry.lastReason } : undefined,
      };
      if (checks.size > 50) checks.clear();
      if (r.stoppedAt !== 'error') checks.set(mint, res); // a failed check (timeout, API down) can be retried at once
      return res;
    },
    paperProof() {
      return { ...proofNow(), required: gated };
    },
    graduation,
    setGraduation(enabled: boolean) {
      kv.set('graduation.enabled', enabled);
      config.graduation.enabled = enabled;
      log.warn(`graduation play ${enabled ? 'on' : 'off'}`);
      return app.graduationInfo();
    },
    graduationInfo() {
      const now = Date.now();
      const sig = sql.all<{ action: string; n: number }>('SELECT action, COUNT(*) AS n FROM decisions WHERE strategy = ? AND at >= ? GROUP BY action',
        GRADUATION_STRATEGY, now - 86_400_000);
      return {
        ...graduation.info(now),
        trades: strategyStats(sql, config.mode, GRADUATION_STRATEGY, now - 30 * 86_400_000),
        paperProof: { ...proofNow(GRADUATION_STRATEGY), required: gated },
        signals24h: { bought: sig.find((x) => x.action === 'buy')?.n ?? 0, skipped: sig.find((x) => x.action === 'skip')?.n ?? 0 },
      };
    },
    account() {
      // Live: what went into the wallet isn't tracked here (deposits arrive on-chain), so profit is left to the trade record.
      const equity = portfolio.equitySol(), basis = config.mode === 'paper' ? portfolio.basisSol : null;
      return {
        mode: config.mode, cashSol: portfolio.cashSol, equitySol: equity, basisSol: basis, pnlSol: basis === null ? null : equity - basis,
        startingSol: config.wallet.paperStartingSol, since: portfolio.accountSince || null, openPositions: portfolio.positions.length,
        events: portfolio.capitalEvents(10), maxSol: PAPER_MAX_SOL, editable: config.mode === 'paper', resetting,
      };
    },
    setBalance(sol: number) {
      if (resetting) throw new Error('an account reset is running; try again in a moment');
      const ev = portfolio.setBalance(sol, 'set from the app');
      engine.snapshotEquity();
      log.warn(`paper balance set to ${ev.cashAfter} SOL (was ${ev.cashBefore.toFixed(4)})`);
      return app.account();
    },
    async resetAccount(sol = config.wallet.paperStartingSol) {
      if (config.mode !== 'paper') throw new Error('the account can only be reset in paper mode');
      if (!(typeof sol === 'number' && Number.isFinite(sol) && sol >= 0 && sol <= PAPER_MAX_SOL)) throw new Error(`balance must be between 0 and ${PAPER_MAX_SOL} SOL`);
      if (resetting) throw new Error('an account reset is already running');
      resetting = true;
      // No new entries while positions are being sold: a buy landing half way would survive the reset.
      risk.hold('account reset in progress');
      try {
        const before = portfolio.positions.length;
        await engine.exitAll('account reset');
        // A sell the engine had already started finishes on its own; give it a moment.
        for (let i = 0; i < 40 && portfolio.positions.some((p) => engine.isSelling(p.mint)); i++) await sleep(500);
        const leftover = [...portfolio.positions];
        // Paper positions with no sell route (or a buy that landed meanwhile): close at their last marked value.
        for (const p of leftover) portfolio.close(p.mint, p.lastValueSol, 'account reset (no sell route: closed at its last value)');
        portfolio.resetAccount(sol, 'reset from the app');
        engine.snapshotEquity();
        log.warn(`paper account reset to ${sol} SOL`, { positionsSold: before - leftover.length, closedAtLastValue: leftover.length });
        resetting = false;
        risk.hold(undefined);
        return { ...app.account(), sold: Math.max(0, before - leftover.length), closedAtLastValue: leftover.length };
      } finally {
        risk.hold(undefined);
        resetting = false;
      }
    },
    async wallet(force = false) {
      const { address, source } = walletSource();
      const hasKey = source === 'live' || source === 'key';
      const read = address ? await walletReader.read(address, force) : undefined;
      const b = read?.value;
      const needSol = +(liveLimits.maxTradeSol + liveLimits.reserveSol + 0.01).toFixed(4);
      const proof = proofNow();
      const rpcHealth = discovery.rpc.health();
      // Live trading reads token balances before every sell: the RPC must answer that, not only balance requests.
      // Only a real read proves it: with no wallet to read, the item stays open.
      const rpcOk = !!read && !read.error && !b?.tokensError;
      const readiness: ReadinessItem[] = [
        {
          id: 'key', label: 'A wallet just for the bot', ok: hasKey && !keyError,
          detail: keyError ?? (hasKey ? `key loaded for ${address}` : 'no wallet key configured'),
          fix: runtime === 'node'
            ? 'Run npm run wallet:new: it makes a new wallet only the bot uses. Then set WALLET_KEYPAIR_PATH=keys/bot.keypair.json in .env. Never paste a private key into any app.'
            : 'On your computer run npm run wallet:new: it makes a new wallet only the bot uses. Then npx wrangler secret put WALLET_SECRET_KEY and paste the key file\'s contents. Never paste a private key into this app.',
        },
        {
          id: 'funded', label: 'Funded', ok: hasKey && !!b && b.balanceSol >= needSol,
          detail: !hasKey ? 'no bot wallet yet' : b ? `${b.balanceSol.toFixed(4)} SOL (at least ${needSol} SOL: one trade, the reserve and fees)` : 'balance not read yet',
          fix: hasKey ? `Send SOL to ${address}. Start small: only what you can afford to lose.` : undefined,
        },
        {
          id: 'rpc', label: 'Solana RPC reads token balances', ok: rpcOk,
          detail: read?.error ?? (b?.tokensError ? (rpcHealth.endpoints > 1 ? `none of the ${rpcHealth.endpoints} RPCs set up answers token-balance requests` : `${rpcHealth.host} refuses token-balance requests`)
            : read ? `${rpcHealth.host} answered` : 'not checked yet: it is tested by reading a wallet'),
          fix: `Set a private RPC_URL ${runtime === 'node' ? 'in .env' : 'secret (npx wrangler secret put RPC_URL)'}: a free key from an RPC provider works. The free public RPCs refuse or rate-limit the token-balance reads every live sell needs.`,
        },
        {
          id: 'runner', label: 'Can send swaps here', ok: runtime === 'node' || config.engine.cloudflarePlan === 'paid',
          detail: runtime === 'node' ? 'Node runner' : config.engine.cloudflarePlan === 'paid' ? 'Cloudflare Workers Paid' : 'Cloudflare Workers Free: confirming one swap takes more requests than a run allows',
          fix: 'Run the bot on your own computer (npm start, free), or use Workers Paid ($5/month) with CLOUDFLARE_PLAN = "paid".',
        },
        {
          id: 'paper_proof', label: 'Paper record passes', ok: proof.ok || !config.live.requirePaperProof,
          detail: config.live.requirePaperProof ? proof.summary : 'not required (LIVE_REQUIRE_PAPER_PROOF=false)',
          fix: 'Keep paper trading. Live buys wait for the six trading checks (Insights › Go-live checklist).',
        },
        {
          id: 'ack', label: 'Real-money acknowledgement', ok: config.live.acknowledged,
          detail: config.live.acknowledged ? 'set' : 'not set',
          fix: `Set LIVE_TRADING_ACK=I_UNDERSTAND_THIS_TRADES_REAL_MONEY ${runtime === 'node' ? 'in .env' : 'as a secret (npx wrangler secret put LIVE_TRADING_ACK)'}.`,
        },
        {
          id: 'mode', label: 'Live mode on', ok: config.mode === 'live',
          detail: config.mode === 'live' ? 'trading real money' : 'paper mode',
          fix: runtime === 'node' ? 'Last step: TRADING_MODE=live in .env, then restart the bot.' : 'Last step: TRADING_MODE = "live" in wrangler.toml, then redeploy.',
        },
      ];
      const tokens = (b?.tokens ?? []).slice(0, 25).map((t) => {
        const p = portfolio.get(t.mint);
        return { ...t, symbol: p?.symbol, held: !!p };
      });
      return {
        address, source, canTrade: source === 'live', checkedAt: read?.at, balanceSol: b?.balanceSol, tokens,
        tokenAccounts: b?.tokenAccounts, emptyTokenAccounts: b?.emptyTokenAccounts, error: read?.error, tokensError: b?.tokensError, keyError,
        readiness, ready: readiness.every((r) => r.ok), limits: liveLimits, runtime,
      };
    },
    async watchWallet(address: string | null) {
      const { source } = walletSource();
      if (source === 'live' || source === 'key') throw new Error('a wallet key is configured: the app shows that wallet');
      if (address === null || address === '') {
        kv.delete('wallet.watch');
        log.warn('stopped watching a wallet');
        return app.wallet();
      }
      // Never echo or log what was pasted: it may be a private key.
      if (looksLikeSecret(address)) throw new Error('that looks like a private key or recovery phrase, so it was not saved. Never paste one into any app or website: paste the wallet\'s public address instead.');
      const a = parseAddress(address);
      if (!a) throw new Error('not a Solana address');
      kv.set('wallet.watch', a);
      log.warn(`watching wallet ${a}`);
      return app.wallet(true);
    },
    lab() {
      const key = JSON.stringify([exitParamsOf(config), config.safety.minTokenAgeMinutes, config.risk.positionSizeSol]);
      if (labCache && labCache.key === key && Date.now() - labCache.report.at < LAB_CACHE_MS) return labCache.report;
      labCache = { key, report: runLab(sql, config) };
      return labCache.report;
    },
  };
  return app;
}
