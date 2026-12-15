import type { Sql } from '../store/sql.js';

const EQUITY_EVERY_MS = 5 * 60_000;
const MARK_EVERY_MS = 60_000;

export interface EquityPoint { at: number; equitySol: number; cashSol: number; exposureSol: number; solUsd: number | null }
export interface MarkPoint { at: number; mult: number }

/** Time series for the app: the equity curve and each position's price path. Writes are throttled. */
export class History {
  private lastEquityAt = 0;
  private lastMarkAt = new Map<number, number>();

  constructor(private sql: Sql) {}

  recordEquity(mode: string, p: Omit<EquityPoint, 'at'>, now = Date.now(), force = false) {
    if (!force && now - this.lastEquityAt < EQUITY_EVERY_MS) return;
    this.lastEquityAt = now;
    this.sql.run('INSERT OR REPLACE INTO equity (mode, at, equity_sol, cash_sol, exposure_sol, sol_usd) VALUES (?, ?, ?, ?, ?, ?)',
      mode, now, p.equitySol, p.cashSol, p.exposureSol, p.solUsd);
  }

  recordMark(positionId: number, mult: number, valueSol: number, now = Date.now()) {
    if (now - (this.lastMarkAt.get(positionId) ?? 0) < MARK_EVERY_MS) return;
    this.lastMarkAt.set(positionId, now);
    this.sql.run('INSERT OR REPLACE INTO marks (position_id, at, mult, value_sol) VALUES (?, ?, ?, ?)', positionId, now, mult, valueSol);
  }

  /** Equity curve since `sinceMs` ago and not before `notBefore` (an account reset), thinned to at most `maxPoints` (last point always kept). */
  equity(mode: string, sinceMs: number, now = Date.now(), maxPoints = 300, notBefore = 0): EquityPoint[] {
    const rows = this.sql.all<{ at: number; equity_sol: number; cash_sol: number; exposure_sol: number; sol_usd: number | null }>(
      'SELECT at, equity_sol, cash_sol, exposure_sol, sol_usd FROM equity WHERE mode = ? AND at >= ? ORDER BY at', mode, Math.max(now - sinceMs, notBefore));
    return thin(rows, maxPoints).map((r) => ({ at: r.at, equitySol: r.equity_sol, cashSol: r.cash_sol, exposureSol: r.exposure_sol, solUsd: r.sol_usd }));
  }

  marks(positionId: number, maxPoints = 120): MarkPoint[] {
    return thin(this.sql.all<MarkPoint>('SELECT at, mult FROM marks WHERE position_id = ? ORDER BY at', positionId), maxPoints);
  }

  /** Marks for several positions at once (one query). */
  marksFor(ids: number[], maxPoints = 60): Record<number, MarkPoint[]> {
    const out: Record<number, MarkPoint[]> = {};
    if (ids.length === 0) return out;
    const rows = this.sql.all<MarkPoint & { position_id: number }>(
      `SELECT position_id, at, mult FROM marks WHERE position_id IN (${ids.map(() => '?').join(',')}) ORDER BY at`, ...ids);
    for (const r of rows) (out[r.position_id] ??= []).push({ at: r.at, mult: r.mult });
    for (const id of Object.keys(out)) out[+id] = thin(out[+id]!, maxPoints);
    return out;
  }

  prune(now = Date.now()) {
    this.sql.run('DELETE FROM equity WHERE at < ?', now - 180 * 86_400_000);
    this.sql.run("DELETE FROM marks WHERE at < ? AND position_id IN (SELECT id FROM positions WHERE status = 'closed')", now - 14 * 86_400_000);
  }
}

function thin<T>(rows: T[], max: number): T[] {
  if (rows.length <= max) return rows;
  const step = rows.length / max;
  const out: T[] = [];
  for (let i = 0; i < max - 1; i++) out.push(rows[Math.floor(i * step)]!);
  out.push(rows[rows.length - 1]!);
  return out;
}
