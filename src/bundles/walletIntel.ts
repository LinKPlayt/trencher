import type { SolanaRpc } from '../data/rpc.js';
import { log } from '../logger.js';
import type { Sql } from '../store/sql.js';

/** Signatures fetched per wallet. A wallet with fewer total txs is "fresh" and its funder is resolvable. */
export const SIG_LIMIT = 100;
const RECHECK_MS = 6 * 3_600_000;

export interface WalletFunding {
  address: string;
  /** Source of the wallet's first SOL inflow; null if not resolvable (old/busy wallet, or no transfer found). */
  funder: string | null;
  fundedAt?: number;
  fundedLamports?: number;
  /** Total transactions seen, capped at SIG_LIMIT (=> "SIG_LIMIT or more"). */
  txCount: number;
  firstSeenAt?: number;
  checkedAt: number;
}

export const isFresh = (f: WalletFunding | undefined, threshold: number) => !!f && f.txCount < threshold;

interface ParsedIx { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } }
interface ParsedTx {
  blockTime?: number | null;
  transaction: { message: { accountKeys: { pubkey: string }[]; instructions: ParsedIx[] } };
  meta: { innerInstructions?: { instructions: ParsedIx[] }[] | null; preBalances: number[]; postBalances: number[] } | null;
}

/**
 * Pure: find who funded `wallet` in its first transaction.
 * Prefers explicit System transfers / createAccount into the wallet (largest wins);
 * falls back to the fee payer if the wallet's balance went up.
 */
export function findFunder(tx: ParsedTx, wallet: string): { funder: string; lamports: number } | null {
  const ixs = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
  let best: { funder: string; lamports: number } | null = null;
  for (const ix of ixs) {
    const t = ix.parsed?.type, info = ix.parsed?.info;
    if (ix.program !== 'system' || !info) continue;
    let src: unknown, dst: unknown;
    if (t === 'transfer' || t === 'transferWithSeed') { src = info.source; dst = info.destination; }
    else if (t === 'createAccount' || t === 'createAccountWithSeed') { src = info.source; dst = info.newAccount; }
    else continue;
    const lamports = Number(info.lamports ?? 0);
    if (dst === wallet && typeof src === 'string' && src !== wallet && (!best || lamports > best.lamports)) best = { funder: src, lamports };
  }
  if (best) return best;
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const i = keys.indexOf(wallet);
  const payer = keys[0];
  if (i > 0 && payer && tx.meta && tx.meta.postBalances[i]! > tx.meta.preBalances[i]!) {
    return { funder: payer, lamports: tx.meta.postBalances[i]! - tx.meta.preBalances[i]! };
  }
  return null;
}

/** Resolves and caches wallet funding sources over RPC. */
export class WalletIntel {
  private cache = new Map<string, WalletFunding>();
  private inflight = new Map<string, Promise<WalletFunding | null>>();

  /** Lean storage (Cloudflare Free): keep the cache in memory only, capped at this many wallets. */
  memoryOnlyCap?: number;

  constructor(private rpc: SolanaRpc, private db?: Sql, private concurrency = 4) {}

  private static PUT = `INSERT INTO wallets (address, funder, funded_at, funded_lamports, tx_count, first_seen_at, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET
        funder = COALESCE(wallets.funder, excluded.funder), funded_at = COALESCE(wallets.funded_at, excluded.funded_at),
        funded_lamports = COALESCE(wallets.funded_lamports, excluded.funded_lamports),
        tx_count = excluded.tx_count, first_seen_at = COALESCE(wallets.first_seen_at, excluded.first_seen_at), checked_at = excluded.checked_at`;

  private cached(address: string, now: number): WalletFunding | undefined {
    let f = this.cache.get(address);
    if (!f && this.db) {
      const r = this.db.get<{ funder: string | null; funded_at: number | null; funded_lamports: number | null; tx_count: number; first_seen_at: number | null; checked_at: number }>(
        'SELECT * FROM wallets WHERE address = ?', address);
      if (r) {
        f = { address, funder: r.funder, fundedAt: r.funded_at ?? undefined, fundedLamports: r.funded_lamports ?? undefined, txCount: r.tx_count, firstSeenAt: r.first_seen_at ?? undefined, checkedAt: r.checked_at };
        this.cache.set(address, f);
      }
    }
    // The funder is permanent; only re-check wallets whose funder is still unknown and might become resolvable.
    if (f && (f.funder || now - f.checkedAt < RECHECK_MS)) return f;
    return undefined;
  }

  /** Funding for many wallets; failures are omitted from the result (caller decides how to treat gaps). */
  async lookup(addresses: string[], now = Date.now()): Promise<Map<string, WalletFunding>> {
    const out = new Map<string, WalletFunding>();
    const todo: string[] = [];
    for (const a of new Set(addresses)) {
      const c = this.cached(a, now);
      if (c) out.set(a, c); else todo.push(a);
    }
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const a = todo[i++]!;
        const f = await this.resolveOnce(a, now);
        if (f) out.set(a, f);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, todo.length) }, worker));
    return out;
  }

  private resolveOnce(address: string, now: number) {
    let p = this.inflight.get(address);
    if (!p) {
      p = this.resolve(address, now).finally(() => this.inflight.delete(address));
      this.inflight.set(address, p);
    }
    return p;
  }

  private async resolve(address: string, now: number): Promise<WalletFunding | null> {
    try {
      const sigs = await this.rpc.call<{ signature: string; blockTime: number | null; err: unknown }[]>(
        'getSignaturesForAddress', [address, { limit: SIG_LIMIT, commitment: 'confirmed' }]);
      const f: WalletFunding = { address, funder: null, txCount: sigs.length, checkedAt: now };
      const oldest = sigs.at(-1);
      if (oldest?.blockTime) f.firstSeenAt = oldest.blockTime * 1000;
      // Only a wallet whose whole history fits in one page has a knowable first transaction.
      if (oldest && sigs.length < SIG_LIMIT) {
        const tx = await this.rpc.call<ParsedTx | null>('getTransaction', [oldest.signature,
          { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
        const found = tx ? findFunder(tx, address) : null;
        if (found) { f.funder = found.funder; f.fundedLamports = found.lamports; f.fundedAt = f.firstSeenAt; }
      }
      this.cache.set(address, f);
      if (this.memoryOnlyCap !== undefined) {
        // Oldest first (Map keeps insertion order).
        while (this.cache.size > this.memoryOnlyCap) this.cache.delete(this.cache.keys().next().value!);
        return f;
      }
      this.db?.run(WalletIntel.PUT, address, f.funder, f.fundedAt ?? null, f.fundedLamports ?? null, f.txCount, f.firstSeenAt ?? null, now);
      return f;
    } catch (err) {
      log.debug('wallet funding lookup failed', { address, err: String(err) });
      return null;
    }
  }
}
