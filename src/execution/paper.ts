import { LAMPORTS_PER_SOL, SOL_MINT } from '../constants.js';
import type { JupiterClient } from '../data/jupiter.js';
import type { BuyFill, Executor, SellFill } from './executor.js';

/**
 * Simulated execution using REAL Jupiter quotes, so paper results include real
 * price impact and routing. Adds a flat fee estimate for priority fee + ATA rent.
 */
export class PaperExecutor implements Executor {
  readonly kind = 'paper' as const;
  constructor(private jup: JupiterClient, private slippageBps: number, private feeSolPerTx = 0.0005) {}

  async buy(mint: string, sizeSol: number): Promise<BuyFill> {
    const q = await this.jup.quote(SOL_MINT, mint, BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL)), this.slippageBps);
    return { tokenAmountRaw: BigInt(q.outAmount), solSpent: sizeSol + this.feeSolPerTx, route: routeOf(q) };
  }

  async sell(mint: string, tokenAmountRaw: bigint): Promise<SellFill> {
    const q = await this.jup.quote(mint, SOL_MINT, tokenAmountRaw, this.slippageBps);
    return { solReceived: Math.max(0, Number(q.outAmount) / LAMPORTS_PER_SOL - this.feeSolPerTx), route: routeOf(q) };
  }

  valueOf(mint: string, tokenAmountRaw: bigint): Promise<number> {
    return this.jup.solValueOf(mint, tokenAmountRaw, this.slippageBps);
  }
}

const routeOf = (q: { routePlan: { swapInfo: { label?: string } }[] }) =>
  q.routePlan.map((r) => r.swapInfo.label ?? '?').join(' > ');
