import type { Executor } from './executor.js';

/**
 * Phase 3. Will build Jupiter swap transactions, sign with the bot wallet,
 * send via a private RPC / Jito bundle, and confirm.
 * Deliberately unimplemented in the baseline so real funds can't move by accident.
 */
export function createLiveExecutor(): Executor {
  throw new Error('Live trading is not implemented yet (Phase 3). Set TRADING_MODE=paper.');
}
