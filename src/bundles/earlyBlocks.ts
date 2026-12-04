import type { SolanaRpc } from '../data/rpc.js';
import { decodePumpFunTrades } from '../discovery/pumpfunChain.js';
import type { CurveTrade } from '../discovery/types.js';
import type { WatchEntry } from '../discovery/watchlist.js';
import { log } from '../logger.js';
import type { EarlyActivity } from '../types.js';
import { summarizeEarly } from './earlyTracker.js';
import type { SniperRegistry } from './snipers.js';

/** pump.fun tokens: 1B supply, 6 decimals. */
const PUMP_SUPPLY_RAW = 1_000_000_000_000_000n;
/** JSON-RPC errors for slots that produced no block (skipped / not available). */
const NO_BLOCK_CODES = new Set([-32007, -32009, -32004]);

interface BlockTx {
  transaction: { signatures: string[] };
  meta: { err: unknown; logMessages?: string[] | null } | null;
}

/**
 * Rebuilds a launch's first-blocks trading from the blocks themselves, for launches the live chain stream
 * didn't see (stream gap, or no stream at all - e.g. on Cloudflare, where decoding every pump.fun log
 * isn't affordable). Cost: 1 getTransaction (if the slot is unknown) + (window+1) getBlock calls, and
 * only for candidates that already passed the cheap pre-screen.
 */
export class EarlyBlockReconstructor {
  private attempted = new Set<string>();
  rebuilt = 0;
  failed = 0;

  constructor(private rpc: SolanaRpc, private windowSlots: number, private snipers?: SniperRegistry) {}

  /** Returns undefined when the launch can't be reconstructed (unknown create tx, not pump.fun, RPC failure). */
  async reconstruct(e: WatchEntry): Promise<EarlyActivity | undefined> {
    if (e.platform !== 'pump.fun' || (!e.createSlot && !e.createSignature) || this.attempted.has(e.mint)) return undefined;
    this.attempted.add(e.mint);
    try {
      let slot = e.createSlot;
      if (!slot) {
        const tx = await this.rpc.call<{ slot: number } | null>('getTransaction', [e.createSignature,
          { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
        if (!tx) throw new Error('create transaction not found');
        slot = tx.slot;
      }
      const trades: CurveTrade[] = [];
      let complete = true;
      for (let s = slot; s <= slot + this.windowSlots; s++) {
        const block = await this.getBlock(s);
        if (block === 'missing') continue; // skipped slot: nothing could have traded in it
        if (block === 'error') { complete = false; continue; }
        for (const tx of block) {
          if (!tx.meta || tx.meta.err || !tx.meta.logMessages) continue;
          trades.push(...decodePumpFunTrades(tx.meta.logMessages, tx.transaction.signatures[0] ?? '', s, (m) => m === e.mint));
        }
      }
      const dev = new Set(e.devWallets ?? (e.creator ? [e.creator] : []));
      const early = summarizeEarly(slot, this.windowSlots, trades, dev, PUMP_SUPPLY_RAW, complete);
      const now = Date.now();
      for (const b of early.buyers) if (!b.isDev) this.snipers?.record(b.wallet, e.mint, e.creator, e.launchedAt ?? now);
      this.rebuilt++;
      log.debug(`early trades rebuilt from blocks for ${e.symbol ?? e.mint}`, { slot, buyers: early.buyers.length, complete });
      return early;
    } catch (err) {
      this.failed++;
      log.debug(`early-trade reconstruction failed for ${e.mint}`, { err: String(err) });
      return undefined;
    }
  }

  private async getBlock(slot: number): Promise<BlockTx[] | 'missing' | 'error'> {
    try {
      const b = await this.rpc.call<{ transactions: BlockTx[] } | null>('getBlock', [slot, {
        encoding: 'json', transactionDetails: 'full', rewards: false, maxSupportedTransactionVersion: 1, commitment: 'confirmed',
      }]);
      return b ? b.transactions : 'missing';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== undefined && NO_BLOCK_CODES.has(code)) return 'missing';
      log.debug(`getBlock ${slot} failed`, { err: String(err) });
      return 'error';
    }
  }

  prune(max = 20_000) {
    if (this.attempted.size > max) this.attempted.clear();
  }
}
