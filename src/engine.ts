import type { AlertLevel } from './alerts.js';
import type { Config } from './config.js';
import type { Controls } from './control/controls.js';
import { bestMarket, getPairsBatch, type DsPair } from './data/dexscreener.js';
import type { JupiterClient } from './data/jupiter.js';
import type { BundleAnalyzer } from './bundles/analysis.js';
import type { EarlyBlockReconstructor } from './bundles/earlyBlocks.js';
import type { DiscoveryHub } from './discovery/hub.js';
import type { WatchEntry } from './discovery/watchlist.js';
import { withCreatorIntel } from './discovery/launchInfo.js';
import type { Executor } from './execution/executor.js';
import type { SolPrice } from './data/solPrice.js';
import type { History } from './journal/history.js';
import type { DailyRecap } from './journal/recap.js';
import type { Journal, OutcomeTracker } from './journal/journal.js';
import { log } from './logger.js';
import type { ClosedTrade, Portfolio, Position } from './portfolio/portfolio.js';
import type { MarketRegime, Regime } from './risk/regime.js';
import { fractionOf, type RiskManager } from './risk/riskManager.js';
import { failures } from './safety/index.js';
import { preScreen, screenToken, type ScreenResult } from './safety/screener.js';
import { GRADUATION_STRATEGY, type GraduationPlay } from './strategy/graduation.js';
import type { Decision, Strategy } from './strategy/strategy.js';
import type { LaunchInfo, TokenSnapshot } from './types.js';
import type { UsageMeter } from './usage.js';

export interface EngineDeps {
  cfg: Config;
  jup: JupiterClient;
  executor: Executor;
  portfolio: Portfolio;
  risk: RiskManager;
  strategy: Strategy;
  hub: DiscoveryHub;
  bundles?: BundleAnalyzer;
  journal?: Journal;
  outcomes?: OutcomeTracker;
  controls?: Controls;
  /** Rebuilds early trades over RPC for launches the live chain stream didn't see. */
  earlyBlocks?: EarlyBlockReconstructor;
  /** Live mode: sync cash and holdings with the chain (run on the first tick, then periodically). */
  reconcile?: () => Promise<void>;
  /** Batched market data (injectable for tests). */
  fetchPairs?: (mints: string[]) => Promise<Map<string, DsPair[]>>;
  /** Last-moment on-chain check before a buy; returns reasons to refuse (empty = OK). Throwing also refuses. */
  preBuyCheck?: (mint: string) => Promise<string[]>;
  /** Push notifications (trades, rug exits, gate closing). */
  /** `mint`, when the alert is about one token: tapping the notification opens that token in the app. */
  alert?: (level: AlertLevel, text: string, mint?: string) => void;
  /** Equity curve and position price paths for the app. */
  history?: History;
  solPrice?: SolPrice;
  /** Market-regime gate (SOL crash / cold launch market). */
  regime?: MarketRegime;
  /** Once-a-day summary notification. */
  recap?: DailyRecap;
  /** Outbound-request budget per run (Cloudflare Workers Free allows 50). Absent = unlimited. */
  usage?: UsageMeter;
  /** Near-graduation curve trades, next to the main strategy (strategy/graduation.ts). Exits run even while it is off. */
  graduation?: GraduationPlay;
  /** Live mode: the executor refuses any buy above this (LIVE_MAX_TRADE_SOL), so entries are sized to fit under it. */
  maxTradeSol?: number;
}

/** After exiting a position, don't re-buy the same token for this long. */
const REENTRY_COOLDOWN_MS = 6 * 60 * 60_000;
/** Max watchlist entries pre-screened per tick (one batched DexScreener call per 30). */
const PRESCREEN_PER_TICK = 30;
/**
 * A pool past the minimum age whose liquidity is below this share of MIN_LIQUIDITY_USD is dropped for good. Research on
 * 2,368 pump.fun graduations (docs/RESEARCH.md): the median token is at 0.2x its graduation price after 90 minutes and
 * 0.06x after a day; a pool that has drained this far does not come back, so re-checking it only wastes slots.
 */
const DEAD_POOL_LIQUIDITY_SHARE = 0.25;
const STATUS_EVERY_TICKS = 20;
const OUTCOMES_EVERY_TICKS = 4;
const RECONCILE_EVERY_TICKS = 20;
/** Sell everything instead of leaving a position smaller than this (SOL). */
const DUST_SOL = 0.003;
/** After this many consecutive failed valuations with no pool left, write the position off. */
const WRITE_OFF_AFTER_FAILURES = 20;
/** With a pool still present, try a market sell after this many failed valuations in a row (then every 10th). */
const NO_PRICE_SELL_AFTER = 30;
/** A tick running longer than this is treated as hung (a request that never returned): the next one may start. */
const STUCK_TICK_MS = 5 * 60_000;
/** Requests kept back each run for buying (pre-buy check + quote) after screening. */
const ENTRY_RESERVE = 6;
/** No events from any discovery source for this long: the bot is finding nothing to trade. */
const DISCOVERY_QUIET_MS = 20 * 60_000;
/** Rug feed disconnected for this long: held positions lose their instant rug exits. */
const RUG_FEED_DOWN_MS = 10 * 60_000;

export interface EngineStatus {
  mode: string;
  strategy: string;
  ticks: number;
  /** Quick position-only checks between full cycles (while holding). */
  positionChecks: number;
  lastTickAt?: number;
  lastTickMs?: number;
  cash: number;
  equity: number;
  exposure: number;
  open: number;
  pnlToday: number;
  controls?: ReturnType<Controls['state']>;
  gate: { ok: boolean; reason: string };
  /** Buys refused by the last-moment on-chain check. */
  preBuyBlocked: number;
  /** Ticks that hung and were replaced. */
  stuckTicks: number;
  regime?: Regime;
  solUsd: number | null;
}

export class Engine {
  private ticks = 0;
  private ticking = false;
  private tickStartedAt = 0;
  private tickGen = 0;
  private stuckTicks = 0;
  private lastTickAt?: number;
  private lastTickMs?: number;
  /** Mints with a sell in progress - prevents a tick and a rug alert selling the same position twice. */
  private selling = new Set<string>();
  /** Mints whose emergency sell failure was already pushed (one alert per position, not one per retry). */
  private sellFailAlerted = new Set<string>();
  private fetchPairs: (mints: string[]) => Promise<Map<string, DsPair[]>>;
  private lastGateReason = '';
  private lastRegime: Regime['state'] = 'normal';
  private preBuyBlocked = 0;
  private lastFullAt = 0;
  private positionChecks = 0;
  /** Learned outbound requests per full screening (self-calibrating; starts cautious). */
  private screenCost = 15;
  private readonly createdAt = Date.now();
  /** Data-feed outages: when each went down, and which were already announced. */
  private feedDownSince = new Map<string, number>();
  private feedAlerted = new Set<string>();

  constructor(private d: EngineDeps) {
    this.fetchPairs = d.fetchPairs ?? getPairsBatch;
    d.hub.onRug((r) => {
      this.d.journal?.markRugged(r.mint);
      if (!this.d.portfolio.holds(r.mint)) return;
      log.warn(`RUG ALERT on held token ${r.mint} - emergency exit`, { creator: r.creator, liquidityPulledUsd: r.liquidityPulledUsd });
      this.alert('critical', `Rug alert on held token ${this.d.portfolio.get(r.mint)?.symbol ?? r.mint} - emergency exit`, r.mint);
      void this.exit(r.mint, 1, 'rug detected (RugCheck feed)');
    });
  }

  start() { this.d.hub.start(); }
  /** Swap the decision maker at runtime (app setting). Filters and the risk manager are unaffected. */
  setStrategy(s: Strategy) { this.d.strategy = s; }
  stop() { this.d.hub.stop(); }

  /** One engine cycle. Safe to call from a loop (Node) or an alarm (Durable Object); overlapping calls are skipped. */
  async tick(): Promise<void> {
    const started = Date.now();
    if (this.ticking) {
      if (started - this.tickStartedAt < STUCK_TICK_MS) { log.debug('previous tick still running - skipped'); return; }
      this.stuckTicks++;
      log.error(`tick hung for ${Math.round((started - this.tickStartedAt) / 60_000)} min - starting a new one`);
      this.alert('critical', 'Engine tick hung for 5+ minutes (a data source stopped answering). Started a fresh tick.');
    }
    const gen = ++this.tickGen;
    this.ticking = true;
    this.tickStartedAt = started;
    try {
      await this.tickInner();
    } finally {
      // A hung tick that finally returns must not clear the flag for the tick that replaced it.
      if (gen === this.tickGen) {
        this.ticking = false;
        this.lastTickAt = started;
        this.lastTickMs = Date.now() - started;
      }
    }
  }

  /** True when it is time for a full cycle; in between, only open positions are checked (fast position loop). */
  private fullDue(now: number) {
    return now - this.lastFullAt >= this.d.cfg.engine.loopIntervalSeconds * 1000 - 1500;
  }

  /** How long until the next cycle should run: sooner while holding positions, so stops react faster. */
  nextDelayMs(): number {
    const full = this.d.cfg.engine.loopIntervalSeconds * 1000;
    const fast = this.d.cfg.engine.positionCheckSeconds * 1000;
    return this.d.portfolio.positions.length > 0 && fast > 0 ? Math.min(full, fast) : full;
  }

  private async tickInner() {
    const now = Date.now();
    if (!this.fullDue(now) && this.d.portfolio.positions.length > 0) {
      this.positionChecks++;
      await this.manageOpenPositions();
      this.recordEquity();
      return;
    }
    this.lastFullAt = now;
    this.ticks++;
    if (this.d.reconcile && this.ticks % RECONCILE_EVERY_TICKS === 1) {
      try { await this.d.reconcile(); } catch (err) { log.warn('reconcile failed', { err: String(err) }); }
    }
    await this.d.solPrice?.refresh();
    await this.manageOpenPositions();
    this.recordEquity();
    try { this.d.recap?.maybeSend(); } catch (err) { log.debug('recap failed', { err: String(err) }); }
    this.watchFeeds(now);
    if (this.ticks % OUTCOMES_EVERY_TICKS === 1 && this.budgetOk(3 + ENTRY_RESERVE)) {
      await this.d.outcomes?.run();
      if (this.ticks % (OUTCOMES_EVERY_TICKS * 50) === 1) {
        try { this.d.history?.prune(); this.d.journal?.prune(); } catch (err) { log.warn('prune failed', { err: String(err) }); }
      }
    }
    if (this.ticks % STATUS_EVERY_TICKS === 1) this.logStatus();

    const gate = this.d.risk.canOpen(this.d.portfolio);
    this.watchGate(gate);
    const regime = this.d.regime?.current();
    if (regime) this.watchRegime(regime);
    // The kill switch stops everything. Otherwise keep screening even while entries are closed (cooldown,
    // pause, full slots, risk-off): the journal, the Scanned view and the self-learning model keep getting data.
    if (this.d.controls?.state().killed) return;
    // Time-sensitive and cheap (2 requests): before the main strategy's screening uses up the run's budget.
    if (this.d.graduation?.cfg.enabled) await this.runGraduation(regime);

    // With entries closed, screening only feeds the journal and the learner: check fewer tokens per cycle.
    const learningOnly = !gate.ok || regime?.state === 'risk-off';
    const candidates = await this.findCandidates(learningOnly ? Math.min(2, this.d.cfg.discovery.maxScreensPerTick) : undefined);
    const closedReason = !gate.ok ? gate.reason : regime?.state === 'risk-off' ? `market risk-off (${regime.reasons.join('; ')})` : undefined;
    if (closedReason) {
      // Ask the strategy anyway and journal what it would have done (no requests, no orders): the Strategy lab
      // judges its picks against what it passed over, and a fully invested bot would otherwise leave most passes unjudged.
      if (candidates.length) await this.decide(candidates, closedReason);
      log.debug(`not opening new positions: ${closedReason}`, { screened: candidates.length, ...this.summary() });
      return;
    }
    if (candidates.length === 0) return;
    const pf = this.d.portfolio;
    const decisions = await this.decide(candidates);
    const buys = decisions.filter((x) => x.action === 'buy').sort((a, b) => b.conviction - a.conviction);
    const byMint = new Map(candidates.map((c) => [c.snapshot.mint, c]));

    let entered = 0;
    for (const pick of buys) {
      const g = this.d.risk.canOpen(pf);
      if (!g.ok) { log.info(`skip ${pick.symbol}: ${g.reason}`); break; }
      const size = this.capSize(this.d.risk.positionSize(pf, pick.conviction) * (regime?.sizeMult ?? 1));
      if (size < 0.005) break;
      if (!this.budgetOk(ENTRY_RESERVE)) break;
      if (await this.enter(pick, size, byMint.get(pick.mint))) entered++;
    }
    log.info('tick done', { passed: candidates.length, buys: buys.length, entered, ...this.summary() });
  }

  /**
   * The graduation play's entries: tokens whose curve just crossed the entry level. Every signal is journaled, bought
   * or not, so the app can show what the play saw. Entries follow its own limits (RiskManager.canOpenSide).
   */
  private async runGraduation(regime?: Regime) {
    const g = this.d.graduation!;
    if (!this.budgetOk(2 + ENTRY_RESERVE)) return;
    const pf = this.d.portfolio;
    const known = (mint: string) => pf.holds(mint) || pf.reentryBlock(mint, REENTRY_COOLDOWN_MS) !== undefined;
    const picks = await g.scan(Date.now(), this.d.solPrice?.usd ?? undefined, known);
    if (g.lastError) log.debug('graduation scan failed', { err: g.lastError });
    for (const { token: t, rationale } of picks) {
      g.markActed(t.mint);
      const lim = { strategy: GRADUATION_STRATEGY, maxOpen: g.cfg.maxOpen, maxEntriesPerDay: g.cfg.maxEntriesPerDay, sizeSol: g.cfg.positionSol };
      const gate = this.d.risk.canOpenSide(pf, lim);
      const blocked = pf.holds(t.mint) ? 'already held'
        : pf.reentryBlock(t.mint, REENTRY_COOLDOWN_MS) ? 'traded before'
        : !gate.ok ? gate.reason
        : regime?.state === 'risk-off' ? `market risk-off (${regime.reasons.join('; ')})`
        : !this.budgetOk(ENTRY_RESERVE) ? 'request budget for this run used up'
        : undefined;
      const data = { curvePct: +t.progressPct.toFixed(2), launchedAt: t.createdAt, mcapUsd: t.mcapUsd, holders: t.holders,
        volume5mUsd: t.volume5mUsd !== undefined ? Math.round(t.volume5mUsd) : undefined, ...(blocked ? { entriesClosed: blocked } : {}) };
      this.d.journal?.recordDecision({ mint: t.mint, symbol: t.symbol, strategy: GRADUATION_STRATEGY, action: blocked ? 'skip' : 'buy',
        conviction: 0.5, sizeSol: blocked ? undefined : g.cfg.positionSol, rationale, data });
      if (blocked) { log.info(`graduation signal ${t.symbol} not bought: ${blocked}`, { mint: t.mint, curvePct: data.curvePct }); continue; }
      // Fixed size, as tested: the regime's "caution" halving reads the main strategy's screened tokens, not curves.
      const size = this.capSize(g.cfg.positionSol);
      await this.enter({ mint: t.mint, symbol: t.symbol, action: 'buy', conviction: 0.5, rationale }, size, undefined, {
        strategy: GRADUATION_STRATEGY, state: { entryCurvePct: t.progressPct, entryVolume5mUsd: data.volume5mUsd, imageUrl: t.imageUrl },
      });
    }
  }

  /** Entry size in SOL, capped by the live per-trade limit (a bigger buy would only be refused by the executor). */
  private capSize(sol: number): number {
    return +Math.min(sol, this.d.maxTradeSol ?? Infinity).toFixed(4);
  }

  /** `entriesClosed`: entries are closed, so the decisions are only journaled (marked with the reason), never acted on. */
  private async decide(candidates: ScreenResult[], entriesClosed?: string): Promise<Decision[]> {
    const pf = this.d.portfolio;
    let decisions: Decision[];
    try {
      decisions = await this.d.strategy.decide(candidates, {
        slots: this.d.cfg.risk.maxOpenPositions - pf.positions.length,
        now: Date.now(),
        recentTrades: pf.closedTrades(10).map((t) => ({ symbol: t.symbol, pnlPct: +t.pnlPct.toFixed(1), reason: t.reason })),
      });
    } catch (err) {
      log.warn(`strategy ${this.d.strategy.name} failed - no entries this tick`, { err: String(err) });
      return [];
    }
    for (const x of decisions) {
      this.d.journal?.recordDecision({ mint: x.mint, symbol: x.symbol, strategy: this.d.strategy.name, action: x.action,
        conviction: x.conviction, rationale: x.rationale, data: entriesClosed ? { ...x.data, entriesClosed } : x.data });
    }
    return decisions;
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
   * 3. Full RugCheck + bundle + Jupiter screening only for survivors, capped per tick to respect rate limits.
   */
  private async findCandidates(maxScreens = this.d.cfg.discovery.maxScreensPerTick): Promise<ScreenResult[]> {
    const { watchlist } = this.d.hub;
    const due = watchlist.due(Date.now(), PRESCREEN_PER_TICK).filter((e) => {
      if (this.d.portfolio.holds(e.mint)) return false;
      // The watchlist forgets (eviction, restarts); the trade history doesn't. A token rediscovered after being sold
      // at a loss must not be screened (16 requests) and bought again.
      const blocked = this.d.portfolio.reentryBlock(e.mint, REENTRY_COOLDOWN_MS);
      if (blocked === 'sold at a loss before') { watchlist.drop(e.mint, blocked); return false; }
      if (blocked) { watchlist.deferUntil(e.mint, Date.now() + 30 * 60_000, blocked); return false; }
      return true;
    });
    if (due.length === 0 || !this.budgetOk(1 + ENTRY_RESERVE)) return [];

    const pairs = await this.fetchPairs(due.map((e) => e.mint));
    const survivors: { entry: WatchEntry; pre: ReturnType<typeof bestMarket>; launch: LaunchInfo }[] = [];
    for (const entry of due) {
      const pre = bestMarket(entry.mint, pairs.get(entry.mint) ?? []);
      const launch = this.launchInfo(entry);
      const snap: TokenSnapshot = { mint: entry.mint, symbol: pre.symbol ?? entry.symbol ?? '?', name: pre.name ?? '?', market: pre.market, launch, fetchedAt: Date.now() };
      const v = preScreen(snap, this.d.cfg);
      if (v.safe) { survivors.push({ entry, pre, launch }); continue; }
      // Only too young (MIN_TOKEN_AGE_MINUTES): come back exactly when it is old enough, without using up a check.
      const hard = v.results.filter((x) => !x.pass && x.severity === 'hard');
      const created = pre.market?.pairCreatedAt;
      const minAgeMs = this.d.cfg.safety.minTokenAgeMinutes * 60_000;
      if (hard.length === 1 && hard[0]!.id === 'token_age' && created && Date.now() - created < minAgeMs) {
        watchlist.deferUntil(entry.mint, created + minAgeMs + 30_000, `token_age: ${hard[0]!.reason}`);
        continue;
      }
      const liq = pre.market?.liquidityUsd;
      // DexScreener reports 0 when it doesn't know (often for bonding curves): only a measured, drained AMM pool counts.
      const drained = liq !== undefined && liq > 0 && liq < this.d.cfg.safety.minLiquidityUsd * DEAD_POOL_LIQUIDITY_SHARE && pre.market?.dexId !== 'pumpfun';
      if (drained && created && Date.now() - created >= minAgeMs) {
        watchlist.drop(entry.mint, `dead pool: liquidity $${Math.round(liq)}`);
        log.debug(`drop ${snap.symbol}: dead pool (liquidity $${Math.round(liq)})`, { mint: entry.mint });
        continue;
      }
      const state = watchlist.recordCheck(entry.mint, failures(v));
      log.debug(`wait ${snap.symbol}: ${entry.lastReason}`, { mint: entry.mint, state });
    }

    const passed: ScreenResult[] = [];
    for (const { entry, pre, launch } of survivors.slice(0, maxScreens)) {
      // Not enough request budget left for a full screening: the token stays due for the next run.
      // 1.5x the typical cost: an expensive screening started late must still end under Cloudflare's hard limit.
      if (!this.budgetOk(Math.ceil(this.screenCost * 1.5) + ENTRY_RESERVE)) break;
      const before = this.d.usage?.usedThisRun ?? 0;
      if (!entry.early && this.d.earlyBlocks) {
        const early = await this.d.earlyBlocks.reconstruct(entry);
        if (early) watchlist.setEarly(entry.mint, early);
      }
      const r = await screenToken(entry.mint, this.d.cfg, this.d.jup, {
        prefetched: pre, launch, creators: this.d.hub.creators,
        bundles: this.d.bundles, early: entry.early, devWallets: entry.devWallets,
      });
      if (this.d.usage) {
        const spent = this.d.usage.usedThisRun - before;
        // Typical cost, not the worst case: most tokens stop at the cheap early stages. The per-run budget keeps
        // headroom under Cloudflare's hard limit for the occasional expensive one.
        this.screenCost = Math.max(4, Math.round(this.screenCost * 0.75 + spent * 0.25));
      }
      if (!entry.creator && r.snapshot.launch?.creator) entry.creator = r.snapshot.launch.creator;
      watchlist.recordCheck(entry.mint, failures(r.verdict));
      if (r.stoppedAt !== 'error') this.d.journal?.recordScreening(r, entry.graduatedAt ? 'graduation' : entry.listedAt ? 'listing' : 'launch');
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

  /** Alerts when entries stop (kill switch, pause, daily loss limit, cooldown) and when they resume. */
  private watchGate(gate: { ok: boolean; reason: string }) {
    const key = gate.ok ? '' : gate.reason.replace(/[\d.]+/g, '#'); // ignore changing numbers (e.g. minutes left)
    if (key === this.lastGateReason) return;
    if (!gate.ok && !/max open positions|exposure|max entries/.test(gate.reason)) {
      this.alert(/kill/.test(gate.reason) ? 'critical' : 'warn', `New entries stopped: ${gate.reason}`);
    } else if (gate.ok && this.lastGateReason && !/max open positions|exposure|max entries/.test(this.lastGateReason)) {
      this.alert('warn', 'New entries resumed');
    }
    this.lastGateReason = key;
  }

  /** Alerts once when discovery goes quiet or the rug feed drops, and once when each recovers. */
  watchFeeds(now = Date.now()) {
    const s = this.d.hub.stats();
    const sources = Object.values(s.sources);
    if (sources.length) {
      // Events arriving is what matters (a source may be mid-reconnect); startup counts as an event, a grace period.
      const fresh = sources.some((x) => Math.max(x.lastEventAt ?? 0, this.createdAt) > now - DISCOVERY_QUIET_MS);
      // `fresh` already means "an event in the last 20 minutes": alert as soon as it is false.
      this.feedState('discovery', fresh, now, 0,
        'No new tokens from any discovery source for 20+ min: the bot is not finding anything to trade. It keeps reconnecting on its own.',
        'New-token discovery is working again.');
    }
    if (s.rugFeed) {
      this.feedState('rug', s.rugFeed.connected, now, RUG_FEED_DOWN_MS,
        `RugCheck rug feed down for 10+ min${this.d.portfolio.positions.length ? ': open positions rely on price checks and stops until it is back' : ''}. It keeps reconnecting on its own.`,
        'Rug feed reconnected.');
    }
  }

  private feedState(key: string, ok: boolean, now: number, after: number, downMsg: string, upMsg: string) {
    if (ok) {
      this.feedDownSince.delete(key);
      if (this.feedAlerted.delete(key)) { log.info(upMsg); this.alert('warn', upMsg); }
      return;
    }
    if (!this.feedDownSince.has(key)) this.feedDownSince.set(key, now);
    if (!this.feedAlerted.has(key) && now - this.feedDownSince.get(key)! >= after) {
      this.feedAlerted.add(key);
      log.warn(downMsg);
      this.alert('warn', downMsg);
    }
  }

  private watchRegime(r: Regime) {
    if (r.state === this.lastRegime) return;
    if (r.state === 'risk-off') this.alert('warn', `Market risk-off, entries paused: ${r.reasons.join('; ')}`);
    else if (this.lastRegime === 'risk-off') this.alert('warn', `Market back to ${r.state}, entries allowed${r.state === 'caution' ? ' at half size' : ''}`);
    log.info(`market regime ${this.lastRegime} -> ${r.state}`, { reasons: r.reasons });
    this.lastRegime = r.state;
  }

  private recordEquity(force = false) {
    const pf = this.d.portfolio;
    this.d.history?.recordEquity(pf.mode, { equitySol: pf.equitySol(), cashSol: pf.cashSol, exposureSol: pf.exposureSol(), solUsd: this.d.solPrice?.usd ?? null }, Date.now(), force);
  }

  /** True if n more outbound requests fit in this run's budget (always true without a meter). */
  private budgetOk(n: number): boolean {
    if (!this.d.usage || this.d.usage.canSpend(n)) return true;
    log.debug(`request budget: ${this.d.usage.usedThisRun}/${this.d.usage.budget} used, skipping optional work`);
    return false;
  }

  /** Learned outbound requests per full screening (for the app's usage panel). */
  get requestsPerScreening() { return this.screenCost; }

  private alert(level: AlertLevel, text: string, mint?: string) {
    try { this.d.alert?.(level, text, mint); } catch { /* alerts must never break trading */ }
  }

  private async enter(pick: Decision, size: number, screened?: ScreenResult, opts: { strategy?: string; state?: Partial<Position['state']> } = {}): Promise<boolean> {
    const { mint, symbol } = pick;
    if (this.d.preBuyCheck) {
      let problems: string[];
      try { problems = await this.d.preBuyCheck(mint); } catch (err) { problems = [`on-chain check failed: ${String(err)}`]; }
      if (problems.length) {
        this.preBuyBlocked++;
        log.warn(`pre-buy check blocked ${symbol}: ${problems.join('; ')}`, { mint });
        // A real on-chain trap is permanent; an RPC failure is not.
        if (!problems.every((x) => x.startsWith('on-chain check failed'))) this.d.hub.watchlist.drop(mint, `on-chain: ${problems[0]}`);
        return false;
      }
    }
    try {
      const fill = await this.d.executor.buy(mint, size);
      if (fill.tokenAmountRaw <= 0n) throw new Error('buy returned no tokens');
      const m = screened?.snapshot.market;
      this.d.portfolio.open({
        mint, symbol, tokensRaw: fill.tokenAmountRaw, costSol: fill.solSpent, strategy: opts.strategy ?? this.d.strategy.name,
        conviction: pick.conviction, route: fill.route, signature: fill.signature, reason: pick.rationale,
        state: { entryLiquidityUsd: m?.liquidityUsd, entryPriceUsd: m?.priceUsd, imageUrl: m?.imageUrl, ...opts.state },
      });
      this.d.hub.watchlist.drop(mint, 'bought');
      this.recordEquity(true);
      log.info(`BUY ${symbol} ${fill.solSpent.toFixed(4)} SOL`, { mint, conviction: +pick.conviction.toFixed(2), route: fill.route, sig: fill.signature, why: pick.rationale });
      this.alert('trade', `BUY ${symbol} ${fill.solSpent.toFixed(4)} SOL (conviction ${pick.conviction.toFixed(2)}) - ${pick.rationale.slice(0, 200)}`, mint);
      return true;
    } catch (err) {
      log.warn(`buy failed ${symbol}`, { mint, err: String(err) });
      return false;
    }
  }

  private async manageOpenPositions() {
    const pf = this.d.portfolio;
    const positions = [...pf.positions];
    if (positions.length === 0) return;

    // One batched call gives current liquidity for every position (LP-pull detection).
    let pairs = new Map<string, DsPair[]>();
    try { pairs = await this.fetchPairs(positions.map((p) => p.mint)); } catch (err) { log.debug('position market fetch failed', { err: String(err) }); }
    // Graduation plays: has the curve completed? One batched call; the migration feed also reports graduations.
    const g = this.d.graduation;
    const plays = g ? positions.filter((p) => p.strategy === GRADUATION_STRATEGY && !p.state.graduatedAt) : [];
    let curves = new Map<string, { graduatedAt?: number }>();
    if (g && plays.length) {
      try { curves = await g.status(plays.map((p) => p.mint)); } catch (err) { log.debug('curve status failed', { err: String(err) }); }
    }

    for (const p of positions) {
      if (this.selling.has(p.mint)) continue;
      const market = bestMarket(p.mint, pairs.get(p.mint) ?? []).market;
      if (market) pf.updateState(p.mint, { lastLiquidityUsd: market.liquidityUsd, lastPriceUsd: market.priceUsd }, { lazy: true });
      try {
        if (this.d.hub.creators.isRugged(p.mint)) {
          await this.exit(p.mint, 1, 'rug detected (RugCheck feed)');
          // Still held: the emergency sell failed (typically no route left). Count it like a failed valuation,
          // so a dead rugged position is eventually written off instead of being retried forever.
          if (pf.holds(p.mint) && !this.selling.has(p.mint)) await this.noteFailure(p, market, 'rug exit sell failed', true);
          continue;
        }
        const value = await this.d.executor.valueOf(p.mint, BigInt(p.tokensHeld));
        // A rug alert (or a manual sell) may have sold it while we were waiting for the quote.
        if (!pf.holds(p.mint) || this.selling.has(p.mint)) continue;
        if (p.state.valuationFailures) pf.updateState(p.mint, { valuationFailures: 0 });
        pf.mark(p.mint, value);
        const marked = pf.get(p.mint);
        if (marked) this.d.history?.recordMark(marked.id, marked.lastMultiple, value);
        if (g && p.strategy === GRADUATION_STRATEGY) {
          const graduatedAt = p.state.graduatedAt ?? curves.get(p.mint)?.graduatedAt ?? this.d.hub.watchlist.get(p.mint)?.graduatedAt;
          if (graduatedAt && !p.state.graduatedAt) pf.updateState(p.mint, { graduatedAt });
          const reason = this.d.risk.killSwitchEngaged() ? 'kill switch' : g.exitFor(p, marked?.lastMultiple ?? 1, graduatedAt);
          if (reason) await this.exit(p.mint, 1, reason);
          continue;
        }
        const action = this.d.risk.exitAction(pf.get(p.mint)!, value, { liquidityUsd: market?.liquidityUsd, priceUsd: market?.priceUsd });
        if (action) await this.exit(p.mint, action.fraction, action.reason, action.tpLevel);
      } catch (err) {
        if (!pf.holds(p.mint) || this.selling.has(p.mint)) continue;
        await this.noteFailure(p, market, String(err), false);
      }
    }
  }

  /**
   * A held token that can't be valued or sold. After WRITE_OFF_AFTER_FAILURES in a row it is written off when
   * there is no pool left, or when it is a confirmed rug (DexScreener can keep showing a drained pool for a while).
   */
  private async noteFailure(p: Position, market: { liquidityUsd: number } | undefined, err: string, rugged: boolean) {
    const pf = this.d.portfolio;
    const failuresNow = (pf.get(p.mint)?.state.valuationFailures ?? 0) + 1;
    pf.updateState(p.mint, { valuationFailures: failuresNow });
    log.warn(`could not ${rugged ? 'sell' : 'value'} ${p.symbol} (${failuresNow}x)`, { mint: p.mint, err: err.slice(0, 200) });
    if (failuresNow >= WRITE_OFF_AFTER_FAILURES && (rugged || !market || market.liquidityUsd < 100)) {
      const why = rugged ? 'rugged, no sell route' : 'no sell route and no pool';
      const t = pf.writeOff(p.mint, why);
      this.sellFailAlerted.delete(p.mint);
      log.error(`WRITE-OFF ${p.symbol}: ${why} for ${failuresNow} checks`, { pnlSol: +t.pnlSol.toFixed(4) });
      this.alert('critical', `WRITE-OFF ${p.symbol}: ${why} (${t.pnlSol.toFixed(4)} SOL)`, p.mint);
      return;
    }
    // No price but a pool is still there: the exits (stop, max hold) can't run blind forever. Once the position is
    // past its max hold, or has gone unpriced for a long time, try selling at whatever the market gives.
    if (!rugged && failuresNow % 10 === 0) {
      const ageMin = (Date.now() - p.openedAt) / 60_000;
      const maxHold = p.strategy === GRADUATION_STRATEGY && this.d.graduation ? this.d.graduation.cfg.maxMinutes : this.d.cfg.risk.maxHoldMinutes;
      if (ageMin >= maxHold || failuresNow >= NO_PRICE_SELL_AFTER) {
        const closed = await this.exit(p.mint, 1, `no price for ${failuresNow} checks: sold at market`);
        if (closed) log.warn(`sold ${p.symbol} blind after ${failuresNow} failed valuations`, { pnlSol: +closed.pnlSol.toFixed(4) });
      }
    }
  }

  /** Sells a fraction (1 = all) of a position. */
  async exit(mint: string, fraction: number, reason: string, tpLevel?: number): Promise<ClosedTrade | null> {
    const pf = this.d.portfolio;
    const p = pf.get(mint);
    if (!p || this.selling.has(mint)) return null;
    this.selling.add(mint);
    try {
      const held = BigInt(p.tokensHeld);
      let amount = fractionOf(held, fraction);
      // Don't leave dust behind: if what remains would be worth almost nothing, sell it all.
      if (amount < held && p.lastValueSol * (1 - fraction) < DUST_SOL) amount = held;
      const fill = await this.d.executor.sell(mint, amount);
      const closed = pf.sell(mint, amount, fill.solReceived, reason, { route: fill.route, signature: fill.signature });
      this.sellFailAlerted.delete(mint);
      if (closed) {
        // Only a token that made money may be bought again (after a cooldown). Rugged tokens, and tokens that hit a
        // stop or otherwise lost money, stay dropped: re-buying a loser is rarely a good bet.
        if (this.d.hub.creators.isRugged(mint)) { /* stays dropped */ }
        else if (closed.pnlSol < 0) this.d.hub.watchlist.drop(mint, 'sold at a loss');
        else this.d.hub.watchlist.requeue(mint, Date.now() + REENTRY_COOLDOWN_MS);
        this.recordEquity(true);
        log.info(`SELL ${p.symbol} ${reason}`, { pnlSol: +closed.pnlSol.toFixed(4), pnlPct: +closed.pnlPct.toFixed(1), sig: fill.signature });
        const sign = closed.pnlSol >= 0 ? '+' : '';
        this.alert(/rug|liquidity/.test(reason) ? 'warn' : 'trade', `SELL ${p.symbol}: ${reason} | ${sign}${closed.pnlSol.toFixed(4)} SOL (${sign}${closed.pnlPct.toFixed(1)}%)`, mint);
      } else {
        if (tpLevel) pf.updateState(mint, { tpFilled: tpLevel, breakeven: p.state.breakeven || this.d.cfg.risk.breakevenAfterTp });
        log.info(`SELL ${(fraction * 100).toFixed(0)}% ${p.symbol} ${reason}`, { solReceived: +fill.solReceived.toFixed(4), sig: fill.signature });
      }
      return closed;
    } catch (err) {
      log.warn(`sell failed ${p.symbol} (${reason})`, { mint, err: String(err) });
      // Critical alerts skip the hourly cap, and this sell is retried every few seconds: alert once per position.
      if (fraction === 1 && /rug|kill|liquidity/.test(reason) && !this.sellFailAlerted.has(mint)) {
        this.sellFailAlerted.add(mint);
        this.alert('critical', `Emergency sell FAILED for ${p.symbol} (${reason}): ${String(err).slice(0, 200)}. Retrying.`, mint);
      }
      return null;
    } finally {
      this.selling.delete(mint);
    }
  }

  /** Kill switch: exit everything now. */
  async exitAll(reason: string) {
    for (const p of [...this.d.portfolio.positions]) await this.exit(p.mint, 1, reason);
  }

  /** A sell of this token is in flight. */
  isSelling(mint: string): boolean { return this.selling.has(mint); }

  /** Writes an equity point now (after a balance change, so the chart starts from it). */
  snapshotEquity() { this.recordEquity(true); }

  positions(): readonly Position[] { return this.d.portfolio.positions; }

  status(): EngineStatus {
    return {
      mode: this.d.portfolio.mode,
      strategy: this.d.strategy.name,
      ticks: this.ticks,
      positionChecks: this.positionChecks,
      lastTickAt: this.lastTickAt,
      lastTickMs: this.lastTickMs,
      ...this.summary(),
      controls: this.d.controls?.state(),
      gate: this.d.risk.canOpen(this.d.portfolio),
      preBuyBlocked: this.preBuyBlocked,
      stuckTicks: this.stuckTicks,
      regime: this.d.regime?.current(),
      solUsd: this.d.solPrice?.usd ?? null,
    };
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
      exposure: +pf.exposureSol().toFixed(4),
      open: pf.positions.length,
      pnlToday: +pf.realisedPnlToday().toFixed(4),
    };
  }
}
