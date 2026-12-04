import type { DatabaseSync } from '../store/db.js';

const DAY = 24 * 3_600_000;

/**
 * Remembers which wallets bought early into which creators' launches.
 * A wallet that early-buys tokens from many unrelated creators is a generic sniper bot,
 * not the dev's bundle - it is excluded from bundle metrics (it still counts as a holder).
 */
export class SniperRegistry {
  private byWallet = new Map<string, Map<string, number>>(); // wallet -> creator -> last at
  private ins?: ReturnType<DatabaseSync['prepare']>;

  constructor(private db?: DatabaseSync, private genericAfterCreators = 5, now = Date.now()) {
    if (!db) return;
    this.ins = db.prepare('INSERT OR IGNORE INTO early_buys (wallet, mint, creator, at) VALUES (?, ?, ?, ?)');
    const rows = db.prepare('SELECT wallet, creator, at FROM early_buys WHERE at >= ?').all(now - DAY) as { wallet: string; creator: string | null; at: number }[];
    for (const r of rows) this.mem(r.wallet, r.creator ?? `?${r.wallet}`, r.at);
  }

  private mem(wallet: string, creator: string, at: number) {
    let m = this.byWallet.get(wallet);
    if (!m) { m = new Map(); this.byWallet.set(wallet, m); }
    m.set(creator, Math.max(m.get(creator) ?? 0, at));
  }

  record(wallet: string, mint: string, creator: string | undefined, at: number) {
    this.mem(wallet, creator ?? `?${mint}`, at);
    this.ins?.run(wallet, mint, creator ?? null, Math.round(at));
  }

  /** Distinct creators this wallet early-bought in the last 24h. */
  creatorsSniped(wallet: string, now = Date.now()): number {
    const m = this.byWallet.get(wallet);
    if (!m) return 0;
    let n = 0;
    for (const at of m.values()) if (now - at < DAY) n++;
    return n;
  }

  isGenericBot(wallet: string, now = Date.now()) {
    return this.creatorsSniped(wallet, now) >= this.genericAfterCreators;
  }

  prune(now = Date.now()) {
    for (const [w, m] of this.byWallet) {
      for (const [c, at] of m) if (now - at > DAY) m.delete(c);
      if (m.size === 0) this.byWallet.delete(w);
    }
    this.db?.prepare('DELETE FROM early_buys WHERE at < ?').run(now - 2 * DAY);
  }

  get size() { return this.byWallet.size; }
}
