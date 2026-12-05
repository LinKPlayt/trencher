import { Alerter } from './alerts.js';
import type { Config } from './config.js';
import { Controls } from './control/controls.js';
import { Overrides } from './control/overrides.js';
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
import { KeyValue, type Sql } from './store/sql.js';
import { AiStrategy } from './strategy/ai.js';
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
  strategies: { momentum: Strategy; ai?: Strategy };
  /** Switch between the rules and Claude from the app; remembered across restarts. */
  setStrategy(kind: string): Strategy;
}

export interface AppOptions {
  /** Wallet secret (64-byte key) for live mode. Falls back to config.wallet.secretKey. */
  secretKey?: string | Uint8Array;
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
  const discovery = createDiscovery(config, sql);

  let executor: Executor;
  let live: LiveExecutor | undefined;
  if (config.mode === 'live') {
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
  const ai: Strategy | undefined = config.strategy.anthropicApiKey ? new AiStrategy({
    apiKey: config.strategy.anthropicApiKey,
    model: config.strategy.aiModel,
    minConviction: config.strategy.aiMinConviction,
    maxCallsPerHour: config.strategy.aiMaxCallsPerHour,
  }) : undefined;
  const kv = new KeyValue(sql);
  const choice = kv.get<string>('strategy.choice') ?? config.strategy.kind;
  if (choice === 'ai' && !ai) log.warn('AI strategy selected but ANTHROPIC_API_KEY is not set - using momentum-v0');
  const strategy: Strategy = choice === 'ai' && ai ? ai : momentum;

  const alerter = new Alerter(config.alerts, `trencher ${config.mode}`);
  const push = new PushHub(sql);
  alerter.addSink({
    active: () => push.count > 0,
    send: (level, title, body) => push.send({ title, body, level, tag: level === 'trade' ? undefined : level, url: '/' }),
  });
  const history = new History(sql);
  const solPrice = new SolPrice();
  // Seed the SOL trend from stored snapshots, so the regime gate isn't blind for an hour after a restart or deploy.
  for (const pt of history.equity(config.mode, 3 * 3_600_000, Date.now(), 1000)) if (pt.solUsd) solPrice.add(pt.solUsd, pt.at);
  const regime = new MarketRegime(sql, solPrice, config.regime);
  const recap = new DailyRecap(sql, { portfolio, history, regime, solPrice }, (title, body) => alerter.send('info', body, title));
  if (alerter.enabled) log.info('alerts enabled', { level: config.alerts.level });
  const risk = new RiskManager(config.risk, controls);
  const engine = new Engine({
    cfg: config, jup, executor, portfolio, risk, strategy, controls, journal,
    hub: discovery.hub, bundles: discovery.bundles, earlyBlocks: discovery.earlyBlocks,
    outcomes: config.journal.shadowTracking ? new OutcomeTracker(journal) : undefined,
    reconcile: live ? () => live.reconcile(portfolio) : undefined,
    preBuyCheck: config.safety.onchainPrebuyCheck
      ? async (mint) => (await checkMintOnChain(discovery.rpc, mint)).problems
      : undefined,
    alert: (level, text) => alerter.send(level, text),
    history, solPrice, regime, recap,
  });
  const app: App = {
    config, sql, jup, executor, live, portfolio, controls, risk, strategy, journal, discovery, engine, alerter, history, solPrice, regime, overrides, push, recap,
    strategies: { momentum, ai },
    setStrategy(kind: string) {
      const next = kind === 'ai' ? ai : kind === 'momentum' ? momentum : undefined;
      if (kind === 'ai' && !ai) throw new Error('Add an ANTHROPIC_API_KEY secret to the Worker first');
      if (!next) throw new Error('strategy must be "momentum" or "ai"');
      kv.set('strategy.choice', kind);
      engine.setStrategy(next);
      app.strategy = next;
      log.warn(`strategy switched to ${next.name}`);
      return next;
    },
  };
  return app;
}
