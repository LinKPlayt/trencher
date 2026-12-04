import { getJson, HttpError } from './http.js';
import { SOL_MINT, LAMPORTS_PER_SOL } from '../constants.js';
import type { TradabilityData } from '../types.js';

export interface JupQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps: number;
  routePlan: { swapInfo: { label?: string } }[];
}

export interface JupSwap {
  swapTransaction: string;
  lastValidBlockHeight: number;
  prioritizationFeeLamports?: number;
}

export class JupiterClient {
  constructor(private baseUrl: string, private apiKey?: string) {}

  private get headers(): Record<string, string> | undefined {
    return this.apiKey ? { 'x-api-key': this.apiKey } : undefined;
  }

  /** Builds an unsigned swap transaction for a quote (Jupiter sets `user` as fee payer). */
  async swapTransaction(quote: JupQuote, user: string, maxPriorityLamports: number): Promise<JupSwap> {
    return getJson<JupSwap>(`${this.baseUrl}/swap`, {
      minIntervalMs: 1_100,
      timeoutMs: 15_000,
      headers: this.headers,
      body: {
        quoteResponse: quote,
        userPublicKey: user,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        dynamicSlippage: false,
        prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: maxPriorityLamports, priorityLevel: 'veryHigh' } },
      },
    });
  }

  async quote(inputMint: string, outputMint: string, amount: bigint, slippageBps: number): Promise<JupQuote> {
    const u = new URL(`${this.baseUrl}/quote`);
    u.searchParams.set('inputMint', inputMint);
    u.searchParams.set('outputMint', outputMint);
    u.searchParams.set('amount', amount.toString());
    u.searchParams.set('slippageBps', String(slippageBps));
    u.searchParams.set('swapMode', 'ExactIn');
    return getJson<JupQuote>(u.toString(), { minIntervalMs: 1_100, headers: this.headers });
  }

  /** SOL value (in SOL) of selling `rawTokenAmount` of `mint` right now. */
  async solValueOf(mint: string, rawTokenAmount: bigint, slippageBps: number): Promise<number> {
    const q = await this.quote(mint, SOL_MINT, rawTokenAmount, slippageBps);
    return Number(q.outAmount) / LAMPORTS_PER_SOL;
  }

  /**
   * Honeypot / tax probe: quote SOL -> token, then quote the tokens back to SOL.
   * A token that can't be sold, or that loses far more than fees + impact, is a trap.
   * NOTE: quotes don't execute transfer hooks or freeze checks; RugCheck covers those.
   */
  async roundTrip(mint: string, sizeSol: number, slippageBps: number): Promise<TradabilityData> {
    const lamports = BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL));
    let buy: JupQuote;
    try {
      buy = await this.quote(SOL_MINT, mint, lamports, slippageBps);
    } catch (e) {
      return fail(false, false, e);
    }
    try {
      const sell = await this.quote(mint, SOL_MINT, BigInt(buy.outAmount), slippageBps);
      const back = Number(sell.outAmount);
      return {
        buyable: true,
        sellable: back > 0,
        buyPriceImpactPct: Math.abs(Number(buy.priceImpactPct)) * 100,
        sellPriceImpactPct: Math.abs(Number(sell.priceImpactPct)) * 100,
        roundTripLossPct: (1 - back / Number(lamports)) * 100,
      };
    } catch (e) {
      return fail(true, false, e);
    }
  }
}

function fail(buyable: boolean, sellable: boolean, e: unknown): TradabilityData {
  const error = e instanceof HttpError ? e.body.slice(0, 200) : String(e);
  return { buyable, sellable, buyPriceImpactPct: 100, sellPriceImpactPct: 100, roundTripLossPct: 100, error };
}
