import { sleep } from './http.js';

/** A JSON-RPC error response (carries the RPC error code, e.g. -32007 for a skipped slot). */
export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number, message: string) {
    super(`RPC ${method}: ${message}`);
  }
}

/**
 * Minimal Solana JSON-RPC client with a requests-per-second limiter and 429 backoff.
 * Used for wallet-history lookups (funding analysis); kept separate from web3.js so the
 * rate limit is explicit - public RPCs allow roughly 10 req/s.
 */
export class SolanaRpc {
  private nextSlotAt = 0;
  private id = 0;
  calls = 0;

  rateLimited = 0;

  constructor(readonly url: string, private maxRps = 4, private timeoutMs = 15_000) {}

  /** A 429 means the whole client is over budget: push every caller's next slot back, not just this one's. */
  private cooldown(ms: number) {
    this.rateLimited++;
    this.nextSlotAt = Math.max(this.nextSlotAt, Date.now() + ms);
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      // Reserve the next free slot in the rate-limit schedule.
      const now = Date.now();
      const at = Math.max(now, this.nextSlotAt);
      this.nextSlotAt = at + 1000 / this.maxRps;
      if (at > now) await sleep(at - now);

      this.calls++;
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 429 && attempt < 5) { this.cooldown(1000 * 2 ** attempt); continue; }
      if (res.status >= 500 && attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      if (body.error) {
        if (body.error.code === 429 && attempt < 5) { this.cooldown(1000 * 2 ** attempt); continue; }
        throw new RpcError(method, body.error.code, body.error.message);
      }
      return body.result as T;
    }
  }
}
