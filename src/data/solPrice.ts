import { SOL_MINT } from '../constants.js';
import { getJson } from './http.js';

const PRICE_URL = 'https://lite-api.jup.ag/price/v3';
const REFRESH_MS = 60_000;
const KEEP_MS = 3 * 3_600_000;

/**
 * SOL/USD from Jupiter's free price API, sampled once a minute. Used to show USD values in the app and
 * by the market-regime gate (a sharp SOL drop drags the whole meme market down with it).
 */
export class SolPrice {
  private samples: { at: number; usd: number }[] = [];
  private inflight?: Promise<void>;

  constructor(private fetchUsd: () => Promise<number> = fetchSolUsd) {}

  get usd(): number | null { return this.samples.at(-1)?.usd ?? null; }

  /** Refreshes if the last sample is older than a minute. Never throws. */
  async refresh(now = Date.now()) {
    if (now - (this.samples.at(-1)?.at ?? 0) < REFRESH_MS) return;
    this.inflight ??= this.fetchUsd()
      .then((usd) => { if (usd > 0) this.add(usd, now); })
      .catch(() => { /* keep the last known price */ })
      .finally(() => { this.inflight = undefined; });
    await this.inflight;
  }

  add(usd: number, at = Date.now()) {
    this.samples.push({ at, usd });
    while (this.samples.length && this.samples[0]!.at < at - KEEP_MS) this.samples.shift();
  }

  /** % change over the last `minutes`, or null without enough history. */
  changePct(minutes: number, now = Date.now()): number | null {
    const last = this.samples.at(-1);
    if (!last) return null;
    const target = now - minutes * 60_000;
    const base = this.samples.find((s) => s.at >= target - 5 * 60_000);
    if (!base || last.at - base.at < minutes * 60_000 * 0.6) return null;
    return ((last.usd - base.usd) / base.usd) * 100;
  }
}

export async function fetchSolUsd(): Promise<number> {
  const r = await getJson<Record<string, { usdPrice?: number }>>(`${PRICE_URL}?ids=${SOL_MINT}`);
  return Number(r?.[SOL_MINT]?.usdPrice ?? 0);
}
