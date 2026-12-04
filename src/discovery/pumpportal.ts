import { ReconnectingWs } from './ws.js';
import type { DiscoverySource, LaunchEvent, SourceStats } from './types.js';

interface PpMessage {
  txType?: string;
  mint?: string;
  signature?: string;
  traderPublicKey?: string;
  solAmount?: number;
  marketCapSol?: number;
  name?: string;
  symbol?: string;
  pool?: string;
  message?: string;
}

/** Parses a PumpPortal data-stream message. Returns null for acks / unknown types. Pure, for testing. */
export function parsePumpPortal(raw: string, now = Date.now()): LaunchEvent | null {
  const m = JSON.parse(raw) as PpMessage;
  if (!m.mint || !m.txType) return null;
  const base = { mint: m.mint, source: 'pumpportal' as const, detectedAt: now, signature: m.signature, pool: m.pool };
  if (m.txType === 'create') {
    return {
      ...base, kind: 'launch', platform: m.pool === 'bonk' ? 'letsbonk' : 'pump.fun',
      name: m.name, symbol: m.symbol, creator: m.traderPublicKey, devBuySol: m.solAmount, marketCapSol: m.marketCapSol,
    };
  }
  if (m.txType === 'migrate' || m.txType === 'migration') {
    return { ...base, kind: 'graduation', platform: 'pump.fun' };
  }
  return null;
}

/**
 * PumpPortal free data stream: new pump.fun/letsbonk tokens + graduations.
 * Third-party relay - convenient and enriched, but not verified on-chain (see ChainLogSource).
 * Only ONE connection per client is allowed by PumpPortal; keep a single instance.
 */
export class PumpPortalSource implements DiscoverySource {
  readonly id = 'pumpportal' as const;
  private ws: ReconnectingWs | null = null;
  private events = 0;
  private lastEventAt?: number;

  constructor(private url = 'wss://pumpportal.fun/api/data') {}

  start(emit: (e: LaunchEvent) => void) {
    this.ws = new ReconnectingWs({
      url: this.url,
      name: 'pumpportal',
      staleAfterMs: 120_000,
      onOpen: (send) => {
        send({ method: 'subscribeNewToken' });
        send({ method: 'subscribeMigration' });
      },
      onMessage: (raw) => {
        const e = parsePumpPortal(raw);
        if (!e) return;
        this.events++;
        this.lastEventAt = e.detectedAt;
        emit(e);
      },
    });
    this.ws.start();
  }

  stop() { this.ws?.stop(); }

  stats(): SourceStats {
    return { connected: !!this.ws?.connected, events: this.events, reconnects: this.ws?.reconnects ?? 0, lastEventAt: this.lastEventAt, lastError: this.ws?.lastError };
  }
}
