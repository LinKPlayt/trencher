import { createApp } from './app.js';
import { log } from './logger.js';
import { config, nodeSecretKey } from './node/env.js';
import { openDb } from './store/db.js';
import { WalletVault } from './wallet/vault.js';

/** Node composition: the SQLite file + the shared app. */
export async function bootstrap() {
  const db = openDb(config.dbPath);
  // In paper mode a configured key only gives the app its wallet address; an unreadable key file must not stop paper trading.
  let secretKey: string | undefined;
  try { secretKey = nodeSecretKey(); } catch (err) {
    if (config.mode === 'live') throw err;
    log.warn('wallet key file could not be read', { err: String(err) });
  }
  // A wallet saved from the app (same database) is unlocked with the same server secret as on Cloudflare.
  const vault = new WalletVault(db, process.env.WALLET_VAULT_KEY || process.env.DASHBOARD_TOKEN);
  const app = await createApp(config, db, { secretKey, runtime: 'node', vault });
  return { ...app, db, hub: app.discovery.hub };
}
