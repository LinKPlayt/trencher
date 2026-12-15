import bs58 from 'bs58';
import { LAMPORTS_PER_SOL, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../constants.js';
import type { SolanaRpc } from '../data/rpc.js';
import { closableAccounts, type ClosableAccount } from './rent.js';

/**
 * Where the wallet shown in the app comes from:
 *   live - the wallet live mode trades from (its key is loaded);
 *   key  - a wallet key is configured (WALLET_SECRET_KEY / WALLET_KEYPAIR_PATH) but the bot is in paper mode;
 *   vault - a wallet made or imported in the app, sealed in the database (paper mode: nothing is traded with it);
 *   env  - WALLET_PUBLIC_KEY, an address to watch;
 *   app  - an address pasted in the app, to watch. Read-only: nothing can be signed or sent with it.
 */
export type WalletSource = 'live' | 'key' | 'vault' | 'env' | 'app';

export interface WalletToken {
  mint: string;
  /** Raw base-unit amount (can exceed 2^53). */
  amount: string;
  decimals: number;
  uiAmount: number;
  program: 'token' | 'token-2022';
}

export interface WalletBalances {
  balanceSol: number;
  /** Token accounts holding something, largest first. */
  tokens: WalletToken[];
  /** All token accounts, empty ones included (each locks ~0.002 SOL of rent until closed). */
  tokenAccounts: number;
  emptyTokenAccounts: number;
  /** Empty accounts the wallet can close to get their rent back (see wallet/rent.ts). */
  closable: ClosableAccount[];
  /** Token accounts could not be read (the SOL balance still could). Live trading needs them for every sell. */
  tokensError?: string;
}

/** A Solana address (base58 of 32 bytes), trimmed; undefined if it isn't one. Private keys (64 bytes) are refused. */
export function parseAddress(s: unknown): string | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return undefined;
  try { return bs58.decode(t).length === 32 ? t : undefined; } catch { return undefined; }
}

/**
 * True for text that looks like a private key (64 bytes as base58, or a JSON byte array) or a recovery phrase
 * (12 to 24 words): never accepted, saved or logged.
 */
export function looksLikeSecret(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (t.startsWith('[') && t.split(',').length >= 32) return true;
  if (/^([a-z]+\s+){11,23}[a-z]+$/i.test(t)) return true;
  if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(t)) return false;
  try { return bs58.decode(t).length === 64; } catch { return false; }
}

type ParsedAccount = Parameters<typeof closableAccounts>[2][number] & {
  account: { data: { parsed: { info: { tokenAmount: { amount: string; decimals: number; uiAmount: number | null } } } } };
};

/**
 * SOL and token balances of an address: 3 RPC requests (balance, then token accounts under each token program).
 * The SOL balance must be read; token accounts are best effort (free public RPCs often refuse that request).
 */
export async function readBalances(rpc: SolanaRpc, address: string): Promise<WalletBalances> {
  const opts = { encoding: 'jsonParsed', commitment: 'confirmed' };
  const [bal, classicR, t22R] = await Promise.all([
    rpc.call<{ value: number }>('getBalance', [address, { commitment: 'confirmed' }]),
    rpc.call<{ value: ParsedAccount[] }>('getTokenAccountsByOwner', [address, { programId: TOKEN_PROGRAM }, opts]).then((r) => ({ r }), (e: unknown) => ({ e })),
    rpc.call<{ value: ParsedAccount[] }>('getTokenAccountsByOwner', [address, { programId: TOKEN_2022_PROGRAM }, opts]).then((r) => ({ r }), (e: unknown) => ({ e })),
  ]);
  const failed = 'e' in classicR ? classicR.e : 'e' in t22R ? t22R.e : undefined;
  const classic = 'r' in classicR ? classicR.r : { value: [] as ParsedAccount[] };
  const t22 = 'r' in t22R ? t22R.r : { value: [] as ParsedAccount[] };
  const all = [
    ...classic.value.map((a) => ({ a, program: 'token' as const })),
    ...t22.value.map((a) => ({ a, program: 'token-2022' as const })),
  ];
  // Several accounts can hold the same mint: add them up.
  const byMint = new Map<string, WalletToken>();
  let empty = 0;
  for (const { a, program } of all) {
    const info = a.account.data.parsed.info;
    const raw = BigInt(info.tokenAmount.amount);
    if (raw === 0n) { empty++; continue; }
    const prev = byMint.get(info.mint);
    const amount = (prev ? BigInt(prev.amount) : 0n) + raw;
    const decimals = info.tokenAmount.decimals;
    byMint.set(info.mint, { mint: info.mint, amount: amount.toString(), decimals, uiAmount: Number(amount) / 10 ** decimals, program });
  }
  return {
    balanceSol: bal.value / LAMPORTS_PER_SOL,
    tokens: [...byMint.values()].sort((x, y) => y.uiAmount - x.uiAmount),
    tokenAccounts: all.length,
    emptyTokenAccounts: empty,
    closable: [...closableAccounts(address, TOKEN_PROGRAM, classic.value), ...closableAccounts(address, TOKEN_2022_PROGRAM, t22.value)],
    tokensError: failed === undefined ? undefined : String(failed instanceof Error ? failed.message : failed).slice(0, 200),
  };
}

/** Balances of one address, read at most every `ttlMs` (the app asks when the Wallet card is open). */
export class WalletReader {
  private cache?: { address: string; at: number; value?: WalletBalances; error?: string };

  constructor(private rpc: SolanaRpc, private ttlMs = 30_000) {}

  async read(address: string, force = false, now = Date.now()): Promise<{ at: number; value?: WalletBalances; error?: string }> {
    const c = this.cache;
    if (!force && c && c.address === address && now - c.at < this.ttlMs) return c;
    try {
      this.cache = { address, at: now, value: await readBalances(this.rpc, address) };
    } catch (err) {
      this.cache = { address, at: now, error: String(err instanceof Error ? err.message : err).slice(0, 200) };
    }
    return this.cache;
  }
}
