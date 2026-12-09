import { LAMPORTS_PER_SOL, SOL_MINT } from '../constants.js';
import type { JupiterClient } from '../data/jupiter.js';
import type { BuyFill, Executor, SellFill } from './executor.js';

/**
 * Simulated execution using REAL Jupiter quotes, so paper results include real
 * price impact and routing. Adds a flat fee estimate for priority fee + ATA rent, and an extra slippage
 * haircut on every fill: real swaps land after the quote, often behind other bots, so paper results
 * without it flatter the strategy.
 */
export class PaperExecutor implements Executor {
  readonly kind = 'paper' as const;
  private keep: number;
  constructor(private jup: JupiterClient, private slippageBps: number, extraSlippagePct = 1.5, private feeSolPerTx = 0.0005) {
    this.keep = Math.max(0, Math.min(1, 1 - extraSlippagePct / 100));
  }

  async buy(mint: string, sizeSol: number): Promise<BuyFill> {
    const q = await this.jup.quote(SOL_MINT, mint, BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL)), this.slippageBps);
    const tokens = (BigInt(q.outAmount) * BigInt(Math.round(this.keep * 1e6))) / 1_000_000n;
    return { tokenAmountRaw: tokens, solSpent: sizeSol + this.feeSolPerTx, route: routeOf(q) };
  }

  async sell(mint: string, tokenAmountRaw: bigint): Promise<SellFill> {
    const q = await this.jup.quote(mint, SOL_MINT, tokenAmountRaw, this.slippageBps);
    return { solReceived: Math.max(0, (Number(q.outAmount) / LAMPORTS_PER_SOL) * this.keep - this.feeSolPerTx), route: routeOf(q) };
  }

  /** What selling now would return, with the same haircut and fee as sell(): stops and take-profits judge real exits. */
  async valueOf(mint: string, tokenAmountRaw: bigint): Promise<number> {
    const quoted = await this.jup.solValueOf(mint, tokenAmountRaw, this.slippageBps);
    return Math.max(0, quoted * this.keep - this.feeSolPerTx);
  }
}

const routeOf = (q: { routePlan: { swapInfo: { label?: string } }[] }) =>
  q.routePlan.map((r) => r.swapInfo.label ?? '?').join(' > ');
