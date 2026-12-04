import bs58 from 'bs58';
import { LAMPORTS_PER_SOL } from '../constants.js';
import { ReconnectingWs } from './ws.js';
import type { CurveTrade, DiscoverySource, LaunchEvent, SourceStats } from './types.js';

export const PUMP_FUN_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

/** Anchor event discriminators: sha256("event:<Name>")[0..8] (precomputed; verified in tests). */
export const DISCRIMINATORS = {
  CreateEvent: [27, 114, 169, 77, 222, 235, 99, 118],
  CompleteEvent: [95, 114, 97, 156, 212, 46, 152, 8],
  CompletePumpAmmMigrationEvent: [189, 233, 93, 185, 92, 148, 234, 148],
  TradeEvent: [189, 219, 127, 211, 78, 230, 97, 238],
} as const;
const D_CREATE = Buffer.from(DISCRIMINATORS.CreateEvent);
const D_COMPLETE = Buffer.from(DISCRIMINATORS.CompleteEvent);
const D_MIGRATED = Buffer.from(DISCRIMINATORS.CompletePumpAmmMigrationEvent);
const D_TRADE = Buffer.from(DISCRIMINATORS.TradeEvent);

class Reader {
  o = 8; // skip discriminator
  constructor(private b: Buffer) {}
  str() { const n = this.b.readUInt32LE(this.o); this.o += 4; const s = this.b.subarray(this.o, this.o + n).toString('utf8'); this.o += n; return s; }
  pk() { const s = bs58.encode(this.b.subarray(this.o, this.o + 32)); this.o += 32; return s; }
  u64() { const v = this.b.readBigUInt64LE(this.o); this.o += 8; return v; }
  i64() { const v = this.b.readBigInt64LE(this.o); this.o += 8; return Number(v); }
}

/**
 * Decodes pump.fun Anchor events from a transaction's log lines ("Program data: <base64>").
 * Only the leading, stable fields of each event are read; trailing fields pump.fun adds later are ignored.
 * Pure, for testing.
 */
export function decodePumpFunLogs(logs: string[], signature: string, now = Date.now(), slot?: number): LaunchEvent[] {
  const out: LaunchEvent[] = [];
  let devBuyLamports: bigint | undefined;

  for (const line of logs) {
    if (!line.startsWith('Program data: ')) continue;
    const b = Buffer.from(line.slice(14), 'base64');
    if (b.length < 8) continue;
    const d = b.subarray(0, 8);
    try {
      if (d.equals(D_CREATE)) {
        const r = new Reader(b);
        const name = r.str(), symbol = r.str(); r.str(); // uri
        const mint = r.pk(); r.pk(); // bonding curve
        const user = r.pk(), creator = r.pk();
        const ts = r.i64();
        r.u64(); r.u64(); r.u64(); // virtual + real reserves
        const supply = r.u64();
        const tokenProgram = b.length >= r.o + 32 ? r.pk() : undefined;
        out.push({
          mint, kind: 'launch', source: 'chain', platform: 'pump.fun', detectedAt: now, eventAt: ts * 1000,
          signature, name, symbol, creator: creator || user, tokenProgram, slot,
          devWallets: [...new Set([user, creator].filter(Boolean))], supplyRaw: supply.toString(),
        });
      } else if (d.equals(D_MIGRATED)) {
        const r = new Reader(b);
        r.pk(); const mint = r.pk(); r.u64(); r.u64(); r.u64(); r.pk(); // user, mint, amounts, fee, curve
        const ts = r.i64(); const pool = r.pk();
        out.push({ mint, kind: 'graduation', source: 'chain', platform: 'pump.fun', detectedAt: now, eventAt: ts * 1000, signature, pool, slot });
      } else if (d.equals(D_COMPLETE)) {
        const r = new Reader(b);
        r.pk(); const mint = r.pk(); r.pk(); const ts = r.i64();
        out.push({ mint, kind: 'graduation', source: 'chain', platform: 'pump.fun', detectedAt: now, eventAt: ts * 1000, signature });
      } else if (d.equals(D_TRADE) && devBuyLamports === undefined && b.length >= 57) {
        // TradeEvent right after a CreateEvent in the same tx = the creator's initial buy.
        // Layout: mint(32) sol_amount(u64) token_amount(u64) is_buy(bool) user(32) ...
        const mint = bs58.encode(b.subarray(8, 40));
        const launch = out.find((e) => e.kind === 'launch' && e.mint === mint);
        if (launch && b[56] === 1) {
          devBuyLamports = b.readBigUInt64LE(40);
          launch.devBuySol = Number(devBuyLamports) / LAMPORTS_PER_SOL;
        }
      }
    } catch {
      // Truncated or unexpected layout - skip rather than emit garbage.
    }
  }
  // Both CompleteEvent and the migration event can appear; keep one graduation per mint (prefer the one with a pool).
  const grads = new Map<string, LaunchEvent>();
  return out.filter((e) => {
    if (e.kind !== 'graduation') return true;
    const prev = grads.get(e.mint);
    if (prev) { if (!prev.pool && e.pool) prev.pool = e.pool; return false; }
    grads.set(e.mint, e);
    return true;
  });
}

/** First 10 base64 chars of the TradeEvent discriminator: lets us skip non-trade messages without decoding. */
export const TRADE_EVENT_B64 = D_TRADE.toString('base64').slice(0, 10);

/**
 * Decodes every TradeEvent in a transaction's logs.
 * Layout (stable prefix): mint(32) sol_amount(u64) token_amount(u64) is_buy(bool) user(32) ...
 * Pure, for testing.
 */
export function decodePumpFunTrades(logs: string[], signature: string, slot: number, wants?: (mint: string) => boolean): CurveTrade[] {
  const out: CurveTrade[] = [];
  for (const line of logs) {
    if (!line.startsWith('Program data: ') || !line.startsWith(TRADE_EVENT_B64, 14)) continue;
    const b = Buffer.from(line.slice(14), 'base64');
    if (b.length < 89 || !b.subarray(0, 8).equals(D_TRADE)) continue;
    const mint = bs58.encode(b.subarray(8, 40));
    if (wants && !wants(mint)) continue;
    out.push({
      mint,
      solLamports: b.readBigUInt64LE(40),
      tokenAmountRaw: b.readBigUInt64LE(48),
      isBuy: b[56] === 1,
      wallet: bs58.encode(b.subarray(57, 89)),
      slot,
      signature,
    });
  }
  return out;
}

const INTERESTING = ['Instruction: Create', 'Instruction: Migrate'];

export interface TradeSink {
  /** Only trades for mints this returns true for are decoded (keeps CPU low: ~40 trades/s on pump.fun). */
  wants(mint: string): boolean;
  /** Any mint currently wanted? If false, trade messages are skipped without parsing. */
  active(): boolean;
  onTrades(trades: CurveTrade[]): void;
  /** Every notification's slot - lets the sink close early-trade windows. */
  onSlot(slot: number): void;
}

/**
 * Trustless source: subscribes to pump.fun program logs over Solana RPC WebSocket and decodes
 * launch / graduation events directly from chain data. Slightly higher latency than PumpPortal,
 * but independent of any third party. A private RPC (Helius/Triton/QuickNode) is strongly recommended:
 * pump.fun emits many logs per second.
 */
export class PumpFunChainSource implements DiscoverySource {
  readonly id = 'chain' as const;
  private ws: ReconnectingWs | null = null;
  private events = 0;
  private lastEventAt?: number;
  private tradeSink?: TradeSink;

  constructor(private wsUrl: string) {}

  /** Receive decoded bonding-curve trades (used by early-trade / bundle tracking). */
  setTradeSink(sink: TradeSink) { this.tradeSink = sink; }

  /** Increments on every reconnect: lets consumers tell whether a time window may have gaps. */
  get connectionEpoch() { return this.ws?.reconnects ?? 0; }

  start(emit: (e: LaunchEvent) => void) {
    this.ws = new ReconnectingWs({
      url: this.wsUrl,
      name: 'chain(pump.fun)',
      staleAfterMs: 60_000,
      onOpen: (send) => send({
        jsonrpc: '2.0', id: 1, method: 'logsSubscribe',
        params: [{ mentions: [PUMP_FUN_PROGRAM] }, { commitment: 'confirmed' }],
      }),
      onMessage: (raw) => {
        // Cheap substring pre-checks before JSON parsing (~700 messages/s on public RPC).
        // Create/CreateV2 and Migrate/MigrateV2 are matched by instruction name; trades by the
        // base64 prefix of the TradeEvent payload, only while some young mint is being tracked.
        const lifecycle = INTERESTING.some((s) => raw.includes(s));
        const sink = this.tradeSink;
        const trade = !!sink?.active() && raw.includes(TRADE_EVENT_B64);
        if (!lifecycle && !trade) return;
        const r = (JSON.parse(raw) as { params?: { result?: { context?: { slot: number }; value?: { signature: string; err: unknown; logs: string[] } } } })
          .params?.result;
        const v = r?.value;
        if (!v || v.err) return;
        const slot = r?.context?.slot ?? 0;
        if (lifecycle) {
          for (const e of decodePumpFunLogs(v.logs, v.signature, Date.now(), slot)) {
            this.events++;
            this.lastEventAt = e.detectedAt;
            emit(e);
          }
        }
        // Re-check after emitting: a launch in this message makes its own dev buy wanted.
        if (sink && sink.active() && raw.includes(TRADE_EVENT_B64)) {
          const trades = decodePumpFunTrades(v.logs, v.signature, slot, (m) => sink.wants(m));
          if (trades.length) sink.onTrades(trades);
        }
        if (sink && slot) sink.onSlot(slot);
      },
    });
    this.ws.start();
  }

  stop() { this.ws?.stop(); }

  stats(): SourceStats {
    return { connected: !!this.ws?.connected, events: this.events, reconnects: this.ws?.reconnects ?? 0, lastEventAt: this.lastEventAt, lastError: this.ws?.lastError };
  }
}

/** https://host -> wss://host (Solana RPC convention). */
export function wsUrlFor(rpcUrl: string): string {
  return rpcUrl.replace(/^http/, 'ws');
}
