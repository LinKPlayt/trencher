import { LAMPORTS_PER_SOL, SOL_MINT } from '../constants.js';
import type { JupiterClient, JupQuote } from '../data/jupiter.js';
import { sleep } from '../data/http.js';
import type { SolanaRpc } from '../data/rpc.js';
import { log } from '../logger.js';
import type { Portfolio } from '../portfolio/portfolio.js';
import type { BuyFill, Executor, SellFill } from './executor.js';
import type { Signer } from './signer.js';
import { signTransaction, toBase64 } from './transaction.js';
import { findClosable, reclaimRent } from '../wallet/rent.js';

/**
 * Ceilings compiled into the code. Configuration can only LOWER these, never raise them:
 * a typo in an env var must not be able to bet the wallet.
 */
export const HARD_LIMITS = {
  maxTradeSol: 1,
  maxDailySpendSol: 5,
  /** Never spend below this wallet balance (fees, rent for token accounts). */
  minReserveSol: 0.02,
  maxPriorityFeeLamports: 5_000_000,
  maxSlippageBps: 1_500,
  /** Sells may retry with more slippage, up to this: getting out of a crashing token beats holding it to zero. */
  maxSellSlippageBps: 3_000,
} as const;

/** Slippage steps for a sell: the configured value, then double, then the sell ceiling. */
export function sellSlippageLadder(baseBps: number): number[] {
  const cap = HARD_LIMITS.maxSellSlippageBps;
  return [...new Set([baseBps, Math.min(baseBps * 2, cap), cap].map((b) => Math.min(Math.max(1, Math.round(b)), cap)))].sort((a, b) => a - b);
}

/** A swap sent but neither confirmed nor expired in time: it may still have landed. */
export class OutcomeUnknown extends Error {
  constructor(readonly signature: string, message: string) { super(message); this.name = 'OutcomeUnknown'; }
}

/** A swap that definitely did NOT execute (slippage exceeded, expired): safe to retry. */
const retryableSwapError = (err: unknown) => /failed on-chain|expired \(blockhash/.test(String(err));

export interface LiveLimits {
  maxTradeSol: number;
  maxDailySpendSol: number;
  priorityFeeMaxLamports: number;
  slippageBps: number;
}

export function effectiveLimits(cfg: LiveLimits): LiveLimits {
  return {
    maxTradeSol: Math.min(cfg.maxTradeSol, HARD_LIMITS.maxTradeSol),
    maxDailySpendSol: Math.min(cfg.maxDailySpendSol, HARD_LIMITS.maxDailySpendSol),
    priorityFeeMaxLamports: Math.min(cfg.priorityFeeMaxLamports, HARD_LIMITS.maxPriorityFeeLamports),
    slippageBps: Math.min(cfg.slippageBps, HARD_LIMITS.maxSlippageBps),
  };
}

interface TokenBalance { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }
interface TxMeta {
  err: unknown;
  fee: number;
  preBalances: number[];
  postBalances: number[];
  preTokenBalances?: TokenBalance[];
  postTokenBalances?: TokenBalance[];
}

const CONFIRM_TIMEOUT_MS = 75_000;
/** Empty token accounts (each holding ~0.002 SOL of rent) that make closing them worth a transaction. */
const AUTO_RECLAIM_MIN = 3;
const REBROADCAST_MS = 2_000;

/**
 * Real swaps through Jupiter: quote -> build -> sign (WebCrypto) -> send/rebroadcast -> confirm ->
 * read the actual fill from the confirmed transaction's balance changes.
 */
export class LiveExecutor implements Executor {
  readonly kind = 'live' as const;
  private limits: LiveLimits;
  /** Sells whose outcome was unknown (timed out), by mint: checked before selling that token again. Memory only. */
  private unsettledSells = new Map<string, string>();

  constructor(
    private jup: JupiterClient,
    private rpc: SolanaRpc,
    private signer: Signer,
    limits: LiveLimits,
    /** SOL spent on buys today (journal), for the daily cap. */
    private spentToday: () => number,
    private sendRpc: SolanaRpc = rpc,
  ) {
    this.limits = effectiveLimits(limits);
  }

  get address() { return this.signer.address; }

  async solBalance(): Promise<number> {
    const r = await this.rpc.call<{ value: number }>('getBalance', [this.signer.address, { commitment: 'confirmed' }]);
    return r.value / LAMPORTS_PER_SOL;
  }

  /** Raw on-chain balance of `mint` across our token accounts (both token programs). */
  async tokenBalance(mint: string): Promise<bigint> {
    const r = await this.rpc.call<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
      'getTokenAccountsByOwner', [this.signer.address, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  }

  async buy(mint: string, sizeSol: number): Promise<BuyFill> {
    const L = this.limits;
    if (!(sizeSol > 0)) throw new Error('bad size');
    if (sizeSol > L.maxTradeSol) throw new Error(`size ${sizeSol} SOL exceeds per-trade cap ${L.maxTradeSol} SOL`);
    const spent = this.spentToday();
    if (spent + sizeSol > L.maxDailySpendSol) throw new Error(`daily spend cap: ${spent.toFixed(3)} + ${sizeSol} > ${L.maxDailySpendSol} SOL`);
    const balance = await this.solBalance();
    if (balance - sizeSol < HARD_LIMITS.minReserveSol) throw new Error(`balance ${balance.toFixed(4)} SOL too low for ${sizeSol} SOL + reserve`);

    const q = await this.jup.quote(SOL_MINT, mint, BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL)), L.slippageBps);
    const before = await this.tokenBalance(mint);
    let result: { meta: TxMeta; signature: string };
    try {
      result = await this.execute(q);
    } catch (err) {
      // Outcome unknown (timeout): if the tokens arrived anyway, book them rather than orphan them.
      if (!(err instanceof OutcomeUnknown)) throw err;
      await sleep(5_000);
      const got = (await this.tokenBalance(mint)) - before;
      if (got <= 0n) throw err;
      log.warn('buy confirmed late via balance check', { mint, tokens: got.toString() });
      return { tokenAmountRaw: got, solSpent: sizeSol, route: routeOf(q) + ' (late)' };
    }
    const { meta, signature } = result;
    const tokens = this.tokenDelta(meta, mint);
    if (tokens <= 0n) throw new Error(`buy ${signature} confirmed but no ${mint} received`);
    const solSpent = -this.solDelta(meta);
    return { tokenAmountRaw: tokens, solSpent, route: routeOf(q), signature };
  }

  /**
   * Sells, retrying with more slippage when a swap fails on-chain or expires (typical in a fast dump,
   * exactly when an exit matters most). An "outcome unknown" timeout is never retried blindly.
   */
  async sell(mint: string, tokenAmountRaw: bigint): Promise<SellFill> {
    // An earlier sell of this token timed out: if it landed after all, that is this sell. Selling again would sell
    // twice (a take-profit) or find nothing left and book the exit as a total loss.
    const landed = await this.settleEarlierSell(mint);
    if (landed) return landed;
    const ladder = sellSlippageLadder(this.limits.slippageBps);
    for (let i = 0; ; i++) {
      // Never try to sell more than we actually hold on-chain (partial fills, manual transfers).
      const onChain = await this.tokenBalance(mint);
      const amount = tokenAmountRaw > onChain ? onChain : tokenAmountRaw;
      if (amount <= 0n) return { solReceived: 0, route: 'none (no on-chain balance)' };
      const q = await this.jup.quote(mint, SOL_MINT, amount, ladder[i]!);
      try {
        const { meta, signature } = await this.execute(q);
        const route = routeOf(q) + (i > 0 ? ` (retry ${i}, ${ladder[i]! / 100}% slippage)` : '');
        return { solReceived: Math.max(0, this.solDelta(meta)), route, signature };
      } catch (err) {
        if (err instanceof OutcomeUnknown) this.unsettledSells.set(mint, err.signature);
        if (i + 1 >= ladder.length || !retryableSwapError(err)) throw err;
        log.warn(`sell failed, retrying with ${ladder[i + 1]! / 100}% slippage`, { mint, err: String(err).slice(0, 160) });
      }
    }
  }

  /** The fill of an earlier timed-out sell of `mint` if it landed; undefined if it didn't (or there was none). */
  private async settleEarlierSell(mint: string): Promise<SellFill | undefined> {
    const signature = this.unsettledSells.get(mint);
    if (!signature) return undefined;
    const st = await this.rpc.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>(
      'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const s = st.value[0];
    // Not found: its blockhash has expired by now (the timeout outlasts it), so it never will land.
    if (!s || s.err || !(s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
      if (!s || s.err) this.unsettledSells.delete(mint);
      if (s && !s.err) throw new Error(`earlier sell ${signature} is still processing - not selling twice`);
      return undefined;
    }
    // Forgotten only once its fill is read: if that fails, the next try checks again rather than selling twice.
    const meta = await this.fetchMeta(signature);
    this.unsettledSells.delete(mint);
    if (meta.err) return undefined;
    log.warn('sell confirmed late', { mint, signature });
    return { solReceived: Math.max(0, this.solDelta(meta)), route: 'confirmed late', signature };
  }

  valueOf(mint: string, tokenAmountRaw: bigint): Promise<number> {
    return this.jup.solValueOf(mint, tokenAmountRaw, this.limits.slippageBps);
  }

  /** Brings the book in line with the chain: wallet SOL becomes cash, held amounts are capped at on-chain balances. */
  async reconcile(pf: Portfolio): Promise<void> {
    pf.setCash(await this.solBalance());
    for (const p of pf.positions) {
      const onChain = await this.tokenBalance(p.mint);
      if (onChain < BigInt(p.tokensHeld)) {
        log.warn(`reconcile: ${p.symbol} on-chain ${onChain} < book ${p.tokensHeld}`, { mint: p.mint });
        if (onChain === 0n) {
          // Gone because a timed-out sell landed after all: book what it brought in, not a total loss.
          let landed: SellFill | undefined;
          try { landed = await this.settleEarlierSell(p.mint); } catch { continue; /* still processing: next pass */ }
          if (landed) pf.close(p.mint, landed.solReceived, 'sold (confirmed late)', { route: landed.route, signature: landed.signature });
          else pf.close(p.mint, 0, 'reconcile: tokens no longer in wallet');
        } else pf.setTokensHeld(p.mint, onChain);
      }
    }
    await this.reclaimRent(pf);
  }

  /**
   * Sells leave empty token accounts, each locking ~0.002 SOL of rent (about 4% of a 0.05 SOL trade). Once a few have
   * piled up, close them (one transaction a pass at most); held tokens keep theirs. Never fails the reconcile.
   */
  private async reclaimRent(pf: Portfolio) {
    try {
      const keep = new Set(pf.positions.map((p) => p.mint));
      const found = (await findClosable(this.rpc, this.signer.address)).filter((a) => !keep.has(a.mint));
      if (found.length < AUTO_RECLAIM_MIN) return;
      const r = await reclaimRent(this.rpc, this.signer, { found, maxTx: 1 });
      if (r.closed) {
        pf.setCash(pf.cashSol + r.lamports / LAMPORTS_PER_SOL);
        log.info(`closed ${r.closed} empty token accounts: ${(r.lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL of rent back`, { sig: r.signatures[0] });
      } else if (r.error) log.warn('closing empty token accounts failed', { err: r.error, sig: r.signatures[0] });
    } catch (err) {
      log.debug('rent reclaim skipped', { err: String(err).slice(0, 160) });
    }
  }

  private async execute(q: JupQuote): Promise<{ meta: TxMeta; signature: string }> {
    const swap = await this.jup.swapTransaction(q, this.signer.address, this.limits.priorityFeeMaxLamports);
    const { signed, signature } = await signTransaction(swap.swapTransaction, this.signer);
    const wire = toBase64(signed);
    const send = () => this.sendRpc.call<string>('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);

    await send();
    log.info('tx sent', { signature, in: q.inputMint, out: q.outputMint, amount: q.inAmount });
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    let lastSend = Date.now();
    let polls = 0;
    while (Date.now() < deadline) {
      await sleep(1_000);
      const st = await this.rpc.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>(
        'getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
      const s = st.value[0];
      if (s?.err) throw new Error(`swap ${signature} failed on-chain: ${JSON.stringify(s.err)}`);
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
        const meta = await this.fetchMeta(signature);
        if (meta.err) throw new Error(`swap ${signature} failed on-chain: ${JSON.stringify(meta.err)}`);
        return { meta, signature };
      }
      // Expiry only needs checking now and then (a blockhash lives ~60-90 s): saves requests.
      if (++polls % 5 !== 0) { if (Date.now() - lastSend >= REBROADCAST_MS) { lastSend = Date.now(); await send().catch(() => undefined); } continue; }
      const height = await this.rpc.call<number>('getBlockHeight', [{ commitment: 'confirmed' }]);
      if (height > swap.lastValidBlockHeight) throw new Error(`swap ${signature} expired (blockhash too old) - not executed`);
      if (Date.now() - lastSend >= REBROADCAST_MS) { lastSend = Date.now(); await send().catch(() => undefined); }
    }
    // Unknown outcome: the caller must not assume either way. reconcile() fixes the book on the next pass.
    throw new OutcomeUnknown(signature, `swap ${signature} not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s - outcome unknown, will reconcile`);
  }

  private async fetchMeta(signature: string): Promise<TxMeta> {
    for (let i = 0; i < 10; i++) {
      const tx = await this.rpc.call<{ meta: TxMeta } | null>('getTransaction', [signature,
        { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
      if (tx?.meta) return tx.meta;
      await sleep(1_000);
    }
    throw new Error(`confirmed transaction ${signature} not retrievable`);
  }

  /** Our SOL change in lamports -> SOL (fee payer is account 0; includes fees, rent and WSOL unwrap). */
  private solDelta(meta: TxMeta): number {
    return ((meta.postBalances[0] ?? 0) - (meta.preBalances[0] ?? 0)) / LAMPORTS_PER_SOL;
  }

  private tokenDelta(meta: TxMeta, mint: string): bigint {
    const sum = (xs: TokenBalance[] | undefined) => (xs ?? [])
      .filter((b) => b.mint === mint && b.owner === this.signer.address)
      .reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
    return sum(meta.postTokenBalances) - sum(meta.preTokenBalances);
  }
}

const routeOf = (q: JupQuote) => q.routePlan.map((r) => r.swapInfo.label ?? '?').join(' > ');
