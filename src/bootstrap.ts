import { createApp } from './app.js';
import { config, nodeSecretKey } from './node/env.js';
import { openDb } from './store/db.js';

/** Node composition: the SQLite file + the shared app. */
export async function bootstrap() {
  const db = openDb(config.dbPath);
  const app = await createApp(config, db, { secretKey: config.mode === 'live' ? nodeSecretKey() : undefined });
  return { ...app, db, hub: app.discovery.hub };
}
