/**
 * A sighting of a token from any discovery source.
 *  - launch:     token was just created (e.g. pump.fun bonding curve)
 *  - graduation: bonding curve completed / migrated to an AMM pool (prime entry point)
 *  - listing:    seen on an aggregator (DexScreener) - no launch context
 */
export type LaunchKind = 'launch' | 'graduation' | 'listing';
export type SourceId = 'pumpportal' | 'chain' | 'dexscreener';

export interface LaunchEvent {
  mint: string;
  kind: LaunchKind;
  source: SourceId;
  platform: string;
  detectedAt: number;
  /** On-chain time of the event if the source provides it. */
  eventAt?: number;
  signature?: string;
  name?: string;
  symbol?: string;
  creator?: string;
  /** SOL the creator spent buying their own token at launch. */
  devBuySol?: number;
  marketCapSol?: number;
  tokenProgram?: string;
  pool?: string;
  /** Slot of the event (chain source only) - anchors early-trade/bundle analysis. */
  slot?: number;
  /** Wallets that count as "the dev" for this launch: tx signer + declared creator. */
  devWallets?: string[];
  /** Total supply in base units (pump.fun: 1e15). */
  supplyRaw?: string;
}

/** One buy/sell on a bonding curve, decoded from chain logs. */
export interface CurveTrade {
  mint: string;
  wallet: string;
  isBuy: boolean;
  solLamports: bigint;
  tokenAmountRaw: bigint;
  slot: number;
  signature: string;
}

export interface SourceStats {
  connected: boolean;
  events: number;
  reconnects: number;
  lastEventAt?: number;
  lastError?: string;
}

export interface DiscoverySource {
  readonly id: SourceId;
  start(emit: (e: LaunchEvent) => void): void;
  stop(): void;
  stats(): SourceStats;
}
