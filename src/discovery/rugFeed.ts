import { getJson, sleep } from '../data/http.js';
import { log } from '../logger.js';
import type { RugEvent } from './creators.js';
import { unref } from '../timers.js';

const BASE = 'https://api.rugcheck.xyz/v1/stats/rugs';

interface RawRug {
  mint?: string;
  creator?: string;
  platform?: string;
  ruggedAt?: number;
  timeToRugMinutes?: number;
  liquidityPulledUSD?: number;
  manyRugged?: boolean;
}

/** Pure: normalise one RugCheck rug event (ticker item or SSE payload). */
export function parseRug(raw: RawRug): RugEvent | null {
  if (!raw.mint || !raw.ruggedAt) return null;
  return {
    mint: raw.mint,
    creator: raw.creator || undefined,
    platform: raw.platform,
    // API returns unix seconds.
    ruggedAt: raw.ruggedAt < 1e12 ? raw.ruggedAt * 1000 : raw.ruggedAt,
    timeToRugMinutes: raw.timeToRugMinutes,
    liquidityPulledUsd: raw.liquidityPulledUSD,
    manyRugged: !!raw.manyRugged,
    source: 'rugcheck-feed',
  };
}

/** Pure: incremental Server-Sent Events parser. Feed chunks, get complete `data` payloads back. */
export class SseParser {
  private buf = '';
  push(chunk: string): string[] {
    this.buf += chunk.replace(/\r\n/g, '\n');
    const out: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
      if (data.length) out.push(data.join('\n'));
    }
    return out;
  }
}

/**
 * RugCheck live rug feed. Every rug it reports teaches us a bad creator and lets us exit a
 * position immediately. On each (re)connect, the recent-rugs ticker is fetched to backfill gaps.
 */
export class RugFeed {
  private stopped = false;
  private abort: AbortController | null = null;
  connected = false;
  events = 0;
  reconnects = 0;
  lastError?: string;

  constructor(private onRug: (r: RugEvent) => void) {}

  start() {
    this.stopped = false;
    void this.loop();
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
  }

  async backfill(limit = 50) {
    const res = await getJson<{ items?: RawRug[] }>(`${BASE}/ticker?limit=${limit}`, { timeoutMs: 15_000 });
    for (const raw of res.items ?? []) this.emit(raw);
  }

  private emit(raw: RawRug) {
    const r = parseRug(raw);
    if (!r) return;
    this.events++;
    this.onRug(r);
  }

  private async loop() {
    let attempt = 0;
    while (!this.stopped) {
      try {
        await this.backfill().catch((e) => log.debug('rug ticker backfill failed', { err: String(e) }));
        await this.stream();
        attempt = 0;
      } catch (err) {
        this.lastError = String(err);
      }
      this.connected = false;
      if (this.stopped) return;
      this.reconnects++;
      const delay = Math.min(60_000, 2_000 * 2 ** attempt++);
      log.warn(`rug feed disconnected, retry in ${delay / 1000}s`, { err: this.lastError });
      await sleep(delay);
    }
  }

  private async stream() {
    this.abort = new AbortController();
    const res = await fetch(`${BASE}/stream`, {
      headers: { accept: 'text/event-stream', 'user-agent': 'trencher/0.1' },
      signal: this.abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`rug stream HTTP ${res.status}`);
    this.connected = true;
    log.info('rug feed: connected');

    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    // Dead-stream watchdog: the server sends heartbeats, so silence means a stalled connection.
    let last = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - last > 120_000) this.abort?.abort(); }, 15_000);
    unref(watchdog);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        last = Date.now();
        for (const data of parser.push(decoder.decode(value, { stream: true }))) {
          try { this.emit(JSON.parse(data) as RawRug); } catch { /* malformed event */ }
        }
      }
    } finally {
      clearInterval(watchdog);
    }
  }
}
