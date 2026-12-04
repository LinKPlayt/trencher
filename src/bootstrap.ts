import { Connection } from '@solana/web3.js';
import { config } from './config.js';
import { JupiterClient } from './data/jupiter.js';
import { createDiscovery } from './discovery/index.js';
import { Engine } from './engine.js';
import { createLiveExecutor } from './execution/live.js';
import { PaperExecutor } from './execution/paper.js';
import { setLogLevel } from './logger.js';
import { Portfolio } from './portfolio/portfolio.js';
import { RiskManager } from './risk/riskManager.js';
import { MomentumStrategy } from './strategy/momentum.js';
import { Wallet } from './wallet/wallet.js';

export async function bootstrap() {
  setLogLevel(config.engine.logLevel);
  const connection = new Connection(config.rpcUrl, 'confirmed');
  const wallet = await Wallet.load(connection, config.wallet);
  const jup = new JupiterClient(config.engine.jupiterApiUrl);
  const executor = config.mode === 'live' ? createLiveExecutor() : new PaperExecutor(jup, config.risk.slippageBps);
  const portfolio = new Portfolio(`data/${config.mode}-portfolio.json`, config.wallet.paperStartingSol);
  const risk = new RiskManager(config.risk);
  const strategy = new MomentumStrategy();
  const discovery = createDiscovery(config);
  const { hub, bundles } = discovery;
  const engine = new Engine({ cfg: config, jup, executor, portfolio, risk, strategy, hub, bundles });
  return { config, connection, wallet, jup, executor, portfolio, risk, strategy, hub, discovery, engine };
}
