import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { loadConfig, LIVE_ACK_PHRASE } from '../src/config.js';
import { parseTransaction } from '../src/execution/transaction.js';
import { verify } from '../src/execution/signer.js';
import { openDb } from '../src/store/db.js';
import { KeyValue } from '../src/store/sql.js';
import { accountFromKey, accountsFromPhrase, accountsFromSecret, deriveEd25519 } from '../src/wallet/keys.js';
import { saveModeChoice, withAppSettings } from '../src/wallet/appSettings.js';
import { transferMessage } from '../src/wallet/transfer.js';
import { closableAccounts, closeAccountsMessage } from '../src/wallet/rent.js';
import { qrPath } from '../src/wallet/qr.js';
import { VaultLocked, WalletVault } from '../src/wallet/vault.js';

// A published test phrase; its addresses were checked against an independent implementation (ed25519-hd-key).
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const ADDR0 = 'BLeUXTx9thHGT7VJUtF9vHEmfMDgW1nnKZ9UVer2CoLX'; // m/44'/501'/0'/0' (Phantom, Solflare)
const ADDR1 = 'EdjcxP8MmXP4yRHguEVoH75kbXVfZNFXPgNfL9NqcXXK'; // m/44'/501'/1'/0'
const ADDR_SHORT = '6UbR42ttwWY9QBrpkv1ff8bVu6DmFtrny9hej3EFjsuh'; // m/44'/501'/0'
const ADDR_CLI = 'EPcM3RcpE9DnDxuJiFLHMf6jfxAW3QT5yCjwRDNeH8SV'; // solana-keygen (no derivation)
const TOKEN = 'dashboard-token-0123456789';

type RpcFn = (method: string, params: unknown[]) => unknown;
const stubRpc = (a: App, fn: RpcFn) => { a.discovery.rpc.call = (async (m: string, p: unknown[]) => fn(m, p)) as never; };

async function paperApp(opts: { secret?: string; env?: Record<string, string> } = {}) {
  const sql = openDb(':memory:');
  const vault = new WalletVault(sql, opts.secret ?? TOKEN);
  const app = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', ...opts.env }), sql, { vault, runtime: 'cloudflare', leanStorage: true });
  stubRpc(app, (m) => (m === 'getBalance' ? { value: 0 } : m === 'getMultipleAccounts' ? { value: [] } : { value: [] }));
  return app;
}

describe('wallet keys', () => {
  it('derives the same accounts as Phantom, Solflare and solana-keygen (SLIP-0010 vectors too)', async () => {
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const seed = Uint8Array.from(Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'));
    expect(hex(deriveEd25519(seed, []))).toBe('2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7');
    expect(hex(deriveEd25519(seed, [0]))).toBe('68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3');
    const acc = await accountsFromPhrase(`  ${PHRASE.toUpperCase().replace(/ /g, '   ')} `); // case and spacing don't matter
    const by = Object.fromEntries(acc.map((a) => [a.path!.id, a.address]));
    expect(by).toMatchObject({ 'bip44-0': ADDR0, 'bip44-1': ADDR1, 'bip44-short-0': ADDR_SHORT, cli: ADDR_CLI });
  });

  it('explains a bad phrase without repeating it', async () => {
    await expect(accountsFromPhrase(PHRASE.split(' ').slice(0, 11).join(' '))).rejects.toThrow(/12 or 24 words; this has 11/);
    await expect(accountsFromPhrase(PHRASE.replace('wave', 'wavy'))).rejects.toThrow(/word 5 is not in the recovery word list/);
    const swapped = PHRASE.replace('legal winner', 'winner legal');
    const err = await accountsFromPhrase(swapped).catch((e: Error) => e.message);
    expect(err).toMatch(/not in this order/);
    expect(err).not.toMatch(/winner|legal/);
  });

  it('imports a private key in base58 or as a byte list, and refuses an address or a damaged key', async () => {
    const k = (await accountsFromPhrase(PHRASE))[0]!;
    expect((await accountFromKey(bs58.encode(k.secretKey))).address).toBe(ADDR0);
    expect((await accountFromKey(JSON.stringify([...k.secretKey]))).address).toBe(ADDR0);
    // A pasted address is 32 bytes too: treating it as a key would make a wallet anyone could open.
    await expect(accountFromKey(ADDR0)).rejects.toThrow(/wallet address, not a private key/);
    const bad = new Uint8Array(k.secretKey); bad[40] = bad[40]! ^ 1;
    await expect(accountFromKey(bs58.encode(bad))).rejects.toThrow(/damaged/);
    await expect(accountsFromSecret('hello there')).rejects.toThrow(/neither a recovery phrase/);
    await expect(accountFromKey('0OIl')).rejects.toThrow(/not a private key/);
  });
});

describe('wallet vault', () => {
  it('seals the key: the database holds no key material, and another secret cannot open it', async () => {
    const sql = openDb(':memory:');
    const k = (await accountsFromPhrase(PHRASE))[0]!;
    const v = new WalletVault(sql, TOKEN);
    await v.save(k.secretKey, { address: ADDR0, origin: 'created', createdAt: 1 }, PHRASE);
    const raw = JSON.stringify(sql.all('SELECT * FROM kv'));
    expect(raw).not.toContain(bs58.encode(k.secretKey));
    expect(raw).not.toContain('legal');
    expect(v.meta()).toEqual({ address: ADDR0, origin: 'created', createdAt: 1, hasPhrase: true });
    const s = await v.unlock();
    expect(bs58.encode(s!.secretKey)).toBe(bs58.encode(k.secretKey));
    expect(s!.phrase).toBe(PHRASE);
    await expect(new WalletVault(sql, 'another-token-0123456789').unlock()).rejects.toBeInstanceOf(VaultLocked);
    // The address is bound to the ciphertext: pointing the record at another address breaks it.
    const kv = new KeyValue(sql);
    kv.set('wallet.vault', { ...kv.get<object>('wallet.vault'), address: ADDR1 });
    await expect(v.unlock()).rejects.toBeInstanceOf(VaultLocked);
  });
});

describe('the bot wallet in the app', () => {
  it('creates a wallet whose phrase restores it, and asks for a backup before it counts', async () => {
    const a = await paperApp();
    const { phrase, wallet } = await a.createWallet();
    expect(phrase.split(' ')).toHaveLength(12);
    expect(wallet).toMatchObject({ source: 'vault', vault: { origin: 'created', hasPhrase: true }, manage: { create: false, remove: true } });
    expect((await accountsFromPhrase(phrase))[0]!.address).toBe(wallet.address);
    expect(wallet.readiness.find((r) => r.id === 'key')).toMatchObject({ ok: false, detail: expect.stringMatching(/not backed up/) });
    await expect(a.removeWallet(wallet.address!)).rejects.toThrow(/back up its recovery phrase first/);
    await expect(a.createWallet()).rejects.toThrow(/already set up/);
    // Two creates sent at once: one wins, the other is refused instead of replacing it.
    const c = await paperApp();
    const both = await Promise.allSettled([c.createWallet(), c.createWallet()]);
    const won = both.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/already/);
    expect(c.vault.meta()!.address).toBe((won[0] as PromiseFulfilledResult<{ wallet: { address?: string } }>).value.wallet.address);
    await expect(a.watchWallet(ADDR1)).rejects.toThrow(/bot wallet is set up/);
    const shown = await a.revealWallet();
    expect(shown.phrase).toBe(phrase);
    expect((await accountFromKey(shown.privateKey)).address).toBe(wallet.address);
    const after = await a.confirmBackup();
    expect(after.readiness.find((r) => r.id === 'key')?.ok).toBe(true);
    await expect(a.removeWallet(ADDR1)).rejects.toThrow(/not the saved wallet/);
    expect((await a.removeWallet(wallet.address!)).address).toBeUndefined();
    a.engine.stop();
  });

  it('imports from a phrase at the account in use, and keeps only that key (never the phrase)', async () => {
    const a = await paperApp();
    stubRpc(a, (m, p) => {
      if (m === 'getMultipleAccounts') return { value: (p[0] as string[]).map((x) => (x === ADDR1 ? { lamports: 2.5e9 } : null)) };
      return { value: 0 };
    });
    const preview = await a.previewImport(PHRASE);
    expect(preview.kind).toBe('phrase');
    expect(preview.suggested).toBe('bip44-1');
    expect(preview.accounts.find((x) => x.address === ADDR1)).toMatchObject({ balanceSol: 2.5, used: true });
    const w = await a.importWallet(PHRASE, preview.suggested);
    expect(w).toMatchObject({ address: ADDR1, source: 'vault', vault: { origin: 'phrase', hasPhrase: false, path: "m/44'/501'/1'/0'" } });
    expect(w.vault?.backedUpAt).toBeGreaterThan(0); // the owner already has it
    expect((await a.revealWallet()).phrase).toBeUndefined();
    a.engine.stop();
  });

  it('refuses to manage the wallet when a key is set on the server, or without a secret to seal it', async () => {
    const k = (await accountsFromPhrase(PHRASE))[0]!;
    const a = await paperApp({ env: { WALLET_SECRET_KEY: bs58.encode(k.secretKey) } });
    const w = await a.wallet();
    expect(w).toMatchObject({ source: 'key', address: ADDR0, manage: { create: false, import: false, withdraw: true } });
    await expect(a.createWallet()).rejects.toThrow(/set on the server/);
    a.engine.stop();
    const b = await paperApp({ secret: '' });
    await expect(b.createWallet()).rejects.toThrow(/DASHBOARD_TOKEN/);
    b.engine.stop();
  });

  it('trades live with the wallet saved in the app (no WALLET_SECRET_KEY needed)', async () => {
    const sql = openDb(':memory:');
    const vault = new WalletVault(sql, TOKEN);
    const k = (await accountsFromPhrase(PHRASE))[0]!;
    await vault.save(k.secretKey, { address: ADDR0, origin: 'key', createdAt: 1, backedUpAt: 1 });
    const live = await createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', TRADING_MODE: 'live', LIVE_TRADING_ACK: LIVE_ACK_PHRASE, LIVE_REQUIRE_PAPER_PROOF: 'false' }), sql, { vault, runtime: 'node' });
    expect(live.live?.address).toBe(ADDR0);
    // Nothing to spend until the first reconcile reads the wallet (not the paper starting balance).
    expect(live.portfolio.cashSol).toBe(0);
    expect(live.risk.canOpen(live.portfolio)).toMatchObject({ ok: false, reason: expect.stringMatching(/not enough cash/) });
    await expect(live.removeWallet(ADDR0)).rejects.toThrow(/switch to paper first/);
    live.engine.stop();
    // Locked (the server secret changed): live mode refuses to start rather than trade blind.
    await expect(createApp(loadConfig({ DISCOVERY_SOURCES: 'dexscreener', TRADING_MODE: 'live', LIVE_TRADING_ACK: LIVE_ACK_PHRASE }), sql,
      { vault: new WalletVault(sql, 'changed-token-0123456789'), runtime: 'node' })).rejects.toBeInstanceOf(VaultLocked);
  });
});

describe('withdraw', () => {
  it('builds a System Program transfer the network accepts (checked by simulation), signed by the bot wallet', async () => {
    const from = bs58.decode(ADDR0), to = bs58.decode(ADDR1), bh = bs58.decode(ADDR_CLI);
    const msg = transferMessage(from, to, 1_000_000n, bh);
    expect([...msg.subarray(0, 4)]).toEqual([1, 0, 1, 3]);
    expect([...msg.slice(-12)]).toEqual([2, 0, 0, 0, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0]); // Transfer, 1_000_000 LE
  });

  it('sends SOL, keeps the rent minimum rule, and refuses its own address or a pasted secret', async () => {
    const a = await paperApp();
    const { wallet } = await a.createWallet();
    let sent: Uint8Array | undefined;
    stubRpc(a, (m, p) => {
      if (m === 'getBalance') return { value: 1e9 };
      if (m === 'getLatestBlockhash') return { value: { blockhash: ADDR_CLI, lastValidBlockHeight: 1 } };
      if (m === 'sendTransaction') { sent = Uint8Array.from(atob(p[0] as string), (c) => c.charCodeAt(0)); return 'sig'; }
      if (m === 'getSignatureStatuses') return { value: [{ err: null, confirmationStatus: 'confirmed' }] };
      return { value: [] };
    });
    await expect(a.withdraw(wallet.address!, 0.1)).rejects.toThrow(/bot wallet itself/);
    await expect(a.withdraw(PHRASE, 0.1)).rejects.toThrow(/public address/);
    await expect(a.withdraw(ADDR1, 0.9995)).rejects.toThrow(/leave at least 0.00089 SOL/);
    await expect(a.withdraw(ADDR1, 2)).rejects.toThrow(/at most 0.999995 SOL/);
    const r = await a.withdraw(ADDR1, 'max');
    expect(r).toMatchObject({ confirmed: true, sol: 0.999995 });
    const tx = parseTransaction(sent!);
    expect(tx.accountKeys.slice(0, 2)).toEqual([wallet.address, ADDR1]);
    expect(await verify(bs58.decode(wallet.address!), tx.message, sent!.subarray(1, 65))).toBe(true);
    a.engine.stop();
  });
});

describe('deposit QR code', () => {
  it('encodes the address locally as one SVG path with a quiet border', () => {
    const { size, d } = qrPath(ADDR0);
    expect(size).toBe(37); // version 4 (33 modules) + 2 on each side; decoded back to ADDR0 with jsQR when written
    expect(d.startsWith('M2 2h7v1h-7z')).toBe(true); // top-left finder pattern
    expect(d).toMatch(/^(M\d+ \d+h\d+v1h-\d+z)+$/);
  });
});

describe('rent back from empty token accounts', () => {
  const TOKENKEG = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const acct = (owner: string, pubkey: string, amount: string, extra: Record<string, unknown> = {}) => ({
    pubkey, account: { lamports: 2_039_280, data: { parsed: { info: { mint: `M${pubkey}`, owner, state: 'initialized', tokenAmount: { amount, decimals: 6, uiAmount: Number(amount) }, ...extra } } } },
  });

  it('closes only empty accounts the owner can close, in a message the token program accepts', () => {
    const owner = ADDR0;
    const list = [
      acct(owner, ADDR1, '0'), acct(owner, ADDR_SHORT, '5'), acct(owner, ADDR_CLI, '0', { state: 'frozen' }),
      acct(owner, 'So11111111111111111111111111111111111111112', '0', { closeAuthority: ADDR1 }),
      acct(owner, 'SysvarRent111111111111111111111111111111111', '0', { extensions: [{ extension: 'transferFeeAmount', state: { withheldAmount: 7 } }] }),
      acct(ADDR1, 'SysvarC1ock11111111111111111111111111111111', '0'),
    ];
    expect(closableAccounts(owner, TOKENKEG, list as never)).toEqual([{ address: ADDR1, program: TOKENKEG, mint: `M${ADDR1}`, lamports: 2_039_280 }]);
    // Checked on mainnet by simulation: the token program reads it as CloseAccount (it refused a non-empty account).
    const bh = bs58.decode(ADDR_CLI);
    const msg = closeAccountsMessage(bs58.decode(owner), [{ address: ADDR1, program: TOKENKEG }, { address: ADDR_SHORT, program: TOKENKEG }], bh);
    const keys = (i: number) => bs58.encode(msg.subarray(4 + 32 * i, 36 + 32 * i));
    expect([...msg.subarray(0, 4)]).toEqual([1, 0, 1, 4]); // the owner signs; the program is the one read-only account
    expect([keys(0), keys(1), keys(2), keys(3)]).toEqual([owner, ADDR1, ADDR_SHORT, TOKENKEG]);
    expect([...msg.subarray(4 + 32 * 4 + 32)]).toEqual([2, 3, 3, 1, 0, 0, 1, 9, 3, 3, 2, 0, 0, 1, 9]);
    expect(() => closeAccountsMessage(bs58.decode(owner), [], bh)).toThrow(/1 to 20/);
    // A plain transfer compiles to the layout checked on mainnet before.
    expect([...transferMessage(bs58.decode(owner), bs58.decode(ADDR1), 1n, bh).subarray(4 + 96 + 32)]).toEqual([1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('shows the rent the bot wallet can get back, and closes those accounts (held tokens keep theirs)', async () => {
    const a = await paperApp();
    const { wallet } = await a.createWallet();
    const me = wallet.address!;
    let sent: Uint8Array | undefined;
    stubRpc(a, (m, p) => {
      if (m === 'getBalance') return { value: 1e8 };
      if (m === 'getTokenAccountsByOwner') {
        return (p[1] as { programId: string }).programId === TOKENKEG ? { value: [acct(me, ADDR1, '0'), acct(me, ADDR_SHORT, '0'), acct(me, ADDR_CLI, '9')] } : { value: [] };
      }
      if (m === 'getLatestBlockhash') return { value: { blockhash: ADDR_CLI, lastValidBlockHeight: 1 } };
      if (m === 'sendTransaction') { sent = Uint8Array.from(atob(p[0] as string), (c) => c.charCodeAt(0)); return 'sig'; }
      if (m === 'getSignatureStatuses') return { value: [{ err: null, confirmationStatus: 'confirmed' }] };
      return { value: [] };
    });
    const w = await a.wallet(true);
    expect(w).toMatchObject({ emptyTokenAccounts: 2, reclaimable: { accounts: 2, sol: 0.004079 }, manage: { reclaim: true } });
    // The bot holds the token of one empty account: that one stays open.
    a.portfolio.open({ mint: `M${ADDR_SHORT}`, symbol: 'X', tokensRaw: 1n, costSol: 0.01 });
    const r = await a.reclaimRent();
    expect(r).toMatchObject({ closed: 1, sol: 0.002039, signatures: [expect.any(String)] });
    const tx = parseTransaction(sent!);
    expect(tx.accountKeys).toEqual([me, ADDR1, TOKENKEG]);
    expect(await verify(bs58.decode(me), tx.message, sent!.subarray(1, 65))).toBe(true);
    a.engine.stop();
  });
});

describe('settings saved in the app', () => {
  it('lays mode, acknowledgement and a private RPC over the config; a new TRADING_MODE deploy wins', async () => {
    const sql = openDb(':memory:');
    const vault = new WalletVault(sql, TOKEN);
    const env = { TRADING_MODE: 'paper', RPC_URL: 'https://deployed.example' };
    saveModeChoice(sql, env, 'live');
    new KeyValue(sql).set('live.ack', { at: 1 });
    await vault.sealValue('rpcUrl', 'https://mainnet.example/?api-key=secret');
    const { env: out, state } = await withAppSettings(env, sql, vault);
    expect(out).toMatchObject({ TRADING_MODE: 'live', LIVE_TRADING_ACK: LIVE_ACK_PHRASE, RPC_URL: 'https://mainnet.example/?api-key=secret' });
    expect(String(out.RPC_FALLBACK_URLS).split(',')[0]).toBe('https://deployed.example');
    expect(state).toEqual({ modeChoice: 'live', ackInApp: true, rpcInApp: { host: 'mainnet.example' } });
    expect(JSON.stringify(sql.all('SELECT * FROM kv'))).not.toContain('api-key=secret');
    // Deployed TRADING_MODE changed since the choice: the config file is in charge again.
    expect((await withAppSettings({ ...env, TRADING_MODE: 'live' }, sql, vault)).state.modeChoice).toBeUndefined();
    // Choosing the deployed mode just clears the choice.
    saveModeChoice(sql, env, 'paper');
    expect(new KeyValue(sql).get('mode.choice')).toBeUndefined();
  });
});
