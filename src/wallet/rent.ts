import bs58 from 'bs58';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../constants.js';
import type { SolanaRpc } from '../data/rpc.js';
import type { Signer } from '../execution/signer.js';
import { compileMessage, sendMessage, type Instruction } from './transfer.js';

/**
 * Every token the bot buys gets a token account, which locks ~0.002 SOL of rent. Selling empties the account but
 * doesn't close it, so the rent stays locked (about 4% of a 0.05 SOL trade). Closing an empty account returns it.
 */

/** An empty token account the wallet can close, and the rent it holds. */
export interface ClosableAccount { address: string; program: string; mint: string; lamports: number }

/** Closes per transaction: keeps it well under Solana's 1232-byte limit. */
export const CLOSES_PER_TX = 20;

interface RawAccount {
  pubkey: string;
  account: {
    lamports: number;
    data: { parsed: { info: {
      mint: string; owner: string; state?: string; closeAuthority?: string;
      tokenAmount: { amount: string };
      extensions?: { extension: string; state?: { withheldAmount?: number | string } }[];
    } } };
  };
}

/**
 * The empty accounts in a getTokenAccountsByOwner (jsonParsed) result that the owner can close: zero balance, not
 * frozen, no other close authority, and (Token-2022) no withheld transfer fees, any of which makes the close fail.
 */
export function closableAccounts(owner: string, program: string, accounts: RawAccount[]): ClosableAccount[] {
  return accounts.filter((a) => {
    const info = a.account.data.parsed.info;
    if (info.tokenAmount.amount !== '0' || info.owner !== owner) return false;
    if (info.state && info.state !== 'initialized') return false;
    if (info.closeAuthority && info.closeAuthority !== owner) return false;
    return !(info.extensions ?? []).some((e) => e.extension === 'transferFeeAmount' && Number(e.state?.withheldAmount ?? 0) > 0);
  }).map((a) => ({ address: a.pubkey, program, mint: a.account.data.parsed.info.mint, lamports: a.account.lamports }));
}

/** Reads the wallet's closable empty token accounts under both token programs (2 requests). */
export async function findClosable(rpc: SolanaRpc, owner: string): Promise<ClosableAccount[]> {
  const opts = { encoding: 'jsonParsed', commitment: 'confirmed' };
  const out: ClosableAccount[] = [];
  for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const r = await rpc.call<{ value: RawAccount[] }>('getTokenAccountsByOwner', [owner, { programId: program }, opts]);
    out.push(...closableAccounts(owner, program, r.value));
  }
  return out;
}

/** The message closing `accounts` (all owned by `owner`), the rent going back to `owner`. */
export function closeAccountsMessage(owner: Uint8Array, accounts: { address: string; program: string }[], recentBlockhash: Uint8Array): Uint8Array {
  if (accounts.length === 0 || accounts.length > CLOSES_PER_TX) throw new Error(`close 1 to ${CLOSES_PER_TX} accounts per transaction`);
  const ixs: Instruction[] = accounts.map((a) => ({
    program: bs58.decode(a.program),
    // CloseAccount: the account, where its lamports go, and its owner (signing).
    accounts: [{ key: bs58.decode(a.address), writable: true }, { key: owner, writable: true }, { key: owner, writable: false, signer: true }],
    data: Uint8Array.of(9),
  }));
  return compileMessage(owner, ixs, recentBlockhash);
}

export interface ReclaimResult { closed: number; lamports: number; signatures: string[]; error?: string }

/**
 * Closes the wallet's empty token accounts, at most `maxTx` transactions of CLOSES_PER_TX each, skipping `keep`
 * (mints the bot holds or is selling). Stops at the first transaction that fails or isn't confirmed.
 */
export async function reclaimRent(rpc: SolanaRpc, signer: Signer, opts: { keep?: Set<string>; maxTx?: number; found?: ClosableAccount[] } = {}): Promise<ReclaimResult> {
  const found = (opts.found ?? await findClosable(rpc, signer.address)).filter((a) => !opts.keep?.has(a.mint));
  const res: ReclaimResult = { closed: 0, lamports: 0, signatures: [] };
  for (let i = 0; i < Math.min(opts.maxTx ?? 2, Math.ceil(found.length / CLOSES_PER_TX)); i++) {
    const batch = found.slice(i * CLOSES_PER_TX, (i + 1) * CLOSES_PER_TX);
    const r = await sendMessage(rpc, signer, (bh) => closeAccountsMessage(signer.publicKey, batch, bh));
    res.signatures.push(r.signature);
    if (!r.confirmed) { res.error = r.error ?? 'not confirmed yet'; break; }
    res.closed += batch.length;
    res.lamports += batch.reduce((s, a) => s + a.lamports, 0);
  }
  return res;
}
