import type { ScreenResult } from '../safety/screener.js';

export interface EntryDecision {
  mint: string;
  symbol: string;
  /** 0-1, how strongly the strategy wants this entry. */
  conviction: number;
  rationale: string;
}

/**
 * A strategy only ranks tokens that ALREADY passed every hard safety filter.
 * The baseline is rule-based; Phase 4 adds an AI strategy behind this same interface.
 */
export interface Strategy {
  readonly name: string;
  pickEntries(candidates: ScreenResult[], slots: number): Promise<EntryDecision[]>;
}
