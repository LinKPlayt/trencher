import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../config.js';

/** Node config: .env + process.env. */
export const config = loadConfig(process.env);

/** Live-mode secret on Node: WALLET_SECRET_KEY, or the keypair file at WALLET_KEYPAIR_PATH. */
export function nodeSecretKey(): string | undefined {
  if (config.wallet.secretKey) return config.wallet.secretKey;
  if (config.wallet.keypairPath) return readFileSync(config.wallet.keypairPath, 'utf8');
  return undefined;
}
