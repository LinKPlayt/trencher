export interface BuyFill { tokenAmountRaw: bigint; solSpent: number; route: string; signature?: string }
export interface SellFill { solReceived: number; route: string; signature?: string }

export interface Executor {
  readonly kind: 'paper' | 'live';
  buy(mint: string, sizeSol: number): Promise<BuyFill>;
  sell(mint: string, tokenAmountRaw: bigint): Promise<SellFill>;
  /** Current SOL liquidation value of a position. */
  valueOf(mint: string, tokenAmountRaw: bigint): Promise<number>;
}
