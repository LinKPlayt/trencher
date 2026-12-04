import type { Config } from './config.js';
import { bestMarket, getPairsBatch } from './data/dexscreener.js';
import type { JupiterClient } from './data/jupiter.js';
import type { BundleAnalyzer } from './bundles/analysis.js';
import type { DiscoveryHub } from './discovery/hub.js';
import type { WatchEntry } from './discovery/watchlist.js';
import { withCreatorIntel } from './discovery/launchInfo.js';
import type { Executor } from './execution/executor.js';
import { log } from './logger.js';
import type { Portfolio } from './portfolio/portfolio.js';
import type { RiskManager } from './risk/riskManager.js';
import { failures } from './safety/index.js';
import { preScreen, screenToken, type ScreenResult } from './safety/screener.js';
import type { Strategy } from './strategy/strategy.js';
import type { LaunchInfo, TokenSnapshot } from './types.js';

export interface EngineDeps {
  cfg: Config;
  jup: JupiterClient;
  executor: Executor;
  portfolio: Portfolio;
  risk: RiskManager;
  strategy: Strategy;
  hub: DiscoveryHub;
  bundles?: BundleAnalyzer;
}

/** After exiting a position, don't re-buy the same token for this long. */
const REENTRY_COOLDOWN_MS = 6 * 60 * 60_000;
/** Max watchlist entries pre-screened per tick (one batched DexScreener call per 30). */
const PRESCREEN_PER_TICK = 30;
const STATUS_EVERY_TICKS = 20;

export class Engine {
  private running = false;
  private ticks = 0;
  /** Mints with a sell in progress - prevents a tick and a rug alert selling the same position twice. */
  private selling = new Set<string>();

  constructor(private d: EngineDeps) {
    d.hub.onRug((r) => {
      if (!this.d.portfolio.holds(r.mint)) return;
      log.warn(`RUG ALERT on held token ${r.mint} - emergency exit`, { creator: r.creator, liquidityPulledUsd: r.liquidityPulledUsd });
      void this.exit(r.mint, 'rug detected (RugCheck feed)');
    });
  }

  async run(): Promise<void> {
    this.running = true;
    this.d.hub.start();
    const stop = () => {
      if (!this.running) { log.warn('forced exit'); process.exit(1); }
      log.info('stopping after current tick... (Ctrl+C again to force)');
      this.running = false;
      this.d.hub.flush();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // SQLite writes are synchronous, so this final save works even on an abrupt exit.
    process.once('exit', () => this.d.hub.flush());

    while (this.running) {
      const started = Date.now();
      try { await this.tick(); } catch (err) { log.error('tick failed', { err: String(err) }); }
      const wait = this.d.cfg.engine.loopIntervalSeconds * 1000 - (Date.now() - started);
      if (this.running && wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    this.d.hub.stop();
  }

  async tick(): Promise<void> {
    this.ticks++;
    await this.manageOpenPositions();
    if (this.ticks % STATUS_EVERY_TICKS === 1) this.logStatus();

    const gate = this.d.risk.canOpen(this.d.portfolio);
    if (!gate.ok) {
      log.debug(`not opening new positions: ${gate.reason}`, this.summary());
      return;
    }

    const candidates = await this.findCandidates();
    if (candidates.length === 0) return;
    const slots = this.d.cfg.risk.maxOpenPositions - this.d.portfolio.positions.length;
    const picks = await this.d.strategy.pickEntries(candidates, slots);

    for (const pick of picks) {
      if (!this.d.risk.canOpen(this.d.portfolio).ok) break;
      await this.enter(pick.mint, pick.symbol, `${this.d.strategy.name}: ${pick.rationale}`);
    }
    log.info('tick done', { passed: candidates.length, entered: picks.length, ...this.summary() });
  }

  launchInfo(e: WatchEntry): LaunchInfo {
    return withCreatorIntel(
      { platform: e.platform, creator: e.creator, launchedAt: e.launchedAt, graduatedAt: e.graduatedAt, devBuySol: e.devBuySol },
      e.mint,
      this.d.hub.creators,
    );
  }

  /**
   * 1. Take due watchlist entries.
   * 2. One batched DexScreener call -> stage-1 pre-screen (liquidity, age, launch context). No per-token API calls.
   * 3. Full RugCheck + Jupiter screening only for survivors, capped per tick to respect rate limits.
   */
  private async findCandidates(): Promise<ScreenResult[]> {
    const { watchlist } = this.d.hub;
    const due = watchlist.due(Date.now(), PRESCREEN_PER_TICK).filter((e) => !this.d.portfolio.holds(e.mint));
    if (due.length === 0) return [];

    const pairs = await getPairsBatch(due.map((e) => e.mint));
    const survivors: { entry: WatchEntry; pre: ReturnType<typeof bestMarket>; launch: LaunchInfo }[] = [];
    for (const entry of due) {
      const pre = bestMarket(entry.mint, pairs.get(entry.mint) ?? []);
      const launch = this.launchInfo(entry);
      const snap: TokenSnapshot = { mint: entry.mint, symbol: pre.symbol ?? entry.symbol ?? '?', name: pre.name ?? '?', market: pre.market, launch, fetchedAt: Date.now() };
      const v = preScreen(snap, this.d.cfg);
      if (v.safe) survivors.push({ entry, pre, launch });
      else {
        const state = watchlist.recordCheck(entry.mint, failures(v));
        log.debug(`wait ${snap.symbol}: ${entry.lastReason}`, { mint: entry.mint, state });
      }
    }

    const passed: ScreenResult[] = [];
    for (const { entry, pre, launch } of survivors.slice(0, this.d.cfg.discovery.maxScreensPerTick)) {
      const r = await screenToken(entry.mint, this.d.cfg, this.d.jup, {
        prefetched: pre, launch, creators: this.d.hub.creators,
        bundles: this.d.bundles, early: entry.early, devWallets: entry.devWallets,
      });
      if (!entry.creator && r.snapshot.launch?.creator) entry.creator = r.snapshot.launch.creator;
      watchlist.recordCheck(entry.mint, failures(r.verdict));
      if (r.verdict.safe) {
        log.info(`PASS ${r.snapshot.symbol}`, { mint: entry.mint, score: r.verdict.score, graduated: !!entry.graduatedAt, sources: entry.sources });
        passed.push(r);
      } else {
        const level = r.stoppedAt === 'bundle' ? 'info' : 'debug';
        log[level](`reject ${r.snapshot.symbol} @${r.stoppedAt}: ${entry.lastReason}`, { mint: entry.mint, state: entry.state });
      }
    }
    return passed;
  }

  private async enter(mint: string, symbol: string, why: string) {
    const size = this.d.risk.positionSize();
    try {
      const fill = await this.d.executor.buy(mint, size);
      this.d.portfolio.open({ mint, symbol, tokenAmountRaw: fill.tokenAmountRaw.toString(), entrySol: fill.solSpent, openedAt: Date.now() });
      this.d.hub.watchlist.drop(mint, 'bought');
      log.info(`BUY ${symbol} ${fill.solSpent.toFixed(4)} SOL`, { mint, route: fill.route, why });
    } catch (err) {
      log.warn(`buy failed ${symbol}`, { mint, err: String(err) });
    }
  }

  private async manageOpenPositions() {
    for (const p of [...this.d.portfolio.positions]) {
      if (this.selling.has(p.mint)) continue;
      try {
        if (this.d.hub.creators.isRugged(p.mint)) { await this.exit(p.mint, 'rug detected (RugCheck feed)'); continue; }
        const value = await this.d.executor.valueOf(p.mint, BigInt(p.tokenAmountRaw));
        this.d.portfolio.mark(p.mint, value);
        const reason = this.d.risk.exitReason(p, value);
        if (reason) await this.exit(p.mint, reason);
      } catch (err) {
        // A failing sell quote on a held token is itself a red flag - surface it loudly.
        log.warn(`could not value ${p.symbol}`, { mint: p.mint, err: String(err) });
      }
    }
  }

  private async exit(mint: string, reason: string) {
    const p = this.d.portfolio.positions.find((x) => x.mint === mint);
    if (!p || this.selling.has(mint)) return;
    this.selling.add(mint);
    try {
      const fill = await this.d.executor.sell(mint, BigInt(p.tokenAmountRaw));
      const t = this.d.portfolio.close(mint, fill.solReceived, reason);
      // Rugged tokens stay dropped forever; others may be re-screened after a cooldown.
      if (!this.d.hub.creators.isRugged(mint)) this.d.hub.watchlist.requeue(mint, Date.now() + REENTRY_COOLDOWN_MS);
      log.info(`SELL ${p.symbol} ${reason}`, { pnlSol: +t.pnlSol.toFixed(4), pnlPct: +t.pnlPct.toFixed(1) });
    } catch (err) {
      log.warn(`sell failed ${p.symbol} (${reason})`, { mint, err: String(err) });
    } finally {
      this.selling.delete(mint);
    }
  }

  private logStatus() {
    const s = this.d.hub.stats();
    const src = Object.fromEntries(Object.entries(s.sources).map(([k, v]) => [k, `${v.connected ? 'up' : 'DOWN'} ${v.events}ev ${v.firstSightings}first`]));
    const rug = s.rugFeed ? `${s.rugFeed.connected ? 'up' : 'DOWN'} ${s.rugFeed.events}ev` : 'off';
    log.info('status', { ...this.summary(), launches: s.launches, graduations: s.graduations, rugsKnown: s.rugsKnown, watch: s.watchlist, sources: src, rugFeed: rug });
  }

  private summary() {
    const pf = this.d.portfolio;
    return {
      cash: +pf.cashSol.toFixed(4),
      equity: +pf.equitySol().toFixed(4),
      open: pf.positions.length,
      pnlToday: +pf.realisedPnlToday().toFixed(4),
    };
  }
}
