import { discoverNewSolanaTokens } from '../data/dexscreener.js';
import { log } from '../logger.js';
import type { DiscoverySource, LaunchEvent, SourceStats } from './types.js';
import { type Timer, unref } from '../timers.js';

/** Polls DexScreener's latest profiles/boosts. Slow and biased (paid listings) - a supplementary source. */
export class DexScreenerPollSource implements DiscoverySource {
  readonly id = 'dexscreener' as const;
  private timer: Timer | null = null;
  private seen = new Set<string>();
  private events = 0;
  private lastEventAt?: number;
  private lastError?: string;
  private ok = false;

  constructor(private intervalMs = 60_000) {}

  start(emit: (e: LaunchEvent) => void) {
    const poll = async () => {
      try {
        const mints = await discoverNewSolanaTokens();
        this.ok = true;
        for (const mint of mints) {
          if (this.seen.has(mint)) continue;
          this.seen.add(mint);
          this.events++;
          this.lastEventAt = Date.now();
          emit({ mint, kind: 'listing', source: 'dexscreener', platform: 'dexscreener', detectedAt: Date.now() });
        }
        if (this.seen.size > 5_000) this.seen = new Set([...this.seen].slice(-2_000));
      } catch (err) {
        this.ok = false;
        this.lastError = String(err);
        log.debug('dexscreener poll failed', { err: this.lastError });
      }
    };
    void poll();
    this.timer = setInterval(poll, this.intervalMs);
    unref(this.timer);
  }

  stop() { if (this.timer) clearInterval(this.timer); }

  stats(): SourceStats {
    return { connected: this.ok, events: this.events, reconnects: 0, lastEventAt: this.lastEventAt, lastError: this.lastError };
  }
}
