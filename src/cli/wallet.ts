/**
 * Usage: npm run wallet            - the bot wallet's balance and what live trading still needs
 *        npm run wallet -- <ADDR>  - watch a wallet by its public address (read-only; paper mode without a key)
 *        npm run wallet -- --stop  - stop watching it
 * Read-only: never asks for, prints or stores a private key.
 */
import { bootstrap } from '../bootstrap.js';

const arg = process.argv[2];
const app = await bootstrap();
try {
  const w = arg === '--stop' ? await app.watchWallet(null) : arg ? await app.watchWallet(arg) : await app.wallet(true);
  const src = { live: 'bot wallet (live, signs trades)', key: 'bot wallet (key loaded; paper mode signs nothing)', app: 'watched (read-only)', env: 'WALLET_PUBLIC_KEY (read-only)' };
  console.log('');
  if (w.address) {
    console.log(`wallet:  ${w.address}  [${w.source ? src[w.source] : '?'}]`);
    console.log(`balance: ${w.balanceSol != null ? w.balanceSol.toFixed(4) + ' SOL' : w.error ?? 'not read'}`);
    if (w.tokensError) console.log(`tokens:  not readable on this RPC (${w.tokensError})`);
    else for (const t of w.tokens.slice(0, 10)) console.log(`         ${(t.symbol ?? t.mint.slice(0, 8)).padEnd(12)} ${t.uiAmount}${t.held ? '  [bot position]' : ''}`);
  } else console.log('wallet:  none (npm run wallet -- <ADDRESS> to watch one, or npm run wallet:new to make a bot wallet)');
  if (w.keyError) console.log(`key:     ${w.keyError}`);
  console.log(`\nTo trade with a real wallet (${w.readiness.filter((r) => r.ok).length}/${w.readiness.length}):`);
  for (const r of w.readiness) {
    console.log(`  ${r.ok ? 'OK  ' : 'TODO'}  ${r.label}: ${r.detail}`);
    if (!r.ok && r.fix) console.log(`        -> ${r.fix}`);
  }
  console.log(`\nHard limits in live mode: ${w.limits.maxTradeSol} SOL a trade, ${w.limits.maxDailySpendSol} SOL a day, ${w.limits.reserveSol} SOL always kept for fees.`);
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
} finally {
  app.db.close();
  process.exit();
}
