/** Small fetch wrapper with timeout + retry and a per-host min-interval rate limiter. */
const lastCall = new Map<string, number>();

export interface FetchOpts {
  timeoutMs?: number;
  retries?: number;
  minIntervalMs?: number;
  headers?: Record<string, string>;
  /** JSON body: sends a POST. */
  body?: unknown;
}

export class HttpError extends Error {
  constructor(public status: number, public body: string, url: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
  }
}

export async function getJson<T>(url: string, opts: FetchOpts = {}): Promise<T> {
  const { timeoutMs = 10_000, retries = 2, minIntervalMs = 250 } = opts;
  const host = new URL(url).host;

  for (let attempt = 0; ; attempt++) {
    const wait = (lastCall.get(host) ?? 0) + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(host, Date.now());

    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        method: opts.body === undefined ? 'GET' : 'POST',
        headers: {
          accept: 'application/json', 'user-agent': 'trencher/0.1',
          ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...opts.headers,
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, text, url);
      return JSON.parse(text) as T;
    } catch (err) {
      // 4xx (other than 429) won't get better with retries.
      const retryable = !(err instanceof HttpError) || err.status === 429 || err.status >= 500;
      if (!retryable || attempt >= retries) throw err;
      await sleep(500 * 2 ** attempt);
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
