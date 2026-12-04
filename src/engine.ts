import type { Config } from './config.js';
import { discoverNewSolanaTokens } from './data/dexscreener.js';
import type { JupiterClient } from './data/jupiter.js';
import type { Executor } from './execution/executor.js';
import { log } from './logger.js';
import type { Portfolio } from './portfolio/portfolio.js';
import type { RiskManager } from './risk/riskManager.js';
import { failures } from './safety/index.js';
import { screenToken, type ScreenResult } from './safety/screener.js';
import type { Strategy } from './strategy/strategy.js';

export interface EngineDeps {
  cfg: Config;
  jup: JupiterClient;
  executor: Executor;
  portfolio: Portfolio;
  risk: RiskManager;
  strategy: Strategy;
}

/** How long a rejected token is ignored before being re-screened. */
const REJECT_TTL_MS = 15 * 60_000;
/** After exiting a position, don't re-buy the same token for this long. */
const REENTRY_COOLDOWN_MS = 6 * 60 * 60_000;
const MAX_SCREENS_PER_TICK = 8;

export class Engine {
  /** mint -> timestamp after which it may be screened again */
  private ignoreUntil = new Map<string, number>();
  private running = false;

  constructor(private d: EngineDeps) {}

  async run(): Promise<void> {
    this.running = true;
    const stop = () => { log.info('stopping after current tick...'); this.running = false; };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    while (this.running) {
      const started = Date.now();
      try { await this.tick(); } catch (err) { log.error('tick failed', { err: String(err) }); }
      const wait = this.d.cfg.engine.loopIntervalSeconds * 1000 - (Date.now() - started);
      if (this.running && wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  }

  async tick(): Promise<void> {
    await this.manageOpenPositions();

    const gate = this.d.risk.canOpen(this.d.portfolio);
    if (!gate.ok) {
      log.info(`not opening new positions: ${gate.reason}`, this.summary());
      return;
    }

    const candidates = await this.findCandidates();
    const slots = this.d.cfg.risk.maxOpenPositions - this.d.portfolio.positions.length;
    const picks = await this.d.strategy.pickEntries(candidates, slots);

    for (const pick of picks) {
      if (!this.d.risk.canOpen(this.d.portfolio).ok) break;
      await this.enter(pick.mint, pick.symbol, `${this.d.strategy.name}: ${pick.rationale}`);
    }
    log.info('tick done', { passed: candidates.length, entered: picks.length, ...this.summary() });
  }

  private async findCandidates(): Promise<ScreenResult[]> {
    const now = Date.now();
    for (const [m, t] of this.ignoreUntil) if (now >= t) this.ignoreUntil.delete(m);

    const mints = (await discoverNewSolanaTokens())
      .filter((m) => !this.ignoreUntil.has(m) && !this.d.portfolio.holds(m))
      .slice(0, MAX_SCREENS_PER_TICK);

    const passed: ScreenResult[] = [];
    for (const mint of mints) {
      const r = await screenToken(mint, this.d.cfg, this.d.jup);
      if (r.verdict.safe) {
        log.info(`PASS ${r.snapshot.symbol}`, { mint, score: r.verdict.score });
        passed.push(r);
      } else {
        this.ignoreUntil.set(mint, now + REJECT_TTL_MS);
        const why = failures(r.verdict).filter((f) => f.severity === 'hard').map((f) => f.id);
        log.debug(`reject ${r.snapshot.symbol} @${r.stoppedAt}`, { mint, why });
      }
    }
    return passed;
  }

  private async enter(mint: string, symbol: string, why: string) {
    const size = this.d.risk.positionSize();
    try {
      const fill = await this.d.executor.buy(mint, size);
      this.d.portfolio.open({ mint, symbol, tokenAmountRaw: fill.tokenAmountRaw.toString(), entrySol: fill.solSpent, openedAt: Date.now() });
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
        this.ignoreUntil.set(p.mint, Date.now() + REENTRY_COOLDOWN_MS);
        log.info(`SELL ${p.symbol} ${reason}`, { pnlSol: +t.pnlSol.toFixed(4), pnlPct: +t.pnlPct.toFixed(1) });
      } catch (err) {
        // A failing sell quote on a held token is itself a red flag - surface it loudly.
        log.warn(`could not value/sell ${p.symbol}`, { mint: p.mint, err: String(err) });
      }
    }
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
