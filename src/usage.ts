/**
 * Counts what the bot spends against Cloudflare's limits, so it can run on the Workers Free plan:
 *   - outbound requests ("subrequests") per invocation: 50 on Free, 10,000 on Paid. Going over makes
 *     every further fetch in that run throw, so the engine checks `canSpend()` before optional work.
 *   - SQLite rows read / written per UTC day: 5M / 100k on Free.
 *   - Durable Object requests per day (alarms + API calls): 100k on Free.
 * Runtime-agnostic: on Node the counters simply run with a high budget.
 */
export interface UsageDay {
  day: string;
  /** When counting started for this day (process start, or midnight UTC at rollover). */
  since: number;
  subrequests: number;
  rowsRead: number;
  rowsWritten: number;
  alarms: number;
  apiRequests: number;
  /** Highest subrequest count seen in one run today. */
  maxPerRun: number;
  /** Runs where optional work (new screenings) was cut short to stay under the budget. */
  budgetStops: number;
}

export const FREE_LIMITS = { subrequestsPerRun: 50, rowsWrittenPerDay: 100_000, rowsReadPerDay: 5_000_000, requestsPerDay: 100_000 } as const;

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export class UsageMeter {
  private run = 0;
  private stoppedThisRun = false;
  private d: UsageDay;
  /** Yesterday's totals, for the app (today's are partial). */
  previous?: UsageDay;

  /** @param budget max subrequests one run may spend; leave headroom under the plan's hard limit. */
  constructor(public budget: number, private now: () => number = Date.now, restored?: { today?: UsageDay; previous?: UsageDay }) {
    this.d = this.fresh(utcDay(this.now()));
    if (restored?.today?.day === this.d.day) this.d = { ...this.d, ...restored.today };
    this.previous = restored?.previous ?? (restored?.today && restored.today.day !== this.d.day ? restored.today : undefined);
  }

  private fresh(day: string): UsageDay {
    return { day, since: this.now(), subrequests: 0, rowsRead: 0, rowsWritten: 0, alarms: 0, apiRequests: 0, maxPerRun: 0, budgetStops: 0 };
  }

  private today(): UsageDay {
    const day = utcDay(this.now());
    if (day !== this.d.day) { this.previous = this.d; this.d = this.fresh(day); }
    return this.d;
  }

  /** Start of an alarm run: the per-run subrequest count starts again. */
  beginRun() { this.run = 0; this.stoppedThisRun = false; this.today().alarms++; }
  apiRequest() { this.today().apiRequests++; }

  subrequest() {
    const d = this.today();
    d.subrequests++;
    this.run++;
    if (this.run > d.maxPerRun) d.maxPerRun = this.run;
  }

  rows(read: number, written: number) {
    const d = this.today();
    d.rowsRead += read;
    d.rowsWritten += written;
  }

  get usedThisRun() { return this.run; }
  get remaining() { return Math.max(0, this.budget - this.run); }

  /** True if `n` more subrequests fit this run. A refusal is counted once per run. */
  canSpend(n: number): boolean {
    if (this.run + n <= this.budget) return true;
    if (!this.stoppedThisRun) { this.stoppedThisRun = true; this.today().budgetStops++; }
    return false;
  }

  snapshot(): { today: UsageDay; previous?: UsageDay; budget: number } {
    return { today: { ...this.today() }, previous: this.previous, budget: this.budget };
  }

  /** Today's totals projected to a full day from the rate since counting started (null for the first 10 minutes). */
  projected(): { rowsWritten: number; rowsRead: number; requests: number; subrequests: number } | null {
    const d = this.today();
    const elapsed = this.now() - d.since;
    if (elapsed < 10 * 60_000) return null;
    const f = 86_400_000 / elapsed;
    return {
      rowsWritten: Math.round(d.rowsWritten * f), rowsRead: Math.round(d.rowsRead * f),
      requests: Math.round((d.alarms + d.apiRequests) * f), subrequests: Math.round(d.subrequests * f),
    };
  }
}

/** Wraps a fetch so every call is counted by the current meter. */
export function countingFetch(inner: typeof fetch, meter: () => UsageMeter): typeof fetch {
  return ((...args: Parameters<typeof fetch>) => { meter().subrequest(); return inner(...args); }) as typeof fetch;
}

const ORIGINAL_FETCH = Symbol.for('trencher.originalFetch');
/** Installs the counting fetch globally, once per isolate (re-installing never double-counts). */
export function installCountingFetch(meter: () => UsageMeter) {
  const g = globalThis as unknown as Record<symbol, typeof fetch>;
  g[ORIGINAL_FETCH] ??= globalThis.fetch.bind(globalThis);
  globalThis.fetch = countingFetch(g[ORIGINAL_FETCH], meter);
}
