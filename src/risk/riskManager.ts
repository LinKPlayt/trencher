import type { RiskConfig } from '../config.js';
import type { Controls } from '../control/controls.js';
import { remainingCost, type Portfolio, type Position, type StrategyFilter } from '../portfolio/portfolio.js';
import { GRADUATION_STRATEGY } from '../strategy/graduation.js';

/** The main strategy's limits leave out the graduation play, which has its own (see canOpenSide). */
const MAIN: StrategyFilter = { except: GRADUATION_STRATEGY };

/** A strategy running next to the main one with its own slots, size and daily cap. */
export interface SideLimits { strategy: string; maxOpen: number; maxEntriesPerDay: number; sizeSol: number }

export interface Gate { ok: boolean; reason: string }

export interface ExitAction {
  /** Fraction of the CURRENT holding to sell (1 = everything). */
  fraction: number;
  reason: string;
  /** Set when this sell fills a take-profit ladder level. */
  tpLevel?: number;
}

export interface MarketContext {
  liquidityUsd?: number;
  priceUsd?: number;
}

/** The smallest entry worth making, relative to the base position size. */
const MIN_SIZE_FRACTION = 0.5;

/**
 * Deterministic guard-rails that sit OUTSIDE the strategy and the AI.
 * The strategy proposes; only the risk manager approves entries, sizes them, and decides exits.
 */
export class RiskManager {
  /** SOL always left in cash for fees (live: the executor's wallet reserve on top). */
  private reserve: number;
  /** Live: the executor's per-trade cap. Entries are cut to it, so the cash they need is measured after the cut. */
  private maxTrade: number;
  /** Live: SOL the executor lets the bot spend on buys per UTC day. */
  private maxDailySpend: number;

  /**
   * @param entryGate extra condition for new entries, given the strategy asking (undefined = the main strategy).
   * Live mode: paper trading must have proven that strategy.
   * @param opts live mode: the executor's wallet reserve, per-trade cap and daily spend cap, so entries fit them.
   */
  constructor(private cfg: RiskConfig, private controls?: Controls, private entryGate?: (strategy?: string) => Gate,
    opts: { cashReserveSol?: number; maxTradeSol?: number; maxDailySpendSol?: number } = {}) {
    this.reserve = opts.cashReserveSol ?? 0.01;
    this.maxTrade = opts.maxTradeSol ?? Infinity;
    this.maxDailySpend = opts.maxDailySpendSol ?? Infinity;
  }

  /** Set while something must not race new entries (an account reset selling everything). Not persisted. */
  private holdReason?: string;
  hold(reason: string | undefined) { this.holdReason = reason; }

  killSwitchEngaged(): boolean {
    return this.controls?.state().killed ?? false;
  }

  /** Kill switch, pause, the live paper-proof gate and the daily loss limit: shared by every strategy. */
  private shared(pf: Portfolio, now: number, strategy?: string): Gate | undefined {
    const c = this.controls?.state();
    if (c?.killed) return { ok: false, reason: `kill switch engaged (${c.reason ?? 'operator'})` };
    if (c?.paused) return { ok: false, reason: `paused (${c.reason ?? 'operator'})` };
    if (this.holdReason) return { ok: false, reason: this.holdReason };
    const extra = this.entryGate?.(strategy);
    if (extra && !extra.ok) return extra;
    // The executor would refuse the buy anyway; closing entries here says why, once, instead of failing every tick.
    if (this.maxDailySpend < Infinity) {
      const spent = pf.spentToday(now);
      if (spent + this.minSize() > this.maxDailySpend + 1e-9) {
        return { ok: false, reason: `live daily spend cap reached (${spent.toFixed(3)} of ${this.maxDailySpend} SOL; resets at 00:00 UTC)` };
      }
    }
    // Losses still sitting in open positions count too: otherwise the bot keeps buying while it is already
    // deep under water, and only notices once those positions are finally sold.
    const realised = pf.realisedPnlToday(now);
    const openLoss = pf.openLossSol();
    const pnl = realised + openLoss;
    if (pnl <= -this.cfg.maxDailyLossSol) {
      return { ok: false, reason: `daily loss limit hit (${pnl.toFixed(3)} SOL${openLoss < 0 ? `, ${openLoss.toFixed(3)} of it in open positions` : ''})` };
    }
    return undefined;
  }

  canOpen(pf: Portfolio, now = Date.now()): Gate {
    const blocked = this.shared(pf, now);
    if (blocked) return blocked;
    if (pf.openOf(MAIN).length >= this.cfg.maxOpenPositions) return { ok: false, reason: 'max open positions reached' };
    if (pf.entriesToday(now, MAIN) >= this.cfg.maxEntriesPerDay) return { ok: false, reason: `max entries per day (${this.cfg.maxEntriesPerDay})` };
    const streak = pf.lossStreak(MAIN);
    if (this.cfg.lossStreakLimit > 0 && streak.count >= this.cfg.lossStreakLimit && streak.lastClosedAt !== undefined) {
      const until = streak.lastClosedAt + this.cfg.lossStreakCooldownMinutes * 60_000;
      if (now < until) return { ok: false, reason: `cooling down after ${streak.count} losses in a row (until ${new Date(until).toISOString()})` };
    }
    if (this.positionSize(pf, 0) <= 0) {
      // Say which limit binds: an empty account is not "fully invested".
      const short = pf.cashSol - this.reserve < this.minSize();
      return { ok: false, reason: short ? `not enough cash (${pf.cashSol.toFixed(3)} SOL)` : 'exposure cap leaves no room for a minimum-size entry' };
    }
    return { ok: true, reason: 'ok' };
  }

  /**
   * Gate for a strategy with its own slots and daily cap (the graduation play). It shares the kill switch, pause,
   * paper-proof gate and daily loss limit with the main strategy, but not the main one's slots, exposure, entry cap
   * or loss-streak pause: a statistical edge needs every signal, and its losses must not pause the other strategy.
   * Its daily cap is spread evenly: at most 1/24th of it (rounded up) in any hour.
   */
  canOpenSide(pf: Portfolio, lim: SideLimits, now = Date.now()): Gate {
    const blocked = this.shared(pf, now, lim.strategy);
    if (blocked) return blocked;
    const only = { only: lim.strategy };
    const open = pf.openOf(only).length;
    if (open >= lim.maxOpen) return { ok: false, reason: `${open} open (max ${lim.maxOpen})` };
    if (pf.entriesToday(now, only) >= lim.maxEntriesPerDay) return { ok: false, reason: `max entries per day (${lim.maxEntriesPerDay})` };
    // Spread the daily cap over the day: signals come all day, and a cap used up in the first hours after midnight
    // would leave a record of one time of day only.
    const perHour = Math.max(1, Math.ceil(lim.maxEntriesPerDay / 24));
    if (pf.entriesSince(now - 3_600_000, only) >= perHour) return { ok: false, reason: `${perHour} in the last hour (the daily cap is spread over the day)` };
    if (pf.cashSol - this.reserve < Math.min(lim.sizeSol, this.maxTrade)) return { ok: false, reason: `not enough cash (${pf.cashSol.toFixed(3)} SOL)` };
    return { ok: true, reason: 'ok' };
  }

  /**
   * Entry size in SOL for a given conviction (0..1), or 0 if no acceptable size fits.
   * Scales 0.5x-1.5x of POSITION_SIZE_SOL with conviction, then caps by remaining exposure and cash.
   */
  positionSize(pf: Portfolio, conviction: number): number {
    const base = this.cfg.positionSizeSol;
    const c = Math.max(0, Math.min(1, conviction));
    const wanted = this.cfg.sizeByConviction ? base * (0.5 + c) : base;
    const room = Math.min(this.cfg.maxExposureSol - pf.exposureSol(MAIN), pf.cashSol - this.reserve);
    const size = Math.min(wanted, room, this.maxTrade);
    return size >= this.minSize() - 1e-9 ? +size.toFixed(4) : 0;
  }

  /** The smallest entry worth making: half the base size, or the live per-trade cap if that is smaller. */
  private minSize() { return Math.min(this.cfg.positionSizeSol * MIN_SIZE_FRACTION, this.maxTrade); }

  /**
   * Decides whether to sell some or all of a position. Order matters: protective exits first,
   * then profit-taking, then time-based exits.
   */
  exitAction(p: Position, valueSol: number, market: MarketContext = {}, now = Date.now()): ExitAction | null {
    const basis = remainingCost(p);
    const m = basis > 0 ? valueSol / basis : 0;
    const peak = Math.max(p.peakMultiple, m);
    const pct = (x: number) => `${x >= 1 ? '+' : ''}${((x - 1) * 100).toFixed(1)}%`;
    const cfg = this.cfg;

    if (this.killSwitchEngaged()) return { fraction: 1, reason: 'kill switch' };

    // 1. Stop loss (moved to break-even once a take-profit has filled).
    const stop = p.state.breakeven ? 1 : 1 - cfg.stopLossPct / 100;
    if (m <= stop) return { fraction: 1, reason: `${p.state.breakeven ? 'break-even stop' : 'stop loss'} (${pct(m)})` };

    // 2. Trailing stop from the peak.
    if (cfg.trailingStopPct > 0 && cfg.trailingActivatePct > 0 && peak >= 1 + cfg.trailingActivatePct / 100
        && m <= peak * (1 - cfg.trailingStopPct / 100)) {
      return { fraction: 1, reason: `trailing stop (${pct(m)}, peak ${pct(peak)})` };
    }

    // 3. Liquidity being pulled.
    const entryLiq = p.state.entryLiquidityUsd;
    if (cfg.liquidityDropExitPct > 0 && entryLiq && market.liquidityUsd !== undefined
        && market.liquidityUsd < entryLiq * (1 - cfg.liquidityDropExitPct / 100)) {
      const drop = (1 - market.liquidityUsd / entryLiq) * 100;
      return { fraction: 1, reason: `liquidity dropped ${drop.toFixed(0)}% since entry (${pct(m)})` };
    }

    // 4. Take-profit ladder.
    const level = cfg.takeProfitLevels[p.state.tpFilled];
    if (level && m >= 1 + level.gainPct / 100) {
      return { fraction: level.sellFraction, reason: `take profit ${p.state.tpFilled + 1} (${pct(m)})`, tpLevel: p.state.tpFilled + 1 };
    }

    // 5. Time.
    const ageMin = (now - p.openedAt) / 60_000;
    if (ageMin >= cfg.maxHoldMinutes) return { fraction: 1, reason: `max hold time (${pct(m)})` };
    if (cfg.staleAfterMinutes > 0 && ageMin >= cfg.staleAfterMinutes && p.state.tpFilled === 0
        && Math.abs(m - 1) * 100 < cfg.staleMaxMovePct) {
      return { fraction: 1, reason: `stale: no momentum after ${Math.round(ageMin)} min (${pct(m)})` };
    }
    return null;
  }
}

/** Raw token amount for a fraction of a holding (exact integer math). */
export function fractionOf(tokensRaw: bigint, fraction: number): bigint {
  if (fraction >= 1) return tokensRaw;
  return (tokensRaw * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
}
