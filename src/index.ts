import { bootstrap } from './bootstrap.js';
import { log } from './logger.js';

const app = await bootstrap();
const bal = await app.wallet.solBalance().catch(() => null);

log.info('trencher starting', {
  mode: app.config.mode,
  wallet: app.wallet.publicKey?.toBase58() ?? '(none - paper only)',
  onChainSol: bal,
  paperCash: app.portfolio.cashSol,
  strategy: app.strategy.name,
  discovery: app.config.discovery.sources,
  entryOnBondingCurve: app.config.discovery.entryOnBondingCurve,
  positionSizeSol: app.config.risk.positionSizeSol,
});

await app.engine.run();
