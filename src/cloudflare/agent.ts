import { Alerter } from '../alerts.js';
import { createApp, type App } from '../app.js';
import { loadConfig } from '../config.js';
import { setWebSocketFactory } from '../discovery/ws.js';
import { buildReport } from '../journal/report.js';
import { parseMint, tokenInfo } from '../journal/tokenInfo.js';
import { addLogSink, log, type LogRecord } from '../logger.js';
import { KeyValue, migrate } from '../store/sql.js';
import { FREE_LIMITS, installCountingFetch, UsageMeter, type UsageDay } from '../usage.js';
import { DoSql } from './doSql.js';
import type { DurableObjectState, Env } from './types.js';
import { cfWebSocketFactory } from './websocket.js';
import { WalletVault } from '../wallet/vault.js';
import { saveAck, saveModeChoice, withAppSettings } from '../wallet/appSettings.js';

const LOG_BUFFER = 400;
/** The secret that seals keys saved in the app: a dedicated one if set, else the dashboard token. */
const vaultSecret = (env: Env) => (typeof env.WALLET_VAULT_KEY === 'string' && env.WALLET_VAULT_KEY ? env.WALLET_VAULT_KEY : env.DASHBOARD_TOKEN);
/** Typed in the app to switch real-money trading on. */
const GO_LIVE_WORDS = 'REAL MONEY';
const rangeMs = (r: string) => ({ '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, all: 3650 * 86_400_000 })[r] ?? 86_400_000;
const csvCell = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** Closed trades as CSV (for records and taxes). Times are UTC ISO-8601; amounts in SOL. */
const csv = (trades: { openedAt: number; closedAt: number; symbol: string; mint: string; costSol: number; proceedsSol: number; pnlSol: number; pnlPct: number; reason: string; strategy?: string }[], mode: string) => {
  const head = ['opened_utc', 'closed_utc', 'symbol', 'mint', 'cost_sol', 'proceeds_sol', 'pnl_sol', 'pnl_pct', 'exit_reason', 'strategy', 'mode'];
  const rows = [...trades].reverse().map((t) => [new Date(t.openedAt).toISOString(), new Date(t.closedAt).toISOString(), t.symbol, t.mint,
    t.costSol.toFixed(6), t.proceedsSol.toFixed(6), t.pnlSol.toFixed(6), t.pnlPct.toFixed(2), t.reason, t.strategy ?? '', mode]);
  return new Response([head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n', {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="trencher-trades-${mode}.csv"`, 'cache-control': 'no-store' },
  });
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

/**
 * One Durable Object runs the whole bot: its SQLite holds every table, an alarm drives the engine
 * every LOOP_INTERVAL_SECONDS, and the discovery WebSockets / rug feed live in its memory.
 * If the object is evicted, the next alarm (or the Worker's cron watchdog) rebuilds it from SQLite.
 */
export class TraderAgent {
  private app?: App;
  private startError?: string;
  private started = false;
  private logs: LogRecord[] = [];
  private sql: DoSql;
  /** Set when the cron watchdog found the engine not ticking; cleared (with an all-clear alert) on the next good tick. */
  private stallAlerted = false;
  private usage: UsageMeter;
  private usageSavedAt = 0;
  /** The engine tick in progress (a rebuild waits for it). */
  private ticking?: Promise<void>;
  private rebuilding?: Promise<void>;
  /** Why live mode chosen in the app last failed to start (it fell back to paper). */
  private liveError?: string;
  /** The wallet saved in the app can't be opened with the current server secret (checked at each start). */
  private vaultLocked = false;

  constructor(private ctx: DurableObjectState, private env: Env) {
    setWebSocketFactory(cfWebSocketFactory);
    addLogSink((r) => { this.logs.push(r); if (this.logs.length > LOG_BUFFER) this.logs.splice(0, this.logs.length - LOG_BUFFER); });
    this.sql = new DoSql(ctx.storage);
    // Count every outbound request and billed row (Cloudflare Free plan limits), from the start.
    this.usage = new UsageMeter(40);
    installCountingFetch(() => this.usage);
    this.sql.onRows = (r, w) => this.usage.rows(r, w);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(this.sql);
      try {
        const config = loadConfig(env);
        const saved = new KeyValue(this.sql).get<{ today?: UsageDay; previous?: UsageDay }>('usage');
        const restored = new UsageMeter(config.engine.subrequestBudget, Date.now, saved);
        restored.rows(this.usage.snapshot().today.rowsRead, this.usage.snapshot().today.rowsWritten);
        this.usage = restored;
        await this.build();
      } catch (err) {
        // Keep the object up so the dashboard can show what is wrong (e.g. missing live-mode secrets).
        this.startError = String(err);
        log.error('trader failed to initialise', { err: this.startError });
        try {
          const a = new Alerter(loadConfig(env).alerts);
          a.send('critical', `Trader failed to start: ${this.startError}`);
          await a.flush();
        } catch { /* config itself is invalid - nothing to alert with */ }
      }
    });
  }

  /**
   * Builds the app from the deployed config plus what was saved in the app (mode, acknowledgement, private RPC).
   * If live mode chosen in the app can't start (a locked wallet, the Free plan), it falls back to paper and says why:
   * a bot that doesn't start manages no positions at all.
   */
  private async build() {
    const env = this.env as Record<string, unknown>;
    const vault = new WalletVault(this.sql, vaultSecret(this.env));
    const make = async () => {
      const { env: merged, state } = await withAppSettings(env, this.sql, vault);
      const config = loadConfig(merged);
      return createApp(config, this.sql, { usage: this.usage, leanStorage: config.engine.cloudflarePlan === 'free', runtime: 'cloudflare', vault, appSettings: state });
    };
    this.startError = undefined;
    this.liveError = undefined;
    try {
      this.app = await make();
    } catch (err) {
      const { state } = await withAppSettings(env, this.sql, vault);
      if (state.modeChoice !== 'live') throw err;
      saveModeChoice(this.sql, env, 'paper');
      this.app = await make();
      const why = String(err instanceof Error ? err.message : err);
      this.liveError = why;
      log.error('live mode chosen in the app could not start; back in paper mode', { err: why });
      this.app.alerter.send('critical', `Live trading could not start, so the bot is back in paper mode: ${why}`);
    }
    this.vaultLocked = !!vault.meta() && await vault.unlock().then(() => false, () => true);
  }

  /** Rebuilds the app after a mode or RPC change, once the tick in progress has finished. */
  private async rebuild(reason: string) {
    if (this.rebuilding) return this.rebuilding;
    this.rebuilding = (async () => {
      await this.ticking?.catch(() => undefined);
      const old = this.app;
      this.app = undefined;
      this.started = false;
      old?.engine.stop();
      await old?.alerter.flush().catch(() => undefined);
      log.warn(`restarting the trader: ${reason}`);
      try { await this.build(); } catch (err) { this.startError = String(err); log.error('trader failed to restart', { err: this.startError }); }
      this.start();
    })().finally(() => { this.rebuilding = undefined; });
    return this.rebuilding;
  }

  private get intervalMs() { return (this.app?.config.engine.loopIntervalSeconds ?? 15) * 1000; }

  private start() {
    if (!this.app || this.started) return;
    this.started = true;
    this.app.engine.start();
    log.info('trader started', { mode: this.app.config.mode, strategy: this.app.strategy.name });
  }

  /** Makes sure the engine is running and an alarm is scheduled (called by the cron watchdog). */
  private async ensure() {
    this.start();
    const at = await this.ctx.storage.getAlarm();
    const alarmLost = at === null || at < Date.now() - 60_000;
    if (alarmLost) await this.ctx.storage.setAlarm(Date.now() + 1_000);
    // Stall watchdog: the engine was running but hasn't completed a tick for a while.
    const last = this.app?.engine.status().lastTickAt;
    const stalledMs = last ? Date.now() - last : 0;
    if (this.app && last && stalledMs > Math.max(5 * 60_000, 10 * this.intervalMs) && !this.stallAlerted) {
      this.stallAlerted = true;
      log.error('engine stalled', { minutes: Math.round(stalledMs / 60_000), alarmLost });
      this.app.alerter.send('critical', `Engine stalled: no completed tick for ${Math.round(stalledMs / 60_000)} min${alarmLost ? ' (loop restarted)' : ''}. Open positions are not being managed until it recovers.`);
      this.ctx.waitUntil(this.app.alerter.flush());
    }
  }

  /** Persists today's usage counters every few minutes (a write per tick would itself cost rows). */
  private saveUsage(force = false) {
    if (!force && Date.now() - this.usageSavedAt < 5 * 60_000) return;
    this.usageSavedAt = Date.now();
    const s = this.usage.snapshot();
    try { new KeyValue(this.sql).set('usage', { today: s.today, previous: s.previous }); } catch { /* best effort */ }
    this.warnIfNearFreeLimits();
  }

  /** On the Free plan, one push a day if today's pace would run past a daily limit (operations then fail until 00:00 UTC). */
  private warnIfNearFreeLimits() {
    const app = this.app;
    const p = this.usage.projected();
    if (!app || !p || app.config.engine.cloudflarePlan !== 'free') return;
    const over: string[] = [];
    if (p.rowsWritten > FREE_LIMITS.rowsWrittenPerDay * 0.85) over.push(`database writes (~${Math.round(p.rowsWritten / 1000)}k of 100k)`);
    if (p.requests > FREE_LIMITS.requestsPerDay * 0.85) over.push(`requests (~${Math.round(p.requests / 1000)}k of 100k)`);
    if (p.rowsRead > FREE_LIMITS.rowsReadPerDay * 0.85) over.push(`database reads (~${(p.rowsRead / 1e6).toFixed(1)}M of 5M)`);
    if (over.length === 0) return;
    const kv = new KeyValue(this.sql);
    const day = this.usage.snapshot().today.day;
    if (kv.get<string>('usage.warnedDay') === day) return;
    kv.set('usage.warnedDay', day);
    log.warn('on pace to exceed a Cloudflare Free plan limit', { over });
    app.alerter.send('warn', `Cloudflare Free plan: on pace to run past today's ${over.join(' and ')}. Raise LOOP_INTERVAL_SECONDS or lower MAX_SCREENS_PER_TICK; Workers Paid removes the limit.`);
  }

  private usageInfo(app: App) {
    const s = this.usage.snapshot();
    const t = s.today;
    return {
      plan: app.config.engine.cloudflarePlan, budgetPerRun: s.budget, limits: FREE_LIMITS,
      requestsPerScreening: app.engine.requestsPerScreening,
      today: t, previous: s.previous,
      topWrites: [...this.sql.writesBy].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([sql, rows]) => ({ sql, rows })),
      projected: this.usage.projected(),
    };
  }

  async alarm() {
    // Schedule the next run first, so a failing tick can never stop the loop.
    await this.ctx.storage.setAlarm(Date.now() + (this.app?.engine.nextDelayMs() ?? this.intervalMs));
    this.usage.beginRun();
    if (!this.app || this.rebuilding) return;
    this.start();
    const app = this.app;
    try {
      this.ticking = app.engine.tick();
      await this.ticking;
      if (this.stallAlerted) { this.stallAlerted = false; app.alerter.send('warn', 'Engine running again'); }
    } catch (err) {
      log.error('tick failed', { err: String(err) });
    } finally {
      this.ticking = undefined;
      app.discovery.hub.flush();
      await app.alerter.flush();
      this.saveUsage();
    }
  }

  private strategyInfo(app: App) {
    app.strategies.adaptive.maybeTrain();
    return {
      kind: app.strategy === app.strategies.adaptive ? 'adaptive' : 'momentum', name: app.strategy.name,
      adaptive: app.strategies.adaptive.status(),
    };
  }

  /** Everything the app's home screen needs, in one round trip (phones on cellular hate waterfalls). */
  private overview(app: App, range: string) {
    const positions = app.portfolio.positions;
    const marks = app.history.marksFor(positions.map((p) => p.id));
    return {
      engine: app.engine.status(),
      started: this.started,
      startError: this.startError,
      mode: app.config.mode,
      wallet: app.live?.address,
      positions: positions.map((p) => ({ ...p, marks: marks[p.id] ?? [] })),
      trades: app.portfolio.closedTrades(30),
      report: buildReport(this.sql, app.config.mode, Date.now(), 30 * 86_400_000),
      paperProof: app.paperProof(),
      graduation: app.graduationInfo(),
      equity: app.history.equity(app.config.mode, rangeMs(range), Date.now(), 300, app.portfolio.accountSince),
      discovery: app.discovery.hub.stats(),
      rpc: app.discovery.rpc.health(),
      usage: this.usageInfo(app),
      push: { subscriptions: app.push.count },
      // What was put in since the last reset: "since start" profit and the chart's baseline are measured against it.
      startingSol: app.config.mode === 'paper' ? app.portfolio.basisSol : null,
      account: app.account(),
      // Home banners: the wallet saved in the app isn't backed up yet, or can't be opened.
      walletNotice: ((m) => (m ? { unbacked: !m.backedUpAt, locked: this.vaultLocked } : undefined))(app.vault.meta()),
    };
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api/, '');
    const app = this.app;
    this.usage.apiRequest();
    if (path === '/ensure') { await this.ensure(); return json({ ok: true, startError: this.startError }); }
    if (!this.started && this.app) await this.ensure();
    if (!app) return json({ error: 'not initialised', startError: this.startError }, 503);

    if (req.method === 'GET') {
      const limit = Math.min(500, Number(url.searchParams.get('limit') ?? 50));
      switch (path) {
        case '/status': {
          const hub = app.discovery.hub.stats();
          return json({
            engine: app.engine.status(), discovery: hub, started: this.started, alarmAt: await this.ctx.storage.getAlarm(),
            rpc: app.discovery.rpc.health(),
            earlyBlocks: app.discovery.earlyBlocks ? { rebuilt: app.discovery.earlyBlocks.rebuilt, failed: app.discovery.earlyBlocks.failed } : undefined,
            config: {
              mode: app.config.mode, strategy: app.strategy.name, sources: app.config.discovery.sources,
              risk: app.config.risk, live: app.config.live, wallet: app.live?.address,
            },
          });
        }
        case '/positions': return json(app.portfolio.positions);
        case '/trades': return json(app.portfolio.closedTrades(limit));
        case '/report': return json(buildReport(this.sql, app.config.mode, Date.now(), Number(url.searchParams.get('days') ?? 30) * 86_400_000));
        case '/decisions': return json(this.sql.all('SELECT * FROM decisions ORDER BY at DESC LIMIT ?', limit));
        case '/screenings': return json(this.sql.all('SELECT id, mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, price_usd, liquidity_usd, reason FROM screenings ORDER BY at DESC LIMIT ?', limit));
        case '/strategy': return json(this.strategyInfo(app));
        case '/graduation': return json(app.graduationInfo());
        case '/usage': return json(this.usageInfo(app));
        case '/trades.csv': return csv(app.portfolio.closedTrades(10_000), app.config.mode);
        case '/logs': return json(this.logs.slice(-limit));
        case '/overview': return json(this.overview(app, url.searchParams.get('range') ?? '24h'));
        case '/equity': return json(app.history.equity(app.config.mode, rangeMs(url.searchParams.get('range') ?? '24h'), Date.now(), 300, app.portfolio.accountSince));
        case '/account': return json(app.account());
        case '/wallet': return json(await app.wallet(url.searchParams.get('refresh') === '1'));
        case '/marks': return json(app.history.marks(Number(url.searchParams.get('id'))));
        case '/settings': return json(app.overrides.list());
        case '/lab': return json(app.lab());
        case '/token': {
          const mint = parseMint(url.searchParams.get('mint') ?? '');
          if (!mint) return json({ error: 'not a Solana token address' }, 400);
          return json({ ...tokenInfo(this.sql, app.config.mode, mint), held: app.portfolio.holds(mint), rugged: !!app.discovery.hub.creators.isRugged(mint) });
        }
        case '/recap': return json({ ...app.recap.config(), preview: app.recap.build() });
        case '/push/key': return json({ publicKey: (await app.push.vapid()).publicKey, subscriptions: app.push.count });
      }
    }

    if (req.method === 'POST' && path.startsWith('/push/')) {
      const body = (await req.json().catch(() => ({}))) as { subscription?: unknown; label?: string; endpoint?: string };
      try {
        switch (path) {
          case '/push/subscribe': {
            const origin = req.headers.get('x-app-origin') ?? 'https://trencher.invalid';
            app.push.subscribe(body.subscription as never, body.label, origin);
            return json({ ok: true, subscriptions: app.push.count });
          }
          case '/push/unsubscribe': if (body.endpoint) app.push.unsubscribe(body.endpoint); return json({ ok: true, subscriptions: app.push.count });
          case '/push/test': {
            const delivered = await app.push.send({ title: 'trencher', body: 'Notifications are working. You will hear about trades and anything that needs you.', tag: 'test', url: '/' });
            return json({ ok: delivered > 0, delivered, subscriptions: app.push.count });
          }
        }
      } catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/check') {
      const body = (await req.json().catch(() => ({}))) as { mint?: string };
      const mint = parseMint(String(body.mint ?? ''));
      if (!mint) return json({ error: 'Paste a token address or a DexScreener / pump.fun link.' }, 400);
      try { return json(await app.checkToken(mint)); }
      catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/strategy') {
      const body = (await req.json().catch(() => ({}))) as { kind?: string };
      try { app.setStrategy(String(body.kind)); return json(this.strategyInfo(app)); }
      catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/graduation') {
      const body = (await req.json().catch(() => ({}))) as { enabled?: unknown };
      if (typeof body.enabled !== 'boolean') return json({ error: 'enabled must be true or false' }, 400);
      return json(app.setGraduation(body.enabled));
    }

    if (req.method === 'POST' && path === '/recap') {
      const body = (await req.json().catch(() => ({}))) as { enabled?: boolean; hourUtc?: number; send?: boolean };
      try {
        if (body.send) {
          const r = app.recap.build();
          app.alerter.send('info', r.body, r.title);
          await app.alerter.flush();
          return json({ ok: true, ...r });
        }
        const c = app.recap.setConfig({ ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), ...(body.hourUtc !== undefined ? { hourUtc: body.hourUtc } : {}) });
        return json({ ...c, preview: app.recap.build() });
      } catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/account') {
      const body = (await req.json().catch(() => ({}))) as { action?: string; sol?: unknown };
      const sol = body.sol === undefined || body.sol === null || body.sol === '' ? undefined : Number(body.sol);
      try {
        if (body.action === 'set') {
          if (sol === undefined) return json({ error: 'sol is required' }, 400);
          return json(app.setBalance(sol));
        }
        if (body.action === 'reset') return json(await app.resetAccount(sol));
        return json({ error: 'action must be set|reset' }, 400);
      } catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/wallet') {
      // Bodies here can hold a recovery phrase or private key: never log them or echo them back.
      const body = (await req.json().catch(() => ({}))) as {
        action?: string; address?: unknown; secret?: unknown; passphrase?: unknown; account?: unknown; to?: unknown; sol?: unknown; url?: unknown; confirm?: unknown;
      };
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      try {
        switch (body.action ?? 'watch') {
          case 'watch':
            if (body.address !== null && typeof body.address !== 'string') return json({ error: 'address must be a string, or null to stop watching' }, 400);
            return json(await app.watchWallet(body.address));
          case 'create': return json(await app.createWallet());
          case 'preview': return json(await app.previewImport(str(body.secret) ?? '', str(body.passphrase)));
          case 'import': return json(await app.importWallet(str(body.secret) ?? '', str(body.account), str(body.passphrase)));
          case 'reveal': return json(await app.revealWallet());
          case 'backed-up': return json(await app.confirmBackup());
          case 'remove': return json(await app.removeWallet(str(body.address) ?? ''));
          case 'reclaim': return json(await app.reclaimRent());
          case 'withdraw': {
            const sol = body.sol === 'max' ? 'max' : Number(body.sol);
            return json(await app.withdraw(str(body.to) ?? '', sol));
          }
          case 'rpc': {
            const r = await app.saveRpc(body.url === null ? null : str(body.url) ?? '');
            await this.rebuild(r.host ? `private RPC saved (${r.host})` : 'private RPC removed');
            return json({ ...r, wallet: await this.app?.wallet(true) });
          }
          case 'go-live': {
            if (app.config.mode === 'live') return json({ error: 'already trading live' }, 400);
            if (String(body.confirm ?? '').trim().toUpperCase() !== GO_LIVE_WORDS) return json({ error: `type ${GO_LIVE_WORDS} to confirm` }, 400);
            const blockers = await app.goLiveBlockers();
            if (blockers.length) return json({ error: `not ready for live trading: ${blockers.join('; ')}`, blockers }, 400);
            saveAck(this.sql, true);
            saveModeChoice(this.sql, this.env as Record<string, unknown>, 'live');
            await this.rebuild('live trading switched on in the app');
            const now = this.app;
            if (now?.config.mode !== 'live') return json({ error: `live trading could not start, so the bot stays in paper mode: ${this.liveError ?? this.startError ?? 'unknown error'}` }, 400);
            now.alerter.send('critical', `LIVE TRADING ON (switched on in the app): wallet ${now.live?.address}, at most ${now.config.live.maxTradeSol} SOL a trade.`);
            return json(await now.wallet(true));
          }
          case 'paper': {
            if (app.config.mode !== 'live') return json({ error: 'already in paper mode' }, 400);
            const n = app.portfolio.positions.length;
            if (n) return json({ error: `${n} live position${n === 1 ? ' is' : 's are'} open: sell ${n === 1 ? 'it' : 'them'} first (Kill sells everything), so nothing real is left unmanaged` }, 400);
            saveModeChoice(this.sql, this.env as Record<string, unknown>, 'paper');
            await this.rebuild('back to paper trading (switched in the app)');
            this.app?.alerter.send('warn', 'Live trading off: back to paper mode (switched in the app).');
            return json(await this.app?.wallet(true));
          }
          default: return json({ error: 'unknown wallet action' }, 400);
        }
      } catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/settings') {
      const body = (await req.json().catch(() => ({}))) as { changes?: Record<string, unknown>; reset?: boolean };
      try {
        if (!body.reset && (!body.changes || Object.keys(body.changes).length === 0)) return json({ error: 'nothing to change' }, 400);
        const list = body.reset ? app.overrides.reset() : app.overrides.update(body.changes ?? {});
        log.warn('settings changed from the app', { changes: body.reset ? 'reset to defaults' : body.changes });
        return json(list);
      } catch (err) { return json({ error: String(err instanceof Error ? err.message : err) }, 400); }
    }

    if (req.method === 'POST' && path === '/control') {
      const body = (await req.json().catch(() => ({}))) as { action?: string; reason?: string; mint?: string };
      const c = app.controls;
      switch (body.action) {
        case 'pause': c.pause(body.reason); break;
        case 'resume': c.resume(); break;
        case 'kill': {
          c.kill(body.reason);
          app.alerter.send('critical', `Kill switch engaged from dashboard (${body.reason ?? 'no reason'}) - exiting all positions`);
          this.ctx.waitUntil(app.engine.exitAll(`kill switch (${body.reason ?? 'dashboard'})`).finally(() => app.alerter.flush()));
          break;
        }
        case 'reset': c.reset(); break;
        case 'sell': {
          if (!body.mint || !app.portfolio.holds(body.mint)) return json({ error: 'not holding that mint' }, 400);
          const t = await app.engine.exit(body.mint, 1, 'manual sell (dashboard)');
          // exit() returns null when the sell failed (no route, swap failed) or one was already in progress.
          if (!t && app.portfolio.holds(body.mint)) return json({ error: 'Sell did not go through (no route or swap failed). The position is still open; try again.' }, 502);
          return json({ ok: true, trade: t });
        }
        default: return json({ error: 'action must be pause|resume|kill|reset|sell' }, 400);
      }
      log.warn(`control: ${body.action}`, { reason: body.reason });
      return json({ ok: true, controls: c.state() });
    }
    return json({ error: 'not found' }, 404);
  }
}
