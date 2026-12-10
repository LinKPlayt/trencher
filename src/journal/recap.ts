import type { SolPrice } from '../data/solPrice.js';
import { GRADUATION_STRATEGY } from '../strategy/graduation.js';
import type { Portfolio } from '../portfolio/portfolio.js';
import type { MarketRegime } from '../risk/regime.js';
import { KeyValue, type Sql } from '../store/sql.js';
import type { History } from './history.js';

export interface RecapConfig { enabled: boolean; hourUtc: number }

const DEFAULT: RecapConfig = { enabled: true, hourUtc: 13 };
const DAY_MS = 86_400_000;

/**
 * A once-a-day summary notification: equity and its 24h change, trades, open positions, market state.
 * The app sets the hour (converted from the phone's local time to UTC).
 */
export class DailyRecap {
  private kv: KeyValue;

  constructor(
    sql: Sql,
    private d: { portfolio: Portfolio; history: History; regime?: MarketRegime; solPrice?: SolPrice; lab?: () => { suggested?: { test: { avgRet: number } } } },
    private send: (title: string, body: string) => void,
  ) { this.kv = new KeyValue(sql); }

  config(): RecapConfig { return { ...DEFAULT, ...this.kv.get<RecapConfig>('recap.config') }; }

  setConfig(c: Partial<RecapConfig>): RecapConfig {
    const next = { ...this.config(), ...c };
    if (typeof next.enabled !== 'boolean') throw new Error('enabled must be true or false');
    if (!Number.isInteger(next.hourUtc) || next.hourUtc < 0 || next.hourUtc > 23) throw new Error('hourUtc must be a whole number from 0 to 23');
    this.kv.set('recap.config', { enabled: next.enabled, hourUtc: next.hourUtc });
    return { enabled: next.enabled, hourUtc: next.hourUtc };
  }

  /** Call every tick: sends once per UTC day, during the configured hour. Returns true when it sent. */
  maybeSend(now = Date.now()): boolean {
    const c = this.config();
    const d = new Date(now);
    if (!c.enabled || d.getUTCHours() !== c.hourUtc) return false;
    const day = d.toISOString().slice(0, 10);
    if (this.kv.get<string>('recap.lastDay') === day) return false;
    this.kv.set('recap.lastDay', day);
    const r = this.build(now);
    this.send(r.title, r.body);
    return true;
  }

  build(now = Date.now()): { title: string; body: string } {
    const pf = this.d.portfolio;
    const equity = pf.equitySol();
    const windowMs = DAY_MS + 30 * 60_000;
    const past = this.d.history.equity(pf.mode, windowMs, now, 400)[0];
    const trades = pf.closedTrades(500).filter((t) => t.closedAt >= now - DAY_MS);
    const wins = trades.filter((t) => t.pnlSol > 0).length;
    const realised = trades.reduce((s, t) => s + t.pnlSol, 0);
    const usd = this.d.solPrice?.usd;
    const sign = (x: number) => (x >= 0 ? '+' : '');

    const parts: string[] = [];
    let head = `Equity ${equity.toFixed(3)} SOL${usd ? ` (~$${Math.round(equity * usd).toLocaleString('en-US')})` : ''}`;
    if (past && past.equitySol > 0 && past.at <= now - DAY_MS / 2) {
      const ch = equity - past.equitySol;
      head += `, ${sign(ch)}${ch.toFixed(4)} SOL (${sign(ch)}${((ch / past.equitySol) * 100).toFixed(1)}%) in 24h`;
    }
    parts.push(head + '.');
    if (trades.length) {
      const best = trades.reduce((a, b) => (b.pnlPct > a.pnlPct ? b : a));
      parts.push(`${trades.length} trade${trades.length === 1 ? '' : 's'}, ${wins} won, realised ${sign(realised)}${realised.toFixed(4)} SOL. Best: ${best.symbol} ${sign(best.pnlPct)}${best.pnlPct.toFixed(0)}%.`);
      const plays = trades.filter((t) => t.strategy === GRADUATION_STRATEGY);
      if (plays.length && plays.length < trades.length) {
        const pp = plays.reduce((s, t) => s + t.pnlSol, 0);
        parts.push(`Graduation play: ${plays.length} of them, ${sign(pp)}${pp.toFixed(4)} SOL.`);
      }
    } else parts.push('No trades closed in the last 24h.');
    parts.push(`${pf.positions.length} open position${pf.positions.length === 1 ? '' : 's'}.`);
    const reg = this.d.regime?.current(now);
    if (reg && reg.state !== 'normal') parts.push(`Market ${reg.state}: ${reg.reasons.join('; ')}.`);
    let sug: { test: { avgRet: number } } | undefined;
    try { sug = this.d.lab?.().suggested; } catch { /* the recap never fails over the lab */ }
    if (sug) parts.push(`Strategy lab found better exit settings (${sign(sug.test.avgRet)}${(sug.test.avgRet * 100).toFixed(1)}% per trade on recent tokens): see Insights.`);
    return { title: `Daily recap (${pf.mode})`, body: parts.join(' ') };
  }
}
