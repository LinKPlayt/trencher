import { log } from './logger.js';

/** info = scheduled summaries (daily recap): always delivered, never rate-limited away. */
export type AlertLevel = 'trade' | 'warn' | 'critical' | 'info';

export interface AlertConfig {
  /** Discord or Slack incoming-webhook URL (both accept this payload). */
  webhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  /** "all" = every trade; "important" = only warnings and critical events. */
  level: 'all' | 'important';
}

/** Extra delivery channel, e.g. Web Push to the iPhone app. */
export interface AlertSink {
  active: () => boolean;
  /** `url`: where tapping the notification goes (e.g. one token's details). */
  send: (level: AlertLevel, title: string, body: string, url?: string) => Promise<unknown>;
}

/**
 * Push notifications for an unattended bot: buys, sells, rug exits, write-offs and the entry gate closing
 * (kill switch, daily loss limit, losing-streak cooldown). Fire-and-forget, never throws into the engine.
 * Call flush() before a short-lived runtime (a Durable Object alarm) returns.
 */
export class Alerter {
  private pending = new Set<Promise<void>>();
  private sinks: AlertSink[] = [];
  private sentThisHour = 0;
  private hourStart = 0;

  constructor(private cfg: AlertConfig, private prefix = 'trencher', private maxPerHour = 60, private fetchFn: typeof fetch = (...a) => fetch(...a)) {}

  addSink(s: AlertSink) { this.sinks.push(s); }

  private get chatEnabled() { return !!(this.cfg.webhookUrl || (this.cfg.telegramBotToken && this.cfg.telegramChatId)); }
  get enabled() { return this.chatEnabled || this.sinks.some((s) => s.active()); }

  send(level: AlertLevel, text: string, customTitle?: string, url?: string) {
    if (!this.enabled) return;
    if (level === 'trade' && this.cfg.level === 'important') return;
    const now = Date.now();
    if (now - this.hourStart > 3_600_000) { this.hourStart = now; this.sentThisHour = 0; }
    if (++this.sentThisHour > this.maxPerHour && level !== 'critical' && level !== 'info') return;
    const icon = level === 'critical' ? '🛑' : level === 'warn' ? '⚠️' : level === 'info' ? '📊' : '•';
    const msg = `${icon} [${this.prefix}] ${customTitle ? `${customTitle}: ` : ''}${text}`.slice(0, 1900);
    const title = customTitle ?? (level === 'critical' ? 'Action needed' : level === 'warn' ? 'Heads up' : level === 'info' ? 'trencher' : 'Trade');
    const jobs: Promise<unknown>[] = [];
    if (this.chatEnabled) jobs.push(this.deliver(msg));
    for (const s of this.sinks) if (s.active()) jobs.push(s.send(level, title, text.slice(0, 300), url));
    const p = Promise.all(jobs).then(() => undefined).catch((err) => log.debug('alert delivery failed', { err: String(err) }));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  async flush() { await Promise.allSettled([...this.pending]); }

  private async deliver(msg: string) {
    const jobs: Promise<unknown>[] = [];
    const post = (url: string, body: unknown) => this.fetchFn(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); });
    // Discord reads "content", Slack reads "text"; each ignores the other field.
    if (this.cfg.webhookUrl) jobs.push(post(this.cfg.webhookUrl, { content: msg, text: msg }));
    if (this.cfg.telegramBotToken && this.cfg.telegramChatId) {
      jobs.push(post(`https://api.telegram.org/bot${this.cfg.telegramBotToken}/sendMessage`, { chat_id: this.cfg.telegramChatId, text: msg, disable_web_page_preview: true }));
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }
}
