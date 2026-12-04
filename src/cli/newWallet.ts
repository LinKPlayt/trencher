/** Usage: npm run wallet:new   - generate a dedicated bot keypair in ./keys (gitignored). */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';

const kp = await Keypair.generate();
mkdirSync('keys', { recursive: true, mode: 0o700 });
const path = `keys/bot.keypair.json`;
if (existsSync(path)) { console.error(`${path} already exists - refusing to overwrite`); process.exit(1); }
writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
console.log(`public key: ${kp.publicKey.toBase58()}`);
console.log(`saved to:   ${path}  (keep this secret; back it up offline)`);
console.log(`set WALLET_KEYPAIR_PATH=${path} in .env`);
