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
import { WalletVault, VaultLocked, type VaultMeta } from './wallet/vault.js';
import { accountsFromPhrase, accountsFromSecret, encodeKey, newPhrase } from './wallet/keys.js';
import { LAMPORTS, RENT_EXEMPT_MIN_LAMPORTS, sendTransfer, TRANSFER_FEE_LAMPORTS, type TransferResult } from './wallet/transfer.js';
import { reclaimRent, type ReclaimResult } from './wallet/rent.js';
import { qrPath } from './wallet/qr.js';
import { hostOf, RPC_SECRET, type AppSettingsState } from './wallet/appSettings.js';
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
  /** Makes a new bot wallet (12-word recovery phrase), sealed in the vault. The phrase is returned once, to back up. */
  createWallet(): Promise<{ phrase: string; wallet: WalletInfo }>;
  /** The accounts a pasted recovery phrase or private key opens, with balances. Nothing is saved. */
  previewImport(secret: string, passphrase?: string): Promise<ImportPreview>;
  /** Saves an existing wallet (from its recovery phrase, at the chosen account, or its private key) as the bot wallet. */
  importWallet(secret: string, accountId?: string, passphrase?: string): Promise<WalletInfo>;
  /** The saved wallet's recovery phrase (wallets made here) and private key, for a backup. Sends an alert. */
  revealWallet(): Promise<{ address: string; phrase?: string; privateKey: string }>;
  confirmBackup(): Promise<WalletInfo>;
  /** Forgets the wallet saved in the app (paper mode only; it must be backed up). `address` must match it. */
  removeWallet(address: string): Promise<WalletInfo>;
  /** Sends SOL from the bot wallet to another address ('max' = everything that can go). */
  withdraw(to: string, sol: number | 'max'): Promise<TransferResult & { sol: number; wallet: WalletInfo }>;
  /** Closes the bot wallet's empty token accounts (not those of tokens it holds), returning their rent as SOL. */
  reclaimRent(): Promise<ReclaimResult & { sol: number; wallet: WalletInfo }>;
  /** Saves (tested first) or clears a private RPC URL, sealed in the vault. Takes effect when the app restarts. */
  saveRpc(url: string | null): Promise<{ host?: string; answersTokenReads: boolean }>;
  /** What still stops going live from the app (empty = ready), not counting the acknowledgement and the switch itself. */
  goLiveBlockers(): Promise<string[]>;
  vault: WalletVault;
}

export interface ImportPreview {
  kind: 'phrase' | 'key';
  accounts: { id: string; address: string; path?: string; label: string; balanceSol?: number; used?: boolean }[];
  /** The account to pre-select: the first one in use, else the usual first account. */
  suggested: string;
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
  /** The bot wallet's address as a QR code (an SVG path on a size x size grid), for deposits from another device. */
  qr?: { size: number; d: string };
  /** Empty token accounts the bot wallet can close, and the SOL their rent returns. */
  reclaimable?: { accounts: number; sol: number };
  error?: string;
  /** Token balances could not be read (the RPC refused); the SOL balance may still be known. */
  tokensError?: string;
  /** A wallet key is configured but could not be read. */
  keyError?: string;
  /** The wallet saved in the app (encrypted), if any. */
  vault?: Omit<VaultMeta, 'address'> & { locked?: string };
  /** What can be done with the wallet from the app, and why not when it can't. */
  manage: { create: boolean; import: boolean; remove: boolean; withdraw: boolean; reclaim: boolean; why?: string };
  /** Saved from the app: a private RPC (host only), the acknowledgement, a mode choice. */
  appSettings: { rpcHost?: string; rpcPending?: boolean; ackInApp: boolean; modeChoice?: 'paper' | 'live' };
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
  /** The encrypted store for a wallet made or imported in the app (and other secret settings). */
  vault?: WalletVault;
  /** Settings saved in the app that were laid over the config at start (see wallet/appSettings). */
  appSettings?: AppSettingsState;
}

/**
 * Composes the whole trading system on top of a Sql handle. Shared by the Node runner and the
 * Cloudflare Durable Object: everything runtime-specific (DB driver, timers loop, signals) stays outside.
 */
export async function createApp(config: Config, sql: Sql, opts: AppOptions = {}): Promise<App> {
  setLogLevel(config.engine.logLevel);
  const jup = new JupiterClient(config.engine.jupiterApiUrl, config.engine.jupiterApiKey);
  // Live: cash is the wallet's balance, read at the first reconcile. Until then the book has nothing to spend.
  const portfolio = new Portfolio(sql, config.mode, config.mode === 'live' ? 0 : config.wallet.paperStartingSol);
  const controls = new Controls(sql);
  // Settings changed from the app are re-applied on top of env config before anything reads it.
  const overrides = new Overrides(sql, config);
  const journal = new Journal(sql, { shadow: config.journal.shadowTracking });
  const discovery = createDiscovery(config, sql, { leanStorage: opts.leanStorage });
  const vault = opts.vault ?? new WalletVault(sql, undefined);
  const envSecret = opts.secretKey ?? config.wallet.secretKey;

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
    const secret = envSecret ?? (await vault.unlock())?.secretKey;
    if (!secret) throw new Error('Live mode needs a bot wallet: create or import one in Settings › Wallet (or set WALLET_SECRET_KEY / WALLET_KEYPAIR_PATH)');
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
  } : undefined, live
    // Live: size entries to what the executor will accept (its per-trade cap, the wallet reserve it never spends).
    ? { cashReserveSol: HARD_LIMITS.minReserveSol + 0.01, maxTradeSol: Math.min(config.live.maxTradeSol, HARD_LIMITS.maxTradeSol),
      maxDailySpendSol: Math.min(config.live.maxDailySpendSol, HARD_LIMITS.maxDailySpendSol) }
    : undefined);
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
  if (!live && envSecret) {
    try { keyAddress = (await Signer.fromSecret(envSecret)).address; }
    catch (err) { keyError = `the wallet key is set but could not be read (${String(err instanceof Error ? err.message : err).slice(0, 120)})`; }
  }
  const walletSource = (): { address?: string; source?: WalletSource } => {
    if (live) return { address: live.address, source: 'live' };
    if (keyAddress) return { address: keyAddress, source: 'key' };
    const saved = vault.meta();
    if (saved) return { address: saved.address, source: 'vault' };
    const watched = parseAddress(kv.get<string>('wallet.watch'));
    if (watched) return { address: watched, source: 'app' };
    const env = parseAddress(config.wallet.publicKey);
    if (env) return { address: env, source: 'env' };
    return {};
  };
  /** The key the bot signs with outside live trading (withdrawals): the server's, else the vault's. */
  const botSigner = async (): Promise<Signer> => {
    const secret = envSecret ?? (await vault.unlock())?.secretKey;
    if (!secret) throw new Error('there is no bot wallet: create or import one first');
    return Signer.fromSecret(secret);
  };
  /** Why the wallet can't be created, imported or removed from the app right now (undefined = it can). */
  const cannotManage = (): string | undefined => {
    if (envSecret || keyError) return 'the bot wallet is set on the server (WALLET_SECRET_KEY or WALLET_KEYPAIR_PATH); remove that to manage the wallet here';
    if (config.mode === 'live') return 'the bot is trading live with this wallet: switch to paper first';
    if (!vault.available) return 'set a DASHBOARD_TOKEN (16+ characters) or WALLET_VAULT_KEY secret first: it protects the saved key';
    return undefined;
  };
  const assertCanAdd = () => {
    const why = cannotManage();
    if (why) throw new Error(why);
    if (vault.meta()) throw new Error('a bot wallet is already set up: remove it first (after backing it up)');
  };
  const vaultLock = async (): Promise<string | undefined> => {
    if (!vault.meta()) return undefined;
    try { await vault.unlock(); return undefined; } catch (err) { return err instanceof VaultLocked ? err.message : String(err); }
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
      const hasKey = source === 'live' || source === 'key' || source === 'vault';
      const saved = vault.meta();
      const locked = await vaultLock();
      const read = address ? await walletReader.read(address, force) : undefined;
      const b = read?.value;
      const needSol = +(liveLimits.maxTradeSol + liveLimits.reserveSol + 0.01).toFixed(4);
      const proof = proofNow();
      const rpcHealth = discovery.rpc.health();
      const node = runtime === 'node';
      // Live trading reads token balances before every sell: the RPC must answer that, not only balance requests.
      // Only a real read proves it: with no wallet to read, the item stays open.
      const rpcOk = !!read && !read.error && !b?.tokensError;
      const rpcSavedPending = !!opts.appSettings && vault.hasValue(RPC_SECRET) && !opts.appSettings.rpcInApp;
      const unbacked = source === 'vault' && !saved?.backedUpAt;
      const readiness: ReadinessItem[] = [
        {
          id: 'key', label: 'A wallet just for the bot', ok: hasKey && !keyError && !locked && !unbacked,
          detail: keyError ?? locked ?? (unbacked ? 'made here, but its recovery phrase is not backed up yet'
            : hasKey ? `${source === 'vault' ? (saved?.origin === 'created' ? 'made in the app' : 'imported in the app') : node ? 'loaded from the key file or .env' : 'set on the server'}: ${address}` : 'no bot wallet yet'),
          fix: unbacked ? 'Tap Show recovery phrase, write the 12 words down on paper, then confirm.'
            : node ? 'Run npm run wallet -- create (a new wallet) or npm run wallet -- import (one you have). Never paste a private key into a website.'
              : 'Create a new wallet or import one you have, here in Settings › Wallet. A wallet only for the bot is safest.',
        },
        {
          id: 'funded', label: 'Funded', ok: hasKey && !!b && b.balanceSol >= needSol,
          detail: !hasKey ? 'no bot wallet yet' : b ? `${b.balanceSol.toFixed(4)} SOL (at least ${needSol} SOL: one trade, the reserve and fees)` : 'balance not read yet',
          fix: hasKey ? `Send SOL to ${address}. Start small: only what you can afford to lose.` : undefined,
        },
        {
          id: 'rpc', label: 'Solana RPC reads token balances', ok: rpcOk,
          detail: read?.error ?? (b?.tokensError ? (rpcHealth.endpoints > 1 ? `none of the ${rpcHealth.endpoints} RPCs set up answers token-balance requests` : `${rpcHealth.host} refuses token-balance requests`)
            : read ? `${rpcHealth.host} answered` : 'not checked yet: it is tested by reading a wallet')
            + (rpcSavedPending ? ' (the private RPC saved here is used after the next restart)' : ''),
          fix: node ? 'Set a private RPC_URL in .env: a free key from an RPC provider works. The free public RPCs refuse or rate-limit the token-balance reads every live sell needs.'
            : 'Add a private RPC below (a free key from an RPC provider such as Helius works). The free public RPCs refuse the token-balance reads every live sell needs.',
        },
        {
          id: 'runner', label: 'Can send swaps here', ok: node || config.engine.cloudflarePlan === 'paid',
          detail: node ? 'Node runner' : config.engine.cloudflarePlan === 'paid' ? 'Cloudflare Workers Paid' : 'Cloudflare Workers Free: confirming one swap takes more requests than a run allows',
          fix: 'Run the bot on your own computer (npm start, free), or use Workers Paid ($5/month) with CLOUDFLARE_PLAN = "paid".',
        },
        {
          id: 'paper_proof', label: 'Paper record passes', ok: proof.ok || !config.live.requirePaperProof,
          detail: config.live.requirePaperProof ? proof.summary : 'not required (LIVE_REQUIRE_PAPER_PROOF=false)',
          fix: 'Keep paper trading. Live buys wait for the six trading checks (Insights › Go-live checklist).',
        },
        {
          id: 'ack', label: 'Real-money acknowledgement', ok: config.live.acknowledged,
          detail: config.live.acknowledged ? (opts.appSettings?.ackInApp ? 'given in the app' : 'set') : 'not given yet',
          fix: node ? 'Set LIVE_TRADING_ACK=I_UNDERSTAND_THIS_TRADES_REAL_MONEY in .env.' : 'Given when you tap Go live.',
        },
        {
          id: 'mode', label: 'Live mode on', ok: config.mode === 'live',
          detail: config.mode === 'live' ? `trading real money${opts.appSettings?.modeChoice === 'live' ? ' (switched on in the app)' : ''}` : 'paper mode',
          fix: node ? 'Last step: TRADING_MODE=live in .env, then restart the bot.' : 'Last step: tap Go live once everything above is ticked.',
        },
      ];
      const tokens = (b?.tokens ?? []).slice(0, 25).map((t) => {
        const p = portfolio.get(t.mint);
        return { ...t, symbol: p?.symbol, held: !!p };
      });
      const why = cannotManage();
      const vaultInfo = saved ? (({ address: _a, ...m }) => ({ ...m, locked }))(saved) : undefined;
      return {
        address, source, canTrade: source === 'live', checkedAt: read?.at, balanceSol: b?.balanceSol, tokens,
        tokenAccounts: b?.tokenAccounts, emptyTokenAccounts: b?.emptyTokenAccounts, error: read?.error, tokensError: b?.tokensError, keyError,
        qr: hasKey && address ? qrPath(address) : undefined,
        reclaimable: b ? { accounts: b.closable.length, sol: +(b.closable.reduce((x, a) => x + a.lamports, 0) / LAMPORTS).toFixed(6) } : undefined,
        vault: vaultInfo,
        manage: {
          create: !why && !saved, import: !why && !saved, remove: !why && !!saved,
          withdraw: hasKey && !locked && !keyError, reclaim: hasKey && !locked && !keyError && (b?.closable.length ?? 0) > 0, why,
        },
        appSettings: {
          rpcHost: opts.appSettings?.rpcInApp?.host, rpcPending: rpcSavedPending,
          ackInApp: !!opts.appSettings?.ackInApp, modeChoice: opts.appSettings?.modeChoice,
        },
        readiness, ready: readiness.every((r) => r.ok), limits: liveLimits, runtime,
      };
    },
    async watchWallet(address: string | null) {
      const { source } = walletSource();
      if (source === 'live' || source === 'key' || source === 'vault') throw new Error('a bot wallet is set up: the app shows that wallet');
      if (address === null || address === '') {
        kv.delete('wallet.watch');
        log.warn('stopped watching a wallet');
        return app.wallet();
      }
      // Never echo or log what was pasted: it may be a private key.
      if (looksLikeSecret(address)) throw new Error('that looks like a private key or recovery phrase, so it was not saved here. To use that wallet for trading, import it instead; to only watch, paste its public address.');
      const a = parseAddress(address);
      if (!a) throw new Error('not a Solana address');
      kv.set('wallet.watch', a);
      log.warn(`watching wallet ${a}`);
      return app.wallet(true);
    },
    async createWallet() {
      assertCanAdd();
      const phrase = newPhrase();
      const k = (await accountsFromPhrase(phrase))[0]!;
      await vault.save(k.secretKey, { address: k.address, origin: 'created', path: k.path!.path, createdAt: Date.now() }, phrase);
      k.secretKey.fill(0);
      kv.delete('wallet.watch');
      log.warn(`bot wallet created in the app: ${k.address}`);
      alerter.send('warn', `New bot wallet created: ${k.address}. Back up its recovery phrase before sending SOL to it.`);
      return { phrase, wallet: await app.wallet(true) };
    },
    async previewImport(secret: string, passphrase = '') {
      const { kind, accounts } = await accountsFromSecret(secret, passphrase);
      // One request for every candidate's balance; an account that never held SOL doesn't exist on-chain.
      const r = await discovery.rpc.call<{ value: ({ lamports: number } | null)[] }>('getMultipleAccounts',
        [accounts.map((a) => a.address), { encoding: 'base64', dataSlice: { offset: 0, length: 0 }, commitment: 'confirmed' }]).catch(() => undefined);
      const list = accounts.map((a, i) => ({
        id: a.path?.id ?? 'key', address: a.address, path: a.path?.path, label: a.path?.label ?? 'Private key',
        balanceSol: r ? (r.value[i]?.lamports ?? 0) / LAMPORTS : undefined, used: r ? !!r.value[i] : undefined,
      }));
      for (const a of accounts) a.secretKey.fill(0);
      const pick = list.find((x) => (x.balanceSol ?? 0) > 0) ?? list.find((x) => x.used) ?? list[0]!;
      return { kind, accounts: list, suggested: pick.id };
    },
    async importWallet(secret: string, accountId?: string, passphrase = '') {
      assertCanAdd();
      const { kind, accounts } = await accountsFromSecret(secret, passphrase);
      const found = kind === 'key' ? accounts[0] : accounts.find((a) => a.path?.id === (accountId ?? accounts[0]?.path?.id));
      if (!found) { for (const a of accounts) a.secretKey.fill(0); throw new Error('choose one of the accounts found in the phrase'); }
      const pick = found;
      try {
        // Only the chosen account's key is kept, never an imported phrase: it may open other accounts too.
        await vault.save(pick.secretKey, { address: pick.address, origin: kind, path: pick.path?.path, createdAt: Date.now(), backedUpAt: Date.now() });
      } finally { for (const a of accounts) a.secretKey.fill(0); }
      kv.delete('wallet.watch');
      log.warn(`bot wallet imported in the app: ${pick.address}`);
      alerter.send('warn', `Wallet imported as the bot wallet: ${pick.address}.`);
      return app.wallet(true);
    },
    async revealWallet() {
      const s = await vault.unlock();
      const meta = vault.meta();
      if (!s || !meta) throw new Error(envSecret ? 'the bot wallet is set on the server: its key is in your WALLET_SECRET_KEY secret or keypair file' : 'no wallet is saved in the app');
      const privateKey = encodeKey(s.secretKey);
      s.secretKey.fill(0);
      log.warn('wallet backup shown in the app');
      alerter.send('warn', `The bot wallet's ${s.phrase ? 'recovery phrase' : 'private key'} was shown in the app. If that wasn't you, move the funds out now and change DASHBOARD_TOKEN.`);
      return { address: meta.address, phrase: s.phrase, privateKey };
    },
    async confirmBackup() {
      if (!vault.meta()) throw new Error('no wallet is saved in the app');
      vault.markBackedUp();
      return app.wallet();
    },
    async removeWallet(address: string) {
      const meta = vault.meta();
      if (!meta) throw new Error('no wallet is saved in the app');
      if (config.mode === 'live' && !envSecret) throw new Error('the bot is trading live with this wallet: switch to paper first');
      if (address !== meta.address) throw new Error('that is not the saved wallet\'s address');
      if (!meta.backedUpAt) throw new Error('back up its recovery phrase first (Show recovery phrase): without it, anything in this wallet is lost');
      vault.remove();
      log.warn(`bot wallet removed from the app: ${meta.address}`);
      alerter.send('warn', `Bot wallet ${meta.address} was removed from the app. The SOL in it stays on-chain, reachable with its backup.`);
      return app.wallet(true);
    },
    async withdraw(to: string, sol: number | 'max') {
      if (typeof to !== 'string' || looksLikeSecret(to)) throw new Error('paste the public address to send to');
      const dest = parseAddress(to.trim());
      if (!dest) throw new Error('not a Solana address');
      const signer = await botSigner();
      if (dest === signer.address) throw new Error('that is the bot wallet itself');
      if (sol !== 'max' && (typeof sol !== 'number' || !Number.isFinite(sol) || sol <= 0)) throw new Error('enter an amount in SOL, or Max');
      const balance = (await discovery.rpc.call<{ value: number }>('getBalance', [signer.address, { commitment: 'confirmed' }])).value;
      // While live positions are open the bot needs its fee reserve to sell them.
      const keep = config.mode === 'live' && portfolio.positions.length > 0 ? Math.round(HARD_LIMITS.minReserveSol * LAMPORTS) : 0;
      const max = balance - TRANSFER_FEE_LAMPORTS - keep;
      const lamports = sol === 'max' ? max : Math.round(sol * LAMPORTS);
      if (max <= 0 || lamports <= 0) throw new Error(`nothing to send: the wallet holds ${(balance / LAMPORTS).toFixed(6)} SOL${keep ? ' and keeps 0.02 SOL to sell open positions' : ''}`);
      if (lamports > max) throw new Error(`at most ${(max / LAMPORTS).toFixed(6)} SOL can be sent (the network fee${keep ? ' and the 0.02 SOL kept to sell open positions' : ''} stay)`);
      const left = balance - lamports - TRANSFER_FEE_LAMPORTS;
      if (left > 0 && left < RENT_EXEMPT_MIN_LAMPORTS) throw new Error(`leave at least ${(RENT_EXEMPT_MIN_LAMPORTS / LAMPORTS).toFixed(5)} SOL in the wallet (Solana's minimum), or send everything with Max`);
      log.warn(`withdrawing ${(lamports / LAMPORTS).toFixed(6)} SOL to ${dest}`);
      const res = await sendTransfer(discovery.rpc, signer, dest, lamports);
      if (res.confirmed && config.mode === 'live') portfolio.setCash(left / LAMPORTS);
      const amount = +(lamports / LAMPORTS).toFixed(9);
      alerter.send(res.confirmed ? 'warn' : 'critical', res.confirmed
        ? `Sent ${amount} SOL from the bot wallet to ${dest}.`
        : `Sending ${amount} SOL to ${dest} ${res.error ?? 'is not confirmed yet'} (transaction ${res.signature}).`);
      return { ...res, sol: amount, wallet: await app.wallet(true) };
    },
    async reclaimRent() {
      const signer = await botSigner();
      // Tokens the bot holds or is selling keep their accounts (an empty one may be about to be refilled).
      const keep = new Set([...portfolio.positions.map((p) => p.mint)]);
      const res = await reclaimRent(discovery.rpc, signer, { keep, maxTx: 2 });
      const sol = +(res.lamports / LAMPORTS).toFixed(6);
      if (res.closed === 0 && !res.error) throw new Error('no empty token accounts to close');
      if (res.closed && config.mode === 'live') portfolio.setCash(portfolio.cashSol + sol);
      log.warn(`closed ${res.closed} empty token account(s): ${sol} SOL of rent back`, { error: res.error });
      return { ...res, sol, wallet: await app.wallet(true) };
    },
    async saveRpc(url: string | null) {
      if (url === null || url === '') { await vault.sealValue(RPC_SECRET, null); log.warn('private RPC removed'); return { answersTokenReads: false }; }
      let u: URL;
      try { u = new URL(url.trim()); } catch { throw new Error('not a URL: paste the full https://… address your RPC provider gave you'); }
      if (u.protocol !== 'https:') throw new Error('the RPC URL must start with https://');
      // Test it before saving: a balance read, and the token-balance read live sells need.
      const test = new SolanaRpc([u.toString()], 5, 10_000);
      const probe = walletSource().address ?? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
      try { await test.call('getBalance', [probe]); } catch (err) { throw new Error(`that RPC did not answer (${String(err instanceof Error ? err.message : err).replace(u.toString(), u.host).slice(0, 140)})`); }
      const tokenReads = await test.call('getTokenAccountsByOwner', [probe, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }]).then(() => true, () => false);
      await vault.sealValue(RPC_SECRET, u.toString());
      log.warn(`private RPC saved (${u.host}); used from the next restart`);
      return { host: hostOf(u.toString()), answersTokenReads: tokenReads };
    },
    async goLiveBlockers() {
      const w = await app.wallet(true);
      return w.readiness.filter((r) => r.id !== 'ack' && r.id !== 'mode' && !r.ok).map((r) => `${r.label}: ${r.detail}`);
    },
    vault,
    lab() {
      const key = JSON.stringify([exitParamsOf(config), config.safety.minTokenAgeMinutes, config.risk.positionSizeSol]);
      if (labCache && labCache.key === key && Date.now() - labCache.report.at < LAB_CACHE_MS) return labCache.report;
      labCache = { key, report: runLab(sql, config) };
      return labCache.report;
    },
  };
  return app;
}
