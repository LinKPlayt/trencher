import { KeyValue, type Sql } from '../store/sql.js';

/** Throttle for routine position writes (Cloudflare Free: 100k rows written a day). */
const MARK_SAVE_MS = 60_000;

export type Mode = 'paper' | 'live';

/** Exit-management state carried by a position (stored as JSON in positions.data). */
export interface PositionState {
  /** How many take-profit ladder levels have filled. */
  tpFilled: number;
  /** Stop moved to entry after the first take-profit. */
  breakeven: boolean;
  /** Pool liquidity (USD) when we entered, for the liquidity-drop exit. */
  entryLiquidityUsd?: number;
  entryPriceUsd?: number;
  /** Last observed liquidity / price (from the per-tick batch). */
  lastLiquidityUsd?: number;
  lastPriceUsd?: number;
  /** Consecutive failed valuations: a sell route disappearing is itself a red flag. */
  valuationFailures?: number;
  /** Token logo for the app. */
  imageUrl?: string;
  /** Graduation play: curve progress (%) and Jupiter's 5-minute USD volume at entry, and when the token graduated (ms). */
  entryCurvePct?: number;
  entryVolume5mUsd?: number;
  graduatedAt?: number;
}

export interface Position {
  id: number;
  mint: string;
  symbol: string;
  openedAt: number;
  /** Total SOL spent to open (incl. fees). */
  costSol: number;
  /** Raw (base-unit) token amounts as strings (they exceed 2^53). */
  tokensBought: string;
  tokensHeld: string;
  /** SOL already received from partial sells. */
  realizedSol: number;
  /** Liquidation value of tokensHeld at the last mark. */
  lastValueSol: number;
  /** Value per remaining token relative to entry (1 = break-even on the remaining part). */
  lastMultiple: number;
  peakMultiple: number;
  strategy?: string;
  conviction?: number;
  state: PositionState;
}

export interface ClosedTrade {
  id: number;
  mint: string;
  symbol: string;
  costSol: number;
  proceedsSol: number;
  pnlSol: number;
  pnlPct: number;
  openedAt: number;
  closedAt: number;
  reason: string;
  strategy?: string;
  imageUrl?: string;
}

export interface OpenInput {
  mint: string;
  symbol: string;
  tokensRaw: bigint;
  costSol: number;
  openedAt?: number;
  strategy?: string;
  conviction?: number;
  state?: Partial<PositionState>;
  route?: string;
  signature?: string;
  reason?: string;
}

/** A change to the paper balance made from the app. `basisAfter` = SOL put into the account since its last reset. */
export interface CapitalEvent {
  id: number;
  at: number;
  kind: 'adjust' | 'reset';
  cashBefore: number;
  cashAfter: number;
  basisAfter: number;
  note?: string;
}

/** Largest paper balance the app accepts (a typo guard, nothing more). */
export const PAPER_MAX_SOL = 10_000;

interface PositionRow {
  id: number; mint: string; symbol: string; opened_at: number; cost_sol: number; tokens_bought: string; tokens_held: string;
  realized_sol: number; last_value_sol: number; last_multiple: number; peak_multiple: number; strategy: string | null;
  conviction: number | null; data: string;
}

const fromRow = (r: PositionRow): Position => ({
  id: r.id, mint: r.mint, symbol: r.symbol, openedAt: r.opened_at, costSol: r.cost_sol,
  tokensBought: r.tokens_bought, tokensHeld: r.tokens_held, realizedSol: r.realized_sol,
  lastValueSol: r.last_value_sol, lastMultiple: r.last_multiple, peakMultiple: r.peak_multiple,
  strategy: r.strategy ?? undefined, conviction: r.conviction ?? undefined,
  state: { tpFilled: 0, breakeven: false, ...(JSON.parse(r.data) as Partial<PositionState>) },
});

/** Cost basis of the tokens still held (cost scaled by the fraction not yet sold). */
export function remainingCost(p: Pick<Position, 'costSol' | 'tokensBought' | 'tokensHeld'>): number {
  const bought = BigInt(p.tokensBought);
  if (bought === 0n) return 0;
  // 1e6 fixed-point keeps precision without converting huge raw amounts to floats.
  return (p.costSol * Number((BigInt(p.tokensHeld) * 1_000_000n) / bought)) / 1_000_000;
}

/** Limits per strategy: `only` one strategy's positions, or every strategy `except` one. */
export interface StrategyFilter { only?: string; except?: string }
const matches = (strategy: string | undefined, f: StrategyFilter) =>
  f.only !== undefined ? strategy === f.only : f.except !== undefined ? strategy !== f.except : true;
export function strategyWhere(f?: StrategyFilter): [string, string[]] {
  if (f?.only !== undefined) return [' AND strategy = ?', [f.only]];
  if (f?.except !== undefined) return [' AND strategy IS NOT ?', [f.except]];
  return ['', []];
}

const startOfUtcDay = (now: number) => { const d = new Date(now); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };

/**
 * Positions, cash and the fill journal, persisted in SQL (works on Node and Durable Objects).
 * Open positions are cached in memory; every change writes through synchronously.
 */
export class Portfolio {
  private open_: Position[];
  private kv: KeyValue;

  constructor(private sql: Sql, readonly mode: Mode, private startingSol: number) {
    this.kv = new KeyValue(sql);
    if (this.kv.get<number>(this.cashKey) === undefined) this.kv.set(this.cashKey, startingSol);
    this.open_ = sql.all<PositionRow>("SELECT * FROM positions WHERE mode = ? AND status = 'open' ORDER BY opened_at", mode).map(fromRow);
  }

  private get cashKey() { return `cash.${this.mode}`; }

  get positions(): readonly Position[] { return this.open_; }
  get cashSol(): number { return this.kv.get<number>(this.cashKey) ?? 0; }
  /** Live mode: the wallet balance is the truth; reconcile to it. */
  setCash(sol: number) { this.kv.set(this.cashKey, sol); }

  /**
   * SOL put into the account since it was last reset: the starting balance plus top-ups, minus withdrawals.
   * Profit since the start is equity minus this, so changing the balance doesn't show up as a gain or a loss.
   */
  get basisSol(): number { return this.kv.get<number>(`basis.${this.mode}`) ?? this.startingSol; }
  /** When the account was last reset (0 = never). The daily loss limit and the loss streak count from here. */
  get accountSince(): number { return this.kv.get<number>(`since.${this.mode}`) ?? 0; }

  /** Paper only: sets the cash balance (a top-up or a withdrawal). Open positions are kept. */
  setBalance(sol: number, note?: string, now = Date.now()): CapitalEvent {
    const amount = this.checkPaperAmount(sol);
    return this.sql.transaction(() => {
      const before = this.cashSol;
      const basis = this.basisSol + (amount - before);
      this.kv.set(this.cashKey, amount);
      this.kv.set(`basis.${this.mode}`, basis);
      return this.capital('adjust', now, before, amount, basis, note);
    });
  }

  /**
   * Paper only: starts a fresh account with `sol` in cash. Every position must be closed first. Trade history is kept
   * (the paper record the go-live checklist reads); the daily loss limit and loss streak start again from now.
   */
  resetAccount(sol: number, note?: string, now = Date.now()): CapitalEvent {
    const amount = this.checkPaperAmount(sol);
    if (this.open_.length > 0) throw new Error(`close the ${this.open_.length} open position(s) first`);
    return this.sql.transaction(() => {
      const before = this.cashSol;
      this.kv.set(this.cashKey, amount);
      this.kv.set(`basis.${this.mode}`, amount);
      this.kv.set(`since.${this.mode}`, now);
      return this.capital('reset', now, before, amount, amount, note);
    });
  }

  /** Balance changes made from the app, newest first. */
  capitalEvents(limit = 20): CapitalEvent[] {
    return this.sql.all<{ id: number; at: number; kind: string; cash_before: number; cash_after: number; basis_after: number; note: string | null }>(
      'SELECT * FROM capital WHERE mode = ? ORDER BY at DESC, id DESC LIMIT ?', this.mode, limit,
    ).map((r) => ({ id: r.id, at: r.at, kind: r.kind as CapitalEvent['kind'], cashBefore: r.cash_before, cashAfter: r.cash_after, basisAfter: r.basis_after, note: r.note ?? undefined }));
  }

  private checkPaperAmount(sol: number): number {
    if (this.mode !== 'paper') throw new Error('the balance can only be changed in paper mode (in live mode it is the wallet\'s balance)');
    if (typeof sol !== 'number' || !Number.isFinite(sol) || sol < 0 || sol > PAPER_MAX_SOL) throw new Error(`balance must be between 0 and ${PAPER_MAX_SOL} SOL`);
    return Math.round(sol * 1e9) / 1e9;
  }

  private capital(kind: CapitalEvent['kind'], at: number, before: number, after: number, basis: number, note?: string): CapitalEvent {
    const { id } = this.sql.get<{ id: number }>('INSERT INTO capital (mode, at, kind, cash_before, cash_after, basis_after, note) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
      this.mode, at, kind, before, after, basis, note ?? null)!;
    return { id, at, kind, cashBefore: before, cashAfter: after, basisAfter: basis, note };
  }

  holds(mint: string) { return this.open_.some((p) => p.mint === mint); }
  get(mint: string) { return this.open_.find((p) => p.mint === mint); }

  open(i: OpenInput): Position {
    // Live: the swap already happened on-chain (the executor checked the real wallet balance first), so it is always
    // booked. Refusing here would leave tokens in the wallet that nothing tracks or sells. The next reconcile sets cash.
    if (this.mode === 'paper' && i.costSol > this.cashSol + 1e-9) throw new Error('insufficient paper balance');
    if (this.holds(i.mint)) throw new Error(`already holding ${i.mint}`);
    const at = i.openedAt ?? Date.now();
    const state: PositionState = { tpFilled: 0, breakeven: false, ...i.state };
    return this.sql.transaction(() => {
      const { id } = this.sql.get<{ id: number }>(`INSERT INTO positions (mode, mint, symbol, status, opened_at, cost_sol, tokens_bought, tokens_held, last_value_sol, strategy, conviction, data)
        VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        this.mode, i.mint, i.symbol, at, i.costSol, i.tokensRaw.toString(), i.tokensRaw.toString(), i.costSol,
        i.strategy ?? null, i.conviction ?? null, JSON.stringify(state))!;
      this.fill(id, i.mint, 'buy', at, i.costSol, i.tokensRaw, i.reason ?? null, i.route ?? null, i.signature ?? null);
      this.kv.set(this.cashKey, this.cashSol - i.costSol);
      const p: Position = {
        id, mint: i.mint, symbol: i.symbol, openedAt: at, costSol: i.costSol, tokensBought: i.tokensRaw.toString(),
        tokensHeld: i.tokensRaw.toString(), realizedSol: 0, lastValueSol: i.costSol, lastMultiple: 1, peakMultiple: 1,
        strategy: i.strategy, conviction: i.conviction, state,
      };
      this.open_.push(p);
      return p;
    });
  }

  /** Records the current liquidation value of a position's remaining tokens. */
  /** Last time each position's mark / state was written (writes are throttled; memory is always current). */
  private markSavedAt = new Map<number, number>();
  private stateSavedAt = new Map<number, number>();

  /**
   * Updates a position's value. Written to the database when the peak rises (the trailing stop must
   * survive a restart) or at most once a minute otherwise: a write per check would cost thousands of rows a day.
   */
  mark(mint: string, valueSol: number, now = Date.now()) {
    const p = this.get(mint);
    if (!p) return;
    const basis = remainingCost(p);
    const prevPeak = p.peakMultiple;
    p.lastValueSol = valueSol;
    p.lastMultiple = basis > 0 ? valueSol / basis : 0;
    p.peakMultiple = Math.max(p.peakMultiple, p.lastMultiple);
    if (p.peakMultiple <= prevPeak && now - (this.markSavedAt.get(p.id) ?? 0) < MARK_SAVE_MS) return;
    this.markSavedAt.set(p.id, now);
    this.sql.run('UPDATE positions SET last_value_sol = ?, last_multiple = ?, peak_multiple = ? WHERE id = ?',
      p.lastValueSol, p.lastMultiple, p.peakMultiple, p.id);
  }

  /** Live reconcile: the chain says we hold less than the book (cost basis is kept). */
  setTokensHeld(mint: string, raw: bigint) {
    const p = this.get(mint);
    if (!p) return;
    p.tokensHeld = raw.toString();
    this.sql.run('UPDATE positions SET tokens_held = ? WHERE id = ?', p.tokensHeld, p.id);
  }

  /** @param lazy cosmetic fields (last seen price / liquidity): written at most once a minute. */
  updateState(mint: string, patch: Partial<PositionState>, opts: { lazy?: boolean; now?: number } = {}) {
    const p = this.get(mint);
    if (!p) return;
    p.state = { ...p.state, ...patch };
    const now = opts.now ?? Date.now();
    if (opts.lazy && now - (this.stateSavedAt.get(p.id) ?? 0) < MARK_SAVE_MS) return;
    this.stateSavedAt.set(p.id, now);
    this.sql.run('UPDATE positions SET data = ? WHERE id = ?', JSON.stringify(p.state), p.id);
  }

  /**
   * Records a sell of part (or all) of a position. Selling everything closes it and returns the ClosedTrade.
   */
  sell(mint: string, tokensSold: bigint, solReceived: number, reason: string, opts: { at?: number; route?: string; signature?: string } = {}): ClosedTrade | null {
    const p = this.get(mint);
    if (!p) throw new Error(`no position in ${mint}`);
    const held = BigInt(p.tokensHeld);
    const sold = tokensSold > held ? held : tokensSold;
    const at = opts.at ?? Date.now();
    return this.sql.transaction(() => {
      // Scale the last mark to what is left so equity stays sensible until the next mark.
      const leftValue = held > 0n ? p.lastValueSol * Number(((held - sold) * 1_000_000n) / held) / 1_000_000 : 0;
      p.tokensHeld = (held - sold).toString();
      p.realizedSol += solReceived;
      p.lastValueSol = leftValue;
      this.fill(p.id, mint, 'sell', at, solReceived, sold, reason, opts.route ?? null, opts.signature ?? null);
      this.kv.set(this.cashKey, this.cashSol + solReceived);
      if (held - sold > 0n) {
        this.sql.run('UPDATE positions SET tokens_held = ?, realized_sol = ?, last_value_sol = ? WHERE id = ?', p.tokensHeld, p.realizedSol, p.lastValueSol, p.id);
        return null;
      }
      const pnl = p.realizedSol - p.costSol;
      this.sql.run(`UPDATE positions SET status = 'closed', closed_at = ?, tokens_held = '0', realized_sol = ?, last_value_sol = 0,
        exit_reason = ?, pnl_sol = ? WHERE id = ?`, at, p.realizedSol, reason, pnl, p.id);
      this.open_ = this.open_.filter((x) => x.id !== p.id);
      return {
        id: p.id, mint, symbol: p.symbol, costSol: p.costSol, proceedsSol: p.realizedSol, pnlSol: pnl,
        pnlPct: p.costSol > 0 ? (pnl / p.costSol) * 100 : 0, openedAt: p.openedAt, closedAt: at, reason, strategy: p.strategy,
      };
    });
  }

  /** Sells everything left. */
  close(mint: string, solReceived: number, reason: string, opts: { at?: number; route?: string; signature?: string } = {}): ClosedTrade {
    const p = this.get(mint);
    if (!p) throw new Error(`no position in ${mint}`);
    return this.sell(mint, BigInt(p.tokensHeld), solReceived, reason, opts)!;
  }

  /** Writes off a position whose tokens can no longer be sold (no route, rugged to zero). */
  writeOff(mint: string, reason: string, at = Date.now()) {
    return this.close(mint, 0, `write-off: ${reason}`, { at });
  }

  private fill(positionId: number, mint: string, side: 'buy' | 'sell', at: number, sol: number, tokens: bigint,
    reason: string | null, route: string | null, signature: string | null) {
    this.sql.run('INSERT INTO fills (position_id, mode, mint, side, at, sol, tokens, reason, route, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      positionId, this.mode, mint, side, at, sol, tokens.toString(), reason, route, signature);
  }

  // ---------- statistics used by the risk manager ----------

  /** Realised PnL of positions closed since UTC midnight, or since the account was reset if later (partial sells count once the position closes). */
  realisedPnlToday(now = Date.now()): number {
    return this.sql.get<{ s: number | null }>("SELECT SUM(pnl_sol) AS s FROM positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?",
      this.mode, Math.max(startOfUtcDay(now), this.accountSince))?.s ?? 0;
  }

  /** Paper losses on open positions (≤ 0): value marked below the cost still at risk. Gains don't count. */
  openLossSol(): number {
    return this.open_.reduce((s, p) => s + Math.min(0, p.lastValueSol - remainingCost(p)), 0);
  }

  entriesToday(now = Date.now(), f?: StrategyFilter): number {
    const [cond, args] = strategyWhere(f);
    return this.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND opened_at >= ?${cond}`, this.mode, startOfUtcDay(now), ...args)?.n ?? 0;
  }

  /** Positions opened since a time, optionally of one strategy only or of every strategy but one. */
  entriesSince(since: number, f?: StrategyFilter): number {
    const [cond, args] = strategyWhere(f);
    return this.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND opened_at >= ?${cond}`, this.mode, since, ...args)?.n ?? 0;
  }

  /** Open positions, optionally of one strategy only or of every strategy but one. */
  openOf(f?: StrategyFilter): readonly Position[] {
    return f ? this.open_.filter((p) => matches(p.strategy, f)) : this.open_;
  }

  /** SOL spent today on buys (live daily spend cap). */
  spentToday(now = Date.now()): number {
    return this.sql.get<{ s: number | null }>("SELECT SUM(sol) AS s FROM fills WHERE mode = ? AND side = 'buy' AND at >= ?", this.mode, startOfUtcDay(now))?.s ?? 0;
  }

  /** Consecutive losing closed trades since the account was last reset (most recent first), and when the last one closed. */
  lossStreak(f?: StrategyFilter): { count: number; lastClosedAt?: number } {
    const [cond, args] = strategyWhere(f);
    const rows = this.sql.all<{ pnl_sol: number; closed_at: number }>(
      `SELECT pnl_sol, closed_at FROM positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?${cond} ORDER BY closed_at DESC LIMIT 20`,
      this.mode, this.accountSince, ...args);
    let count = 0;
    for (const r of rows) { if (r.pnl_sol < 0) count++; else break; }
    return { count, lastClosedAt: rows[0]?.closed_at };
  }

  /**
   * Why this token may not be bought again, from the trade history (survives restarts and watchlist eviction):
   * its last trade lost money (never again), or it closed less than `cooldownMs` ago. Undefined = allowed.
   */
  reentryBlock(mint: string, cooldownMs: number, now = Date.now()): string | undefined {
    const last = this.sql.get<{ pnl_sol: number; closed_at: number }>(
      "SELECT pnl_sol, closed_at FROM positions WHERE mode = ? AND mint = ? AND status = 'closed' ORDER BY closed_at DESC LIMIT 1", this.mode, mint);
    if (!last) return undefined;
    if (last.pnl_sol < 0) return 'sold at a loss before';
    if (now - last.closed_at < cooldownMs) return 're-entry cooldown';
    return undefined;
  }

  /** Cost basis still at risk in open positions. */
  exposureSol(f?: StrategyFilter): number {
    return this.openOf(f).reduce((s, p) => s + remainingCost(p), 0);
  }

  equitySol(): number {
    return this.cashSol + this.open_.reduce((s, p) => s + p.lastValueSol, 0);
  }

  closedTrades(limit = 50): ClosedTrade[] {
    return this.sql.all<PositionRow & { closed_at: number; exit_reason: string; pnl_sol: number }>(
      "SELECT * FROM positions WHERE mode = ? AND status = 'closed' ORDER BY closed_at DESC LIMIT ?", this.mode, limit,
    ).map((r) => ({
      id: r.id, mint: r.mint, symbol: r.symbol, costSol: r.cost_sol, proceedsSol: r.realized_sol, pnlSol: r.pnl_sol,
      pnlPct: r.cost_sol > 0 ? (r.pnl_sol / r.cost_sol) * 100 : 0, openedAt: r.opened_at, closedAt: r.closed_at,
      reason: r.exit_reason, strategy: r.strategy ?? undefined,
      imageUrl: (JSON.parse(r.data || '{}') as PositionState).imageUrl,
    }));
  }
}
