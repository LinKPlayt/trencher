import type { DatabaseSync } from '../store/db.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Launch timestamps kept in memory (the DB keeps HISTORY_DAYS). */
const MEMORY_WINDOW_MS = 2 * DAY;
const HISTORY_DAYS = 30;

export type LaunchSourceKind = 'observed' | 'rugcheck';

export interface RugEvent {
  mint: string;
  creator?: string;
  ruggedAt: number;
  platform?: string;
  timeToRugMinutes?: number;
  liquidityPulledUsd?: number;
  /** RugCheck's flag: this creator has rugged many tokens. */
  manyRugged: boolean;
  source: 'rugcheck-feed' | 'rugcheck-report';
}

export interface CreatorProfile {
  creator: string;
  /** Launches in the last 24h, observed live or learned from RugCheck. */
  launches24h: number;
  /** All launches we know of (up to HISTORY_DAYS). */
  knownLaunches: number;
  /** Confirmed rugs by this creator. */
  rugs: number;
  manyRugged: boolean;
  lastRugAt?: number;
}

interface RugTally { count: number; many: boolean; last: number; mints: Set<string> }

/**
 * Creator reputation: launch frequency + confirmed rug history.
 * In-memory for hot-path lookups, write-through to SQLite so it survives restarts.
 */
export class CreatorRegistry {
  private launches = new Map<string, Map<string, number>>();
  private rugsByCreator = new Map<string, RugTally>();
  private ruggedMints = new Map<string, RugEvent>();
  private observedSince: number;
  private stmts?: {
    insLaunch: ReturnType<DatabaseSync['prepare']>;
    insRug: ReturnType<DatabaseSync['prepare']>;
    countLaunches: ReturnType<DatabaseSync['prepare']>;
  };

  constructor(private db?: DatabaseSync, now = Date.now()) {
    this.observedSince = now;
    if (!db) return;
    this.stmts = {
      insLaunch: db.prepare('INSERT OR IGNORE INTO creator_launches (creator, mint, launched_at, source) VALUES (?, ?, ?, ?)'),
      insRug: db.prepare(`INSERT INTO rugs (mint, creator, rugged_at, platform, time_to_rug_min, liquidity_pulled_usd, many_rugged, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mint) DO UPDATE SET many_rugged = MAX(many_rugged, excluded.many_rugged), creator = COALESCE(rugs.creator, excluded.creator)`),
      countLaunches: db.prepare('SELECT COUNT(*) AS n FROM creator_launches WHERE creator = ?'),
    };
    this.load(now);
  }

  private load(now: number) {
    const db = this.db!;
    const rows = db.prepare('SELECT creator, mint, launched_at FROM creator_launches WHERE launched_at >= ?')
      .all(now - MEMORY_WINDOW_MS) as { creator: string; mint: string; launched_at: number }[];
    for (const r of rows) this.addLaunchMem(r.creator, r.mint, r.launched_at);

    const first = db.prepare("SELECT MIN(launched_at) AS t FROM creator_launches WHERE source = 'observed'").get() as { t: number | null };
    if (first.t) this.observedSince = Math.min(this.observedSince, first.t);

    const rugs = db.prepare('SELECT * FROM rugs').all() as {
      mint: string; creator: string | null; rugged_at: number; platform: string | null; time_to_rug_min: number | null;
      liquidity_pulled_usd: number | null; many_rugged: number; source: RugEvent['source'];
    }[];
    for (const r of rugs) {
      this.addRugMem({
        mint: r.mint, creator: r.creator ?? undefined, ruggedAt: r.rugged_at, platform: r.platform ?? undefined,
        timeToRugMinutes: r.time_to_rug_min ?? undefined, liquidityPulledUsd: r.liquidity_pulled_usd ?? undefined,
        manyRugged: r.many_rugged === 1, source: r.source,
      });
    }
  }

  // ---------- launches ----------

  recordLaunch(creator: string, mint: string, at: number, source: LaunchSourceKind = 'observed') {
    this.addLaunchMem(creator, mint, at);
    this.stmts?.insLaunch.run(creator, mint, Math.round(at), source);
  }

  /** Merge a creator's token list from a RugCheck report (`creatorTokens`). */
  recordHistory(creator: string, tokens: { mint: string; createdAt: string | number }[]) {
    const write = () => {
      for (const t of tokens) {
        const at = typeof t.createdAt === 'number' ? t.createdAt : Date.parse(t.createdAt);
        if (!t.mint || !Number.isFinite(at)) continue;
        this.recordLaunch(creator, t.mint, at, 'rugcheck');
      }
    };
    if (this.db) { this.db.exec('BEGIN'); try { write(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
    else write();
  }

  private addLaunchMem(creator: string, mint: string, at: number) {
    let m = this.launches.get(creator);
    if (!m) { m = new Map(); this.launches.set(creator, m); }
    if (!m.has(mint)) m.set(mint, at);
  }

  launchesLast24h(creator: string, now = Date.now()): number {
    const m = this.launches.get(creator);
    if (!m) return 0;
    let n = 0;
    for (const at of m.values()) if (now - at < DAY && at <= now + 60_000) n++;
    return n;
  }

  // ---------- rugs ----------

  recordRug(r: RugEvent) {
    const isNew = !this.ruggedMints.has(r.mint);
    this.addRugMem(r);
    this.stmts?.insRug.run(r.mint, r.creator ?? null, Math.round(r.ruggedAt), r.platform ?? null,
      r.timeToRugMinutes ?? null, r.liquidityPulledUsd ?? null, r.manyRugged ? 1 : 0, r.source);
    return isNew;
  }

  private addRugMem(r: RugEvent) {
    const prev = this.ruggedMints.get(r.mint);
    this.ruggedMints.set(r.mint, prev ? { ...prev, manyRugged: prev.manyRugged || r.manyRugged, creator: prev.creator ?? r.creator } : r);
    const creator = r.creator ?? prev?.creator;
    if (!creator) return;
    let t = this.rugsByCreator.get(creator);
    if (!t) { t = { count: 0, many: false, last: 0, mints: new Set() }; this.rugsByCreator.set(creator, t); }
    if (!t.mints.has(r.mint)) { t.mints.add(r.mint); t.count++; }
    t.many ||= r.manyRugged;
    t.last = Math.max(t.last, r.ruggedAt);
  }

  isRugged(mint: string): RugEvent | undefined {
    return this.ruggedMints.get(mint);
  }

  // ---------- queries ----------

  profile(creator: string, now = Date.now()): CreatorProfile {
    const rug = this.rugsByCreator.get(creator);
    const known = this.stmts
      ? (this.stmts.countLaunches.get(creator) as { n: number }).n
      : this.launches.get(creator)?.size ?? 0;
    return {
      creator,
      launches24h: this.launchesLast24h(creator, now),
      knownLaunches: known,
      rugs: rug?.count ?? 0,
      manyRugged: rug?.many ?? false,
      lastRugAt: rug?.last || undefined,
    };
  }

  /** How much of the last 24h we have observed live (counts are a lower bound until 24h). */
  observedHours(now = Date.now()) {
    return Math.min(24, (now - this.observedSince) / HOUR);
  }

  prune(now = Date.now()) {
    for (const [c, m] of this.launches) {
      for (const [mint, at] of m) if (now - at > MEMORY_WINDOW_MS) m.delete(mint);
      if (m.size === 0) this.launches.delete(c);
    }
    this.db?.prepare('DELETE FROM creator_launches WHERE launched_at < ?').run(now - HISTORY_DAYS * DAY);
  }

  get size() { return this.launches.size; }
  get rugCount() { return this.ruggedMints.size; }
}
