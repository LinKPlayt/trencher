import { sleep } from './http.js';

/** A JSON-RPC error response (carries the RPC error code, e.g. -32007 for a skipped slot). */
export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number, message: string) {
    super(`RPC ${method}: ${message}`);
  }
}

/** The endpoint itself refuses us (blocked provider, bad key, rate limit that won't clear): try another endpoint. */
class EndpointError extends Error {}

/**
 * The endpoint works but refuses this kind of request without an API key (PublicNode: "Indexed requests require a
 * personal token" for getTokenAccountsByOwner). Only this call moves elsewhere: benching the endpoint would push
 * every other request off a working endpoint for half an hour.
 */
class MethodRefused extends Error {}
const METHOD_REFUSED = /indexed requests|personal token|method (is )?not (allowed|supported|available)/i;
/** JSON-RPC "method not found" / "invalid params": about this request, not about us (PublicNode answers heavy
 *  token-account queries with HTTP 403, code -32602, "Request blocked"). */
const REQUEST_LEVEL_CODES = new Set([-32601, -32602]);
const refusedRequest = (text: string) => {
  if (METHOD_REFUSED.test(text)) return true;
  try { return REQUEST_LEVEL_CODES.has((JSON.parse(text) as { error?: { code?: number } }).error?.code ?? 0); } catch { return false; }
};

/** Free, keyless endpoints tried after the configured RPC_URL. PublicNode accepts traffic from Cloudflare Workers;
 *  Solana's own public endpoint blocks Workers ("Your IP or provider is blocked") but works from most servers. */
export const DEFAULT_RPC_FALLBACKS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];

/** Host only: never show the path or query, which usually carry the API key. */
export const rpcHost = (url: string) => { try { return new URL(url).host; } catch { return 'invalid'; } };

/**
 * Minimal Solana JSON-RPC client with a requests-per-second limiter, 429 backoff, and failover across
 * endpoints. An endpoint that blocks us (401/403), keeps rate-limiting, or can't be reached is skipped
 * for a while and the call moves to the next one, so one bad endpoint can't silently disable the
 * rug checks that depend on RPC.
 */
export class SolanaRpc {
  private nextSlotAt = 0;
  private id = 0;
  private urls: string[];
  private active = 0;
  /** Endpoint index -> time until which it is skipped. */
  private benchedUntil = new Map<number, number>();
  calls = 0;
  rateLimited = 0;
  /** Requests that failed at the endpoint level (blocked, unreachable, server errors). */
  errors = 0;
  failovers = 0;
  /** Calls an endpoint refused by method (sent to another endpoint instead). */
  refused = 0;
  lastError?: string;
  /** Endpoint index -> methods it refuses without an API key (skipped straight to another endpoint). */
  private refusesMethod = new Map<number, Set<string>>();

  constructor(urls: string | string[], private maxRps = 4, private timeoutMs = 15_000, private fetchFn: typeof fetch = (...a) => fetch(...a)) {
    this.urls = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))];
    if (this.urls.length === 0) throw new Error('no RPC endpoint configured');
  }

  /** The endpoint currently in use. */
  get url(): string { return this.urls[this.active]!; }
  get host(): string { return rpcHost(this.url); }
  get endpoints(): number { return this.urls.length; }

  /** A 429 means the whole client is over budget: push every caller's next slot back, not just this one's. */
  private cooldown(ms: number) {
    this.rateLimited++;
    this.nextSlotAt = Math.max(this.nextSlotAt, Date.now() + ms);
  }

  /** Bench the current endpoint and move to the next usable one. Returns false if there is nowhere to go. */
  private failover(reason: string): boolean {
    this.lastError = `${this.host}: ${reason}`;
    if (this.urls.length < 2) return false;
    const now = Date.now();
    this.benchedUntil.set(this.active, now + (/40[13]|blocked/i.test(reason) ? 30 * 60_000 : 2 * 60_000));
    for (let i = 1; i <= this.urls.length; i++) {
      const next = (this.active + i) % this.urls.length;
      if ((this.benchedUntil.get(next) ?? 0) <= now) { this.active = next; this.failovers++; return true; }
    }
    // Everything is benched: try the least recently benched endpoint anyway.
    const [soonest] = [...this.benchedUntil.entries()].filter(([i]) => i !== this.active).sort((a, b) => a[1] - b[1]);
    if (!soonest) return false;
    this.active = soonest[0];
    this.failovers++;
    return true;
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    if (this.refusesMethod.get(this.active)?.has(method)) return this.callElsewhere<T>(method, params);
    let switches = 0;
    for (;;) {
      try {
        return await this.callOne<T>(method, params);
      } catch (err) {
        if (err instanceof MethodRefused) {
          (this.refusesMethod.get(this.active) ?? this.refusesMethod.set(this.active, new Set()).get(this.active)!).add(method);
          this.lastError = `${this.host}: ${err.message}`;
          return this.callElsewhere<T>(method, params, err);
        }
        if (!(err instanceof EndpointError)) throw err;
        this.errors++;
        if (switches++ >= this.urls.length - 1 || !this.failover(err.message)) throw new Error(`RPC ${method}: ${err.message}`);
      }
    }
  }

  /** One call on the other endpoints, without changing the active one (it refuses only this method). */
  private async callElsewhere<T>(method: string, params: unknown[], first?: Error): Promise<T> {
    this.refused++;
    let last: Error | undefined = first;
    for (let i = 1; i < this.urls.length; i++) {
      const idx = (this.active + i) % this.urls.length;
      if ((this.benchedUntil.get(idx) ?? 0) > Date.now() || this.refusesMethod.get(idx)?.has(method)) continue;
      try { return await this.callOne<T>(method, params, this.urls[idx]); }
      catch (err) {
        if (err instanceof MethodRefused) (this.refusesMethod.get(idx) ?? this.refusesMethod.set(idx, new Set()).get(idx)!).add(method);
        else if (!(err instanceof EndpointError)) throw err;
        last = err as Error;
      }
    }
    throw new Error(`RPC ${method}: ${last?.message ?? 'refused'}${this.urls.length > 1 ? ' (every endpoint)' : ''}. A private RPC_URL with an API key allows it`);
  }

  private async callOne<T>(method: string, params: unknown[], url = this.url): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      // Reserve the next free slot in the rate-limit schedule.
      const now = Date.now();
      const at = Math.max(now, this.nextSlotAt);
      this.nextSlotAt = at + 1000 / this.maxRps;
      if (at > now) await sleep(at - now);

      this.calls++;
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        throw new EndpointError(`unreachable (${String(err).slice(0, 80)})`);
      }
      // With a fallback available, don't sit out long 429 backoffs on one endpoint.
      const maxRetries429 = this.urls.length > 1 ? 2 : 5;
      if (res.status === 429) {
        if (attempt < maxRetries429) { this.cooldown(1000 * 2 ** attempt); continue; }
        throw new EndpointError('HTTP 429 (rate limited)');
      }
      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => '');
        if (refusedRequest(text)) throw new MethodRefused(`refuses ${method} without an API key`);
        throw new EndpointError(`HTTP ${res.status}${/blocked/i.test(text) ? ' (provider blocked)' : ''}`);
      }
      if (res.status >= 500) {
        if (attempt < 2) { await sleep(1000 * 2 ** attempt); continue; }
        throw new EndpointError(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      if (body.error) {
        if (body.error.code === 429) {
          if (attempt < maxRetries429) { this.cooldown(1000 * 2 ** attempt); continue; }
          throw new EndpointError('rate limited');
        }
        if (METHOD_REFUSED.test(body.error.message)) throw new MethodRefused(`refuses ${method} without an API key`);
        if (body.error.code === 403 || body.error.code === 401) throw new EndpointError(`${body.error.code} ${body.error.message.slice(0, 80)}`);
        throw new RpcError(method, body.error.code, body.error.message);
      }
      return body.result as T;
    }
  }

  /** Safe to show in the app: hosts only. */
  health() {
    return {
      host: this.host, endpoints: this.urls.length, calls: this.calls, rateLimited: this.rateLimited,
      errors: this.errors, failovers: this.failovers, refused: this.refused, lastError: this.lastError,
    };
  }
}
