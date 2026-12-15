/** Usage: npm run wallet:new   - generate a dedicated bot keypair in ./keys (gitignored). See also npm run wallet -- create. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { Signer } from '../execution/signer.js';

const path = 'keys/bot.keypair.json';
if (existsSync(path)) { console.error(`${path} already exists - refusing to overwrite`); process.exit(1); }

// 32 random bytes are the Ed25519 seed; the Solana CLI keypair format is seed || public key (64 bytes).
const seed = crypto.getRandomValues(new Uint8Array(32));
const signer = await Signer.fromSecret(seed);
mkdirSync('keys', { recursive: true, mode: 0o700 });
writeFileSync(path, JSON.stringify([...seed, ...signer.publicKey]), { mode: 0o600 });
console.log(`public key: ${signer.address}`);
console.log(`saved to:   ${path}  (keep this secret; back it up offline)`);
console.log(`Node:       used automatically from the next start (npm run wallet -- create also gives a recovery phrase)`);
console.log(`Cloudflare: easier in the app (Settings › Wallet › Create wallet); or npx wrangler secret put WALLET_SECRET_KEY`);
