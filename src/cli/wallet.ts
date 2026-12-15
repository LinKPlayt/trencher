/**
 * The bot wallet from the command line (Node runner):
 *   npm run wallet                        balance, tokens and what live trading still needs
 *   npm run wallet -- create              make a new bot wallet (12-word recovery phrase, shown once)
 *   npm run wallet -- import              use a wallet you have (recovery phrase or private key, typed hidden)
 *   npm run wallet -- withdraw <ADDR> <SOL|max>   send SOL from the bot wallet
 *   npm run wallet -- reclaim             close empty token accounts: their rent (~0.002 SOL each) comes back
 *   npm run wallet -- watch <ADDR>        watch any wallet by its public address (read-only); --stop to stop
 * create and import save keys/bot.keypair.json (readable by you only), which the bot uses without any .env change.
 * Secrets are read without echo and never logged; the file is the only place they are written.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { bootstrap } from '../bootstrap.js';
import { config, DEFAULT_KEYPAIR_PATH } from '../node/env.js';
import { accountsFromPhrase, accountsFromSecret, newPhrase } from '../wallet/keys.js';

const [cmd, ...args] = process.argv.slice(2);
// `watch <ADDR>`, or the older `npm run wallet -- <ADDR> | --stop`.
const watchArg = cmd === 'watch' ? args[0] ?? '' : cmd && (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(cmd) || cmd === '--stop') ? cmd : undefined;

let piped: string[] | undefined;
async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    // Input from a pipe or file: read it all once, one line per question.
    if (!piped) {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      piped = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    }
    process.stdout.write(question + '\n');
    return piped.shift() ?? '';
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    if (hidden && process.stdin.isTTY) {
      // Print the prompt, then nothing of what is typed.
      const r = rl as unknown as { _writeToOutput: (s: string) => void };
      let shown = false;
      r._writeToOutput = (s: string) => { if (!shown) { process.stdout.write(s); shown = true; } };
    }
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}

function saveKeypair(secretKey: Uint8Array) {
  if (existsSync(DEFAULT_KEYPAIR_PATH)) throw new Error(`${DEFAULT_KEYPAIR_PATH} already exists: move it somewhere safe first (it is a wallet)`);
  mkdirSync('keys', { recursive: true, mode: 0o700 });
  writeFileSync(DEFAULT_KEYPAIR_PATH, JSON.stringify([...secretKey]), { mode: 0o600 });
  chmodSync(DEFAULT_KEYPAIR_PATH, 0o600);
}

const blockedByConfig = () => config.wallet.secretKey || config.wallet.keypairPath
  ? `a wallet is already configured in .env (${config.wallet.secretKey ? 'WALLET_SECRET_KEY' : 'WALLET_KEYPAIR_PATH'}): remove it first to use a new one`
  : undefined;

async function status() {
  const app = await bootstrap();
  try {
    const w = watchArg !== undefined ? await app.watchWallet(watchArg === '--stop' ? null : watchArg) : await app.wallet(true);
    const src = { live: 'bot wallet (live, signs trades)', key: 'bot wallet (paper mode: nothing is signed)', vault: 'bot wallet saved in the app', app: 'watched (read-only)', env: 'WALLET_PUBLIC_KEY (read-only)' };
    console.log('');
    if (w.address) {
      console.log(`wallet:  ${w.address}  [${w.source ? src[w.source] : '?'}]`);
      console.log(`balance: ${w.balanceSol != null ? w.balanceSol.toFixed(4) + ' SOL' : w.error ?? 'not read'}`);
      if (w.tokensError) console.log(`tokens:  not readable on this RPC (${w.tokensError})`);
      if (w.reclaimable?.accounts) console.log(`rent:    ${w.reclaimable.sol.toFixed(4)} SOL locked in ${w.reclaimable.accounts} empty token account(s): npm run wallet -- reclaim gets it back`);
      else for (const t of w.tokens.slice(0, 10)) console.log(`         ${(t.symbol ?? t.mint.slice(0, 8)).padEnd(12)} ${t.uiAmount}${t.held ? '  [bot position]' : ''}`);
    } else console.log('wallet:  none yet. npm run wallet -- create (new) or npm run wallet -- import (one you have)');
    if (w.keyError) console.log(`key:     ${w.keyError}`);
    console.log(`\nTo trade with a real wallet (${w.readiness.filter((r) => r.ok).length}/${w.readiness.length}):`);
    for (const r of w.readiness) {
      console.log(`  ${r.ok ? 'OK  ' : 'TODO'}  ${r.label}: ${r.detail}`);
      if (!r.ok && r.fix) console.log(`        -> ${r.fix}`);
    }
    console.log(`\nHard limits in live mode: ${w.limits.maxTradeSol} SOL a trade, ${w.limits.maxDailySpendSol} SOL a day, ${w.limits.reserveSol} SOL always kept for fees.`);
  } finally { app.db.close(); }
}

async function create() {
  const blocked = blockedByConfig();
  if (blocked) throw new Error(blocked);
  const phrase = newPhrase();
  const k = (await accountsFromPhrase(phrase))[0]!;
  saveKeypair(k.secretKey);
  console.log(`\nNew bot wallet: ${k.address}`);
  console.log(`Saved to ${DEFAULT_KEYPAIR_PATH} (only your user can read it). The bot uses it from the next start.\n`);
  console.log('Recovery phrase. Write these 12 words down on paper, in order, and keep them offline.');
  console.log('They restore this wallet in Phantom or Solflare. This is the only time they are shown.\n');
  phrase.split(' ').forEach((w, i) => console.log(`  ${String(i + 1).padStart(2)}. ${w}`));
  console.log(`\nThen send a little SOL to ${k.address} and run npm run wallet.`);
}

async function importWallet() {
  const blocked = blockedByConfig();
  if (blocked) throw new Error(blocked);
  if (existsSync(DEFAULT_KEYPAIR_PATH)) throw new Error(`${DEFAULT_KEYPAIR_PATH} already exists: move it somewhere safe first (it is a wallet)`);
  console.log('A wallet only for the bot is safest: the bot can spend whatever is in it, up to its hard limits.');
  const secret = await ask('Recovery phrase or private key (nothing is shown while you type): ', true);
  const { kind } = await accountsFromSecret(secret); // validates before anything else (no network)
  const passphrase = kind === 'phrase' ? await ask('Passphrase, if the wallet has one (Enter for none): ', true) : '';
  const app = await bootstrap();
  try {
    const preview = await app.previewImport(secret, passphrase);
    let id = preview.suggested;
    if (preview.kind === 'phrase') {
      const shown = preview.accounts.filter((a) => a.used || a.id === preview.suggested);
      console.log('\nAccounts in this phrase:');
      shown.forEach((a, i) => console.log(`  ${i + 1}. ${a.address}  ${a.balanceSol != null ? a.balanceSol.toFixed(4) + ' SOL' : ''}  ${a.label}${a.id === id ? '  [suggested]' : ''}`));
      const pick = (await ask(`Use which one? [${shown.findIndex((a) => a.id === id) + 1}] `)).trim();
      if (pick) { const a = shown[Number(pick) - 1]; if (!a) throw new Error('no such account'); id = a.id; }
    }
    const { accounts } = await accountsFromSecret(secret, passphrase);
    const chosen = preview.kind === 'key' ? accounts[0] : accounts.find((a) => a.path?.id === id);
    if (!chosen) throw new Error('no such account');
    saveKeypair(chosen.secretKey);
    for (const a of accounts) a.secretKey.fill(0);
    console.log(`\nBot wallet: ${chosen.address}, saved to ${DEFAULT_KEYPAIR_PATH}. The bot uses it from the next start.`);
  } finally { app.db.close(); }
}

async function withdraw() {
  const [to, amount] = args;
  if (!to || !amount) throw new Error('usage: npm run wallet -- withdraw <ADDRESS> <SOL|max>');
  const sol = amount === 'max' ? 'max' : Number(amount);
  const app = await bootstrap();
  try {
    const w = await app.wallet(true);
    console.log(`From ${w.address} (${w.balanceSol?.toFixed(6) ?? '?'} SOL) to ${to}: ${amount} SOL`);
    if ((await ask('Send? Type yes: ')).trim().toLowerCase() !== 'yes') { console.log('Not sent.'); return; }
    const r = await app.withdraw(to, sol);
    console.log(r.confirmed ? `Sent ${r.sol} SOL. Transaction ${r.signature}` : `Not confirmed yet (${r.error ?? 'still pending'}). Transaction ${r.signature}: check it on solscan.io before trying again.`);
  } finally { app.db.close(); }
}

async function reclaim() {
  const app = await bootstrap();
  try {
    const w = await app.wallet(true);
    if (!w.reclaimable?.accounts) { console.log(w.tokensError ? `Token accounts are not readable on this RPC (${w.tokensError}).` : 'No empty token accounts to close.'); return; }
    console.log(`${w.address}: ${w.reclaimable.accounts} empty token account(s) hold ${w.reclaimable.sol.toFixed(6)} SOL of rent.`);
    if ((await ask('Close them and get the SOL back? Type yes: ')).trim().toLowerCase() !== 'yes') { console.log('Nothing done.'); return; }
    const r = await app.reclaimRent();
    console.log(`Closed ${r.closed}: ${r.sol} SOL back.${r.error ? ` Stopped early: ${r.error} (transaction ${r.signatures.at(-1)}).` : ''}`);
  } finally { app.db.close(); }
}

try {
  if (cmd === 'create') await create();
  else if (cmd === 'import') await importWallet();
  else if (cmd === 'withdraw') await withdraw();
  else if (cmd === 'reclaim') await reclaim();
  else if (!cmd || cmd === 'status' || watchArg !== undefined) await status();
  else throw new Error(`unknown command "${cmd}" (create | import | withdraw | reclaim | watch)`);
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
}
process.exit();
