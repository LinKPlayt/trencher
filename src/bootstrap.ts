import { createApp } from './app.js';
import { log } from './logger.js';
import { config, nodeSecretKey } from './node/env.js';
import { openDb } from './store/db.js';

/** Node composition: the SQLite file + the shared app. */
export async function bootstrap() {
  const db = openDb(config.dbPath);
  // In paper mode a configured key only gives the app its wallet address; an unreadable key file must not stop paper trading.
  let secretKey: string | undefined;
  try { secretKey = nodeSecretKey(); } catch (err) {
    if (config.mode === 'live') throw err;
    log.warn('wallet key file could not be read', { err: String(err) });
  }
  const app = await createApp(config, db, { secretKey, runtime: 'node' });
  return { ...app, db, hub: app.discovery.hub };
}
