import type { CurveStatus, CurveToken } from '../data/jupGems.js';

/**
 * The graduation play: buy a pump.fun token near the end of its bonding curve, sell soon after it graduates.
 *
 * Why it can work (docs/RESEARCH.md, round 2): the curve's price rises steeply at the end - a token bought at 90%
 * is worth about 1.65x when the curve completes - and about half of the tokens that really close a minute at 90% go on to
 * graduate. Tokens that stall fall back fast, so a stop and a time limit cap the losses.
 * Not proven: it passed one holdout, then failed the next once stopped trades were priced the way curves really fall
 * through a stop (cohort E, research/curve/PREREGISTERED_E.md). Off by default; live mode waits for its paper record.
 *
 * Entry (the tested rule): the curve has just crossed ENTRY_PCT - it was seen below that level earlier, or it launched
 * only minutes ago, or the scanner has been watching without a gap so anything new above the level crossed since the
 * last poll - and the curve is not yet complete. A token is played at most once.
 * Exits: sell EXIT_DELAY after graduation; stop STOP_PCT below the entry price; sell after MAX_MINUTES without graduating.
 */
export interface GraduationConfig {
  enabled: boolean;
  entryPct: number;
  stopPct: number;
  maxMinutes: number;
  exitDelaySeconds: number;
  positionSol: number;
  maxOpen: number;
  maxEntriesPerDay: number;
  /** Share of the position lost to fees and slippage on a round trip (the value of a fresh position is this far below cost). */
  feeAllowance?: number;
}

export interface GraduationDeps {
  near(minPct: number, maxPct: number): Promise<CurveToken[]>;
  status(mints: string[]): Promise<Map<string, CurveStatus>>;
}

export const GRADUATION_STRATEGY = 'graduation-play';
/** Above this the curve is done: nothing left to buy, and the price is already the final one. */
export const COMPLETE_PCT = 99.5;
/** A token first seen above the entry level counts as "just crossed" if it launched this recently... */
const YOUNG_MS = 10 * 60_000;
/** ...or was seen below the level this recently... */
const BELOW_MS = 30 * 60_000;
/** ...or the scanner has been polling for this long with no gap longer than GAP_MS. */
const WARMUP_MS = 5 * 60_000;
const GAP_MS = 3 * 60_000;
/** How far below the entry level to watch, so a crossing can be seen. */
const WATCH_BELOW_PCT = 12;
const FORGET_MS = 3 * 60 * 60_000;
/**
 * Quoted value already includes the round trip's fees (pump.fun takes ~1.25% a side), so a STOP_PCT drop in price
 * shows up as a slightly bigger drop in value: the stop allows for it.
 */
const ROUND_TRIP_FEES = 0.03;
/** Jupiter returns at most 30 tokens per list: a full list may hide some. */
const LIST_CAP = 30;

// The standard pump.fun curve (SOL-quoted, 1 billion tokens): price in SOL per whole token for a share sold, and back.
const K = 30 * 1.073e9, V0 = 1.073e9, SALE = 793.1e6, SUPPLY = 1e9;
/** Share of the standard curve sold (0-100) at a price in SOL per whole token. */
export function curvePctAtPrice(priceSol: number): number {
  return priceSol > 0 ? ((V0 - Math.sqrt(K / priceSol)) / SALE) * 100 : -Infinity;
}
/** Allowed gap between Jupiter's progress and the progress its market cap implies on the standard curve. */
const CURVE_MISMATCH_PCT = 5;

/**
 * Why a token is not on the standard curve the play was tested on, or undefined. Another design (more supply, other
 * reserves) prices differently: a "90%" there is not worth 1.65x at completion, and Jupiter often has no route for it.
 */
export function nonStandardCurve(t: CurveToken, solUsd?: number): string | undefined {
  if (t.totalSupply !== undefined && t.totalSupply > SUPPLY * 1.001) return `supply ${(t.totalSupply / 1e9).toFixed(2)}B, not a standard 1B curve`;
  if (solUsd && t.mcapUsd && t.mcapUsd > 0) {
    const implied = curvePctAtPrice(t.mcapUsd / solUsd / (t.circSupply || t.totalSupply || SUPPLY));
    if (!(Math.abs(implied - t.progressPct) <= CURVE_MISMATCH_PCT)) {
      return `market cap implies ${Number.isFinite(implied) ? implied.toFixed(0) : '?'}% of a standard curve, not ${t.progressPct.toFixed(0)}%`;
    }
  }
  return undefined;
}

interface Seen { below?: number; above?: number; lastAt: number; acted?: boolean }

export interface GraduationPick { token: CurveToken; rationale: string }

export class GraduationPlay {
  private seen = new Map<string, Seen>();
  private firstPollAt = 0;
  lastPollAt = 0;
  lastError?: string;
  polls = 0;
  /** Crossings seen (bought or not) since start. */
  signals = 0;
  /** Crossings ignored because the token is not on the standard curve. */
  nonStandard = 0;
  saturated = false;

  constructor(public readonly cfg: GraduationConfig, private deps: GraduationDeps) {}

  /**
   * Polls Jupiter (2 requests) and returns tokens that just crossed the entry level, furthest along first.
   * `solUsd` lets it check a token's market cap against the standard curve. `known` marks tokens already held or
   * traded: after a restart this scanner has forgotten them, and seeing one again is not a new signal.
   */
  async scan(now = Date.now(), solUsd?: number, known?: (mint: string) => boolean): Promise<GraduationPick[]> {
    const c = this.cfg;
    let above: CurveToken[], below: CurveToken[];
    try {
      [above, below] = await Promise.all([
        this.deps.near(c.entryPct, COMPLETE_PCT),
        this.deps.near(Math.max(0, c.entryPct - WATCH_BELOW_PCT), c.entryPct),
      ]);
      this.lastError = undefined;
    } catch (err) {
      this.lastError = String(err).slice(0, 200);
      return [];
    }
    const covered = this.firstPollAt > 0 && now - this.firstPollAt >= WARMUP_MS && now - this.lastPollAt <= GAP_MS;
    if (!this.firstPollAt || now - this.lastPollAt > GAP_MS) this.firstPollAt = now;
    this.lastPollAt = now;
    this.polls++;
    this.saturated = above.length >= LIST_CAP || below.length >= LIST_CAP;

    for (const t of below) {
      if (t.progressPct >= c.entryPct) continue;
      const s = this.seen.get(t.mint);
      this.seen.set(t.mint, { ...s, below: now, lastAt: now });
    }
    const picks: GraduationPick[] = [];
    for (const t of above) {
      if (t.progressPct < c.entryPct || t.progressPct >= COMPLETE_PCT || t.graduatedAt !== undefined) continue;
      const s = this.seen.get(t.mint);
      this.seen.set(t.mint, { ...s, above: s?.above ?? now, lastAt: now });
      // Only the first crossing counts (as in the backtest): a token seen above before is not a new signal.
      if (s?.above !== undefined || s?.acted) continue;
      const recentBelow = s?.below !== undefined && now - s.below <= BELOW_MS;
      const young = now - t.createdAt <= YOUNG_MS;
      if (!recentBelow && !young && !covered) continue;
      if (known?.(t.mint)) { this.markActed(t.mint, now); continue; }
      if (nonStandardCurve(t, solUsd)) { this.nonStandard++; continue; }
      this.signals++;
      const ageMin = Math.max(0, (now - t.createdAt) / 60_000);
      picks.push({
        token: t,
        rationale: `Bonding curve ${t.progressPct.toFixed(1)}% sold, just crossed ${c.entryPct}%; launched ${ageMin < 1 ? 'under a minute' : `${ageMin.toFixed(0)} min`} ago. `
          + `Graduation play: sell ${c.exitDelaySeconds}s after it graduates, stop -${c.stopPct}%, give up after ${c.maxMinutes} min.`,
      });
    }
    for (const [m, s] of this.seen) if (now - s.lastAt > FORGET_MS) this.seen.delete(m);
    return picks.sort((a, b) => b.token.progressPct - a.token.progressPct);
  }

  /** Never act on the same token twice (bought, or skipped because entries were closed). */
  markActed(mint: string, now = Date.now()) {
    const s = this.seen.get(mint);
    this.seen.set(mint, { ...s, lastAt: now, acted: true });
  }

  /** Curve progress and graduation time for held tokens (1 request). */
  status(mints: string[]) { return this.deps.status(mints); }

  /**
   * Exit decision for a held play, or undefined to keep holding. `multiple` = current value / cost (fees included);
   * `graduatedAt` from Jupiter or the migration feed.
   */
  exitFor(p: { openedAt: number }, multiple: number, graduatedAt: number | undefined, now = Date.now()): string | undefined {
    const c = this.cfg;
    const pct = `${multiple >= 1 ? '+' : ''}${((multiple - 1) * 100).toFixed(1)}%`;
    if (graduatedAt !== undefined) {
      return now - graduatedAt >= c.exitDelaySeconds * 1000 ? `graduated: sold in the new pool (${pct})` : undefined;
    }
    if (multiple <= (1 - c.stopPct / 100) * (1 - (c.feeAllowance ?? ROUND_TRIP_FEES))) return `curve stop (${pct})`;
    if (now - p.openedAt >= c.maxMinutes * 60_000) return `did not graduate within ${c.maxMinutes} min (${pct})`;
    return undefined;
  }

  info(now = Date.now()) {
    return {
      ...this.cfg, lastPollAt: this.lastPollAt || null, polls: this.polls, signals: this.signals, nonStandard: this.nonStandard, watching: this.seen.size,
      scanning: this.lastPollAt > 0 && now - this.lastPollAt < GAP_MS, saturated: this.saturated, lastError: this.lastError ?? null,
    };
  }
}
