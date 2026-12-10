import type { Sql } from '../store/sql.js';

/** Solana addresses are base58, 32-44 characters. Accepts a bare mint or a DexScreener / pump.fun / Solscan link. */
export function parseMint(input: string): string | null {
  const s = input.trim();
  const m = s.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g);
  if (!m) return null;
  // In a link, the address is the last base58 run (e.g. .../solana/<pair or mint>, pump.fun/coin/<mint>).
  return m[m.length - 1]!;
}

export interface TokenTrade {
  id: number;
  status: 'open' | 'closed';
  openedAt: number;
  closedAt: number | null;
  costSol: number;
  realizedSol: number;
  pnlSol: number | null;
  peakMultiple: number;
  lastMultiple: number;
  exitReason: string | null;
  strategy: string | null;
  conviction: number | null;
  /** Why it was bought (the decision maker's rationale). */
  entryReason: string | null;
  fills: { side: 'buy' | 'sell'; at: number; sol: number; reason: string | null; route: string | null; signature: string | null }[];
}

/** Everything the bot knows about one token, from its own database (no outbound requests). */
export function tokenInfo(sql: Sql, mode: string, mint: string) {
  const screenings = sql.all<{ at: number; symbol: string | null; origin: string; stopped_at: string | null; safe: number; score: number;
    hard_fails: string; soft_fails: string; price_usd: number | null; liquidity_usd: number | null; mcap_usd: number | null; reason: string | null }>(
    `SELECT at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, price_usd, liquidity_usd, mcap_usd, reason
     FROM screenings WHERE mint = ? ORDER BY at DESC LIMIT 10`, mint);
  // What the market looked like at the latest full check (why it passed or was bought).
  let market: Record<string, unknown> | null = null;
  const lastFeatures = sql.get<{ features: string | null }>('SELECT features FROM screenings WHERE mint = ? ORDER BY at DESC LIMIT 1', mint);
  try {
    const f = lastFeatures?.features ? (JSON.parse(lastFeatures.features) as Record<string, unknown>) : null;
    if (f) market = Object.fromEntries(['ageMin', 'chg5m', 'chg1h', 'buys1h', 'sells1h', 'vol1h', 'liq', 'mcap', 'holders', 'top10', 'rtLoss'].map((k) => [k, f[k] ?? null]));
  } catch { /* malformed: leave out */ }
  const outcome = sql.get<{ first_at: number; verdict: string; price0: number; p15: number | null; p60: number | null; p240: number | null;
    max_mult: number; min_mult: number; rugged: number; done: number; last_price: number | null }>(
    'SELECT first_at, verdict, price0, p15, p60, p240, max_mult, min_mult, rugged, done, last_price FROM outcomes WHERE mint = ?', mint) ?? null;
  const decisions = sql.all<{ at: number; strategy: string; action: string; conviction: number | null; rationale: string | null; data: string | null }>(
    'SELECT at, strategy, action, conviction, rationale, data FROM decisions WHERE mint = ? ORDER BY at DESC LIMIT 10', mint)
    .map(({ data, ...d }) => {
      let entriesClosed: string | undefined;
      try { entriesClosed = (JSON.parse(data ?? '{}') as { entriesClosed?: string }).entriesClosed; } catch { /* none */ }
      return { ...d, entriesClosed: entriesClosed ?? null };
    });
  const positions = sql.all<{ id: number; status: 'open' | 'closed'; opened_at: number; closed_at: number | null; cost_sol: number; realized_sol: number;
    pnl_sol: number | null; peak_multiple: number; last_multiple: number; exit_reason: string | null; strategy: string | null; conviction: number | null; symbol: string; data: string }>(
    'SELECT * FROM positions WHERE mode = ? AND mint = ? ORDER BY opened_at DESC LIMIT 5', mode, mint);
  const trades: TokenTrade[] = positions.map((p) => {
    const fills = sql.all<TokenTrade['fills'][number]>('SELECT side, at, sol, reason, route, signature FROM fills WHERE position_id = ? ORDER BY at', p.id);
    return {
      id: p.id, status: p.status, openedAt: p.opened_at, closedAt: p.closed_at, costSol: p.cost_sol, realizedSol: p.realized_sol, pnlSol: p.pnl_sol,
      peakMultiple: p.peak_multiple, lastMultiple: p.last_multiple, exitReason: p.exit_reason, strategy: p.strategy, conviction: p.conviction,
      entryReason: fills.find((f) => f.side === 'buy')?.reason ?? null, fills,
    };
  });
  let imageUrl: string | undefined;
  try { imageUrl = positions[0] ? (JSON.parse(positions[0].data) as { imageUrl?: string }).imageUrl : undefined; } catch { /* none */ }
  const symbol = positions[0]?.symbol ?? screenings.find((s) => s.symbol)?.symbol ?? null;
  return { mint, symbol, imageUrl, screenings, market, outcome, decisions, trades };
}
