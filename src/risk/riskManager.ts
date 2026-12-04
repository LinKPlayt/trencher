import { existsSync } from 'node:fs';
import type { RiskConfig } from '../config.js';
import type { Portfolio, Position } from '../portfolio/portfolio.js';

export interface Gate { ok: boolean; reason: string }

/**
 * Deterministic guard-rails that sit OUTSIDE the strategy (and later, outside the AI).
 * The strategy can propose; only the risk manager can approve.
 */
export class RiskManager {
  constructor(private cfg: RiskConfig, private killSwitchPath = 'data/KILL') {}

  killSwitchEngaged(): boolean {
    return existsSync(this.killSwitchPath);
  }

  canOpen(pf: Portfolio, now = Date.now()): Gate {
    if (this.killSwitchEngaged()) return { ok: false, reason: `kill switch file present (${this.killSwitchPath})` };
    if (pf.positions.length >= this.cfg.maxOpenPositions) return { ok: false, reason: 'max open positions reached' };
    const pnl = pf.realisedPnlToday(now);
    if (pnl <= -this.cfg.maxDailyLossSol) return { ok: false, reason: `daily loss limit hit (${pnl.toFixed(3)} SOL)` };
    if (pf.cashSol < this.positionSize()) return { ok: false, reason: 'insufficient balance' };
    return { ok: true, reason: 'ok' };
  }

  positionSize(): number {
    return this.cfg.positionSizeSol;
  }

  /** Returns an exit reason, or null to keep holding. */
  exitReason(p: Position, valueSol: number, now = Date.now()): string | null {
    const change = ((valueSol - p.entrySol) / p.entrySol) * 100;
    if (this.killSwitchEngaged()) return 'kill switch';
    if (change >= this.cfg.takeProfitPct) return `take profit (+${change.toFixed(1)}%)`;
    if (change <= -this.cfg.stopLossPct) return `stop loss (${change.toFixed(1)}%)`;
    if (now - p.openedAt >= this.cfg.maxHoldMinutes * 60_000) return `max hold time (${change.toFixed(1)}%)`;
    return null;
  }
}
