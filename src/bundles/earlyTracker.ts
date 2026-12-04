import type { TradeSink } from '../discovery/pumpfunChain.js';
import type { CurveTrade, LaunchEvent } from '../discovery/types.js';
import type { EarlyActivity, EarlyBuyer } from '../types.js';
import type { SniperRegistry } from './snipers.js';
import { type Timer, unref } from '../timers.js';

/** Extra slots to wait past the window before closing it (notifications can arrive slightly out of order). */
const CLOSE_MARGIN_SLOTS = 4;
/** Close windows by wall clock if slots stop advancing (e.g. stream gap). ~2.5 slots/s on mainnet. */
const CLOSE_AFTER_MS = 20_000;

interface Pending {
  mint: string;
  createSlot: number;
  devWallets: Set<string>;
  creator?: string;
  supply: bigint;
  trades: CurveTrade[];
  epoch: number;
  openedAt: number;
}

/**
 * Pure: summarise the trades seen in a launch's first blocks.
 * Wallet amounts are netted within the window; a wallet that sold everything it bought is still listed
 * (it was there), with netPct 0.
 */
export function summarizeEarly(
  createSlot: number, windowSlots: number, trades: CurveTrade[], devWallets: Set<string>, supply: bigint, complete: boolean,
): EarlyActivity {
  const byWallet = new Map<string, { first: number; net: bigint; shared: boolean }>();
  const buyersByTx = new Map<string, Set<string>>();
  for (const t of trades) {
    if (t.slot - createSlot > windowSlots || t.slot < createSlot) continue;
    if (t.isBuy) {
      let s = buyersByTx.get(t.signature);
      if (!s) { s = new Set(); buyersByTx.set(t.signature, s); }
      s.add(t.wallet);
    }
    const w = byWallet.get(t.wallet) ?? { first: Infinity, net: 0n, shared: false };
    if (t.isBuy) w.first = Math.min(w.first, t.slot - createSlot);
    w.net += t.isBuy ? t.tokenAmountRaw : -t.tokenAmountRaw;
    byWallet.set(t.wallet, w);
  }
  let multiWalletTxs = 0;
  for (const wallets of buyersByTx.values()) {
    if (wallets.size < 2) continue;
    multiWalletTxs++;
    for (const w of wallets) byWallet.get(w)!.shared = true;
  }
  const pct = (raw: bigint) => (supply > 0n ? Number((raw * 1_000_000n) / supply) / 10_000 : 0);
  const buyers: EarlyBuyer[] = [];
  for (const [wallet, w] of byWallet) {
    if (!Number.isFinite(w.first)) continue; // only sold in the window (pre-existing holder) - ignore
    buyers.push({ wallet, firstSlotOffset: w.first, netPct: Math.max(0, pct(w.net)), isDev: devWallets.has(wallet), sharedTx: w.shared });
  }
  buyers.sort((a, b) => a.firstSlotOffset - b.firstSlotOffset || b.netPct - a.netPct);
  return { createSlot, windowSlots, complete, buyers, multiWalletTxs };
}

/**
 * Watches the first few blocks of every pump.fun launch on the chain stream and records who bought.
 * Same-block buys are only possible for wallets in the creator's Jito bundle or very fast snipers;
 * the sniper registry separates the two later.
 */
export class EarlyTradeTracker implements TradeSink {
  private pending = new Map<string, Pending>();
  private timer: Timer;
  private listeners: ((mint: string, early: EarlyActivity, creator?: string) => void)[] = [];
  windowsClosed = 0;

  constructor(
    private o: {
      windowSlots: number;
      /** Connection epoch of the chain stream; a change during a window marks it incomplete. */
      epoch: () => number;
      snipers?: SniperRegistry;
      onClose: (mint: string, early: EarlyActivity) => void;
    },
  ) {
    this.timer = setInterval(() => this.closeStale(), 5_000);
    unref(this.timer);
  }

  stop() { clearInterval(this.timer); }

  /** Observe every closed window (e.g. for live display). */
  onWindow(fn: (mint: string, early: EarlyActivity, creator?: string) => void) { this.listeners.push(fn); }

  /** Start a window for a chain-sourced launch event that carries its slot. */
  onLaunch(e: LaunchEvent) {
    if (e.kind !== 'launch' || e.source !== 'chain' || !e.slot || this.pending.has(e.mint)) return;
    this.pending.set(e.mint, {
      mint: e.mint, createSlot: e.slot, devWallets: new Set(e.devWallets ?? (e.creator ? [e.creator] : [])),
      creator: e.creator, supply: BigInt(e.supplyRaw ?? '1000000000000000'), trades: [], epoch: this.o.epoch(), openedAt: Date.now(),
    });
  }

  // ---- TradeSink ----
  active() { return this.pending.size > 0; }
  wants(mint: string) { return this.pending.has(mint); }

  onTrades(trades: CurveTrade[]) {
    for (const t of trades) {
      const p = this.pending.get(t.mint);
      if (p && t.slot - p.createSlot <= this.o.windowSlots) p.trades.push(t);
    }
  }

  onSlot(slot: number) {
    for (const p of this.pending.values()) {
      if (slot > p.createSlot + this.o.windowSlots + CLOSE_MARGIN_SLOTS) this.close(p);
    }
  }

  private closeStale(now = Date.now()) {
    for (const p of this.pending.values()) if (now - p.openedAt > CLOSE_AFTER_MS) this.close(p);
  }

  private close(p: Pending) {
    this.pending.delete(p.mint);
    this.windowsClosed++;
    const early = summarizeEarly(p.createSlot, this.o.windowSlots, p.trades, p.devWallets, p.supply, this.o.epoch() === p.epoch);
    const now = Date.now();
    for (const b of early.buyers) if (!b.isDev) this.o.snipers?.record(b.wallet, p.mint, p.creator, now);
    this.o.onClose(p.mint, early);
    for (const fn of this.listeners) fn(p.mint, early, p.creator);
  }

  get pendingCount() { return this.pending.size; }
}
