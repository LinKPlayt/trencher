import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Position {
  mint: string;
  symbol: string;
  /** Raw (base-unit) token amount, stored as string to survive JSON. */
  tokenAmountRaw: string;
  entrySol: number;
  openedAt: number;
  /** Highest observed SOL value, for trailing logic later. */
  peakSol: number;
  lastValueSol: number;
}

export interface ClosedTrade {
  mint: string;
  symbol: string;
  entrySol: number;
  exitSol: number;
  pnlSol: number;
  pnlPct: number;
  openedAt: number;
  closedAt: number;
  reason: string;
}

export interface PortfolioState {
  cashSol: number;
  positions: Position[];
  closed: ClosedTrade[];
}

/** Paper-wallet book-keeping, persisted atomically to a JSON file. */
export class Portfolio {
  state: PortfolioState;

  constructor(private path: string | null, startingSol: number) {
    this.state = path && existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as PortfolioState)
      : { cashSol: startingSol, positions: [], closed: [] };
  }

  get positions() { return this.state.positions; }
  get cashSol() { return this.state.cashSol; }

  holds(mint: string) { return this.state.positions.some((p) => p.mint === mint); }

  open(p: Omit<Position, 'peakSol' | 'lastValueSol'>) {
    if (p.entrySol > this.state.cashSol + 1e-9) throw new Error('insufficient paper balance');
    this.state.cashSol -= p.entrySol;
    this.state.positions.push({ ...p, peakSol: p.entrySol, lastValueSol: p.entrySol });
    this.save();
  }

  mark(mint: string, valueSol: number) {
    const p = this.state.positions.find((x) => x.mint === mint);
    if (!p) return;
    p.lastValueSol = valueSol;
    p.peakSol = Math.max(p.peakSol, valueSol);
    this.save();
  }

  close(mint: string, exitSol: number, reason: string, now = Date.now()): ClosedTrade {
    const i = this.state.positions.findIndex((x) => x.mint === mint);
    if (i < 0) throw new Error(`no position in ${mint}`);
    const [p] = this.state.positions.splice(i, 1) as [Position];
    this.state.cashSol += exitSol;
    const trade: ClosedTrade = {
      mint: p.mint, symbol: p.symbol, entrySol: p.entrySol, exitSol,
      pnlSol: exitSol - p.entrySol, pnlPct: ((exitSol - p.entrySol) / p.entrySol) * 100,
      openedAt: p.openedAt, closedAt: now, reason,
    };
    this.state.closed.push(trade);
    this.save();
    return trade;
  }

  /** Realised PnL for trades closed since local midnight (UTC). */
  realisedPnlToday(now = Date.now()): number {
    const start = new Date(now); start.setUTCHours(0, 0, 0, 0);
    return this.state.closed.filter((t) => t.closedAt >= start.getTime()).reduce((s, t) => s + t.pnlSol, 0);
  }

  equitySol(): number {
    return this.state.cashSol + this.state.positions.reduce((s, p) => s + p.lastValueSol, 0);
  }

  private save() {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }
}
