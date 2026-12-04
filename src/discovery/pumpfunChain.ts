import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { LAMPORTS_PER_SOL } from '../constants.js';
import { ReconnectingWs } from './ws.js';
import type { DiscoverySource, LaunchEvent, SourceStats } from './types.js';

export const PUMP_FUN_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

const disc = (name: string) => createHash('sha256').update(`event:${name}`).digest().subarray(0, 8);
const D_CREATE = disc('CreateEvent');
const D_COMPLETE = disc('CompleteEvent');
const D_MIGRATED = disc('CompletePumpAmmMigrationEvent');
const D_TRADE = disc('TradeEvent');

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
export function decodePumpFunLogs(logs: string[], signature: string, now = Date.now()): LaunchEvent[] {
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
        r.u64(); r.u64(); r.u64(); r.u64(); // reserves + supply
        const tokenProgram = b.length >= r.o + 32 ? r.pk() : undefined;
        out.push({
          mint, kind: 'launch', source: 'chain', platform: 'pump.fun', detectedAt: now, eventAt: ts * 1000,
          signature, name, symbol, creator: creator || user, tokenProgram,
        });
      } else if (d.equals(D_MIGRATED)) {
        const r = new Reader(b);
        r.pk(); const mint = r.pk(); r.u64(); r.u64(); r.u64(); r.pk(); // user, mint, amounts, fee, curve
        const ts = r.i64(); const pool = r.pk();
        out.push({ mint, kind: 'graduation', source: 'chain', platform: 'pump.fun', detectedAt: now, eventAt: ts * 1000, signature, pool });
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

const INTERESTING = ['Instruction: Create', 'Instruction: Migrate'];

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

  constructor(private wsUrl: string) {}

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
        // Cheap substring pre-check: the vast majority of messages are trades.
        // (Matches Create/CreateV2 and Migrate/MigrateV2; the base64 event payload is decoded below.)
        if (!INTERESTING.some((s) => raw.includes(s))) return;
        const v = (JSON.parse(raw) as { params?: { result?: { value?: { signature: string; err: unknown; logs: string[] } } } })
          .params?.result?.value;
        if (!v || v.err) return;
        for (const e of decodePumpFunLogs(v.logs, v.signature)) {
          this.events++;
          this.lastEventAt = e.detectedAt;
          emit(e);
        }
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
