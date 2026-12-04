import type { ScreenResult } from '../safety/screener.js';

export interface Decision {
  mint: string;
  symbol: string;
  action: 'buy' | 'skip';
  /** 0-1, how strongly the strategy wants this entry. Drives position size. */
  conviction: number;
  rationale: string;
  /** Strategy-specific detail, journaled with the decision. */
  data?: Record<string, unknown>;
}

export interface StrategyContext {
  /** Free position slots right now. */
  slots: number;
  now: number;
  /** Recent closed trades, newest first: lets a strategy adapt to how it has been doing. */
  recentTrades: { symbol: string; pnlPct: number; reason: string }[];
}

/**
 * A strategy only sees tokens that ALREADY passed every hard safety filter, and only proposes:
 * the risk manager sizes, caps and can veto every entry.
 */
export interface Strategy {
  readonly name: string;
  /** One decision per candidate (buy or skip, with conviction and rationale). */
  decide(candidates: ScreenResult[], ctx: StrategyContext): Promise<Decision[]>;
}
