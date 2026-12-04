import { existsSync } from 'node:fs';
import { bootstrap } from './bootstrap.js';
import { log } from './logger.js';

const KILL_FILE = 'data/KILL';
const app = await bootstrap();
const { engine, controls, config } = app;

log.info('trencher starting', {
  mode: config.mode,
  wallet: app.live?.address ?? config.wallet.publicKey ?? '(none - paper)',
  cash: app.portfolio.cashSol,
  strategy: app.strategy.name,
  discovery: config.discovery.sources,
  entryOnBondingCurve: config.discovery.entryOnBondingCurve,
  positionSizeSol: config.risk.positionSizeSol,
  controls: controls.state(),
});

let running = true;
const stop = () => {
  if (!running) { log.warn('forced exit'); process.exit(1); }
  log.info('stopping after current tick... (Ctrl+C again to force)');
  running = false;
  app.hub.flush();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
// SQLite writes are synchronous, so this final save works even on an abrupt exit.
process.once('exit', () => app.hub.flush());

engine.start();
while (running) {
  const started = Date.now();
  // Touching data/KILL engages the same kill switch the dashboard and CLI use.
  if (existsSync(KILL_FILE) && !controls.state().killed) controls.kill(`kill file ${KILL_FILE}`);
  try { await engine.tick(); } catch (err) { log.error('tick failed', { err: String(err) }); }
  const wait = config.engine.loopIntervalSeconds * 1000 - (Date.now() - started);
  if (running && wait > 0) await new Promise((r) => setTimeout(r, wait));
}
engine.stop();
app.db.close();
