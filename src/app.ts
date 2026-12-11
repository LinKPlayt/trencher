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
import { Portfolio } from './portfolio/portfolio.js';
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
    lab() {
      const key = JSON.stringify([exitParamsOf(config), config.safety.minTokenAgeMinutes, config.risk.positionSizeSol]);
      if (labCache && labCache.key === key && Date.now() - labCache.report.at < LAB_CACHE_MS) return labCache.report;
      labCache = { key, report: runLab(sql, config) };
      return labCache.report;
    },
  };
  return app;
}
