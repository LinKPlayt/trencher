import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { loadConfig } from '../config.js';

/** Node config: .env + process.env. */
export const config = loadConfig(process.env);

/** Where `npm run wallet -- create | import` and `npm run wallet:new` save the bot wallet. */
export const DEFAULT_KEYPAIR_PATH = 'keys/bot.keypair.json';

/**
 * The bot wallet's secret on Node: WALLET_SECRET_KEY, the keypair file at WALLET_KEYPAIR_PATH, or else the file the
 * wallet commands write (keys/bot.keypair.json), so a wallet made with them is used without editing .env.
 */
export function nodeSecretKey(): string | undefined {
  if (config.wallet.secretKey) return config.wallet.secretKey;
  if (config.wallet.keypairPath) return readFileSync(config.wallet.keypairPath, 'utf8');
  if (existsSync(DEFAULT_KEYPAIR_PATH)) return readFileSync(DEFAULT_KEYPAIR_PATH, 'utf8');
  return undefined;
}
