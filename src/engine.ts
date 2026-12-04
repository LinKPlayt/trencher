import type { Config } from './config.js';
import { bestMarket, getPairsBatch } from './data/dexscreener.js';
import type { JupiterClient } from './data/jupiter.js';
import type { DiscoveryHub } from './discovery/hub.js';
import type { WatchEntry } from './discovery/watchlist.js';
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
}

/** After exiting a position, don't re-buy the same token for this long. */
const REENTRY_COOLDOWN_MS = 6 * 60 * 60_000;
/** Max watchlist entries pre-screened per tick (one batched DexScreener call per 30). */
const PRESCREEN_PER_TICK = 30;
const STATUS_EVERY_TICKS = 20;

export class Engine {
  private running = false;
  private ticks = 0;

  constructor(private d: EngineDeps) {}

  async run(): Promise<void> {
    this.running = true;
    this.d.hub.start();
    const stop = () => { log.info('stopping after current tick...'); this.running = false; };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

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
    return {
      platform: e.platform,
      creator: e.creator,
      launchedAt: e.launchedAt,
      graduatedAt: e.graduatedAt,
      devBuySol: e.devBuySol,
      creatorLaunches24h: e.creator ? this.d.hub.creators.launchesLast24h(e.creator) : undefined,
    };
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
      const r = await screenToken(entry.mint, this.d.cfg, this.d.jup, { prefetched: pre, launch });
      watchlist.recordCheck(entry.mint, failures(r.verdict));
      if (r.verdict.safe) {
        log.info(`PASS ${r.snapshot.symbol}`, { mint: entry.mint, score: r.verdict.score, graduated: !!entry.graduatedAt, sources: entry.sources });
        passed.push(r);
      } else {
        log.debug(`reject ${r.snapshot.symbol} @${r.stoppedAt}: ${entry.lastReason}`, { mint: entry.mint, state: entry.state });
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
      try {
        const value = await this.d.executor.valueOf(p.mint, BigInt(p.tokenAmountRaw));
        this.d.portfolio.mark(p.mint, value);
        const reason = this.d.risk.exitReason(p, value);
        if (!reason) continue;
        const fill = await this.d.executor.sell(p.mint, BigInt(p.tokenAmountRaw));
        const t = this.d.portfolio.close(p.mint, fill.solReceived, reason);
        this.d.hub.watchlist.requeue(p.mint, Date.now() + REENTRY_COOLDOWN_MS);
        log.info(`SELL ${p.symbol} ${reason}`, { pnlSol: +t.pnlSol.toFixed(4), pnlPct: +t.pnlPct.toFixed(1) });
      } catch (err) {
        // A failing sell quote on a held token is itself a red flag - surface it loudly.
        log.warn(`could not value/sell ${p.symbol}`, { mint: p.mint, err: String(err) });
      }
    }
  }

  private logStatus() {
    const s = this.d.hub.stats();
    const src = Object.fromEntries(Object.entries(s.sources).map(([k, v]) => [k, `${v.connected ? 'up' : 'DOWN'} ${v.events}ev ${v.firstSightings}first`]));
    log.info('status', { ...this.summary(), launches: s.launches, graduations: s.graduations, watch: s.watchlist, sources: src });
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
