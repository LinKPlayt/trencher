import { log } from '../logger.js';
import { KeyValue, type Sql } from '../store/sql.js';
import { generateVapidKeys, sendPush, type PushSubscriptionJson, type VapidKeys } from './webpush.js';

export interface PushMessage { title: string; body: string; tag?: string; url?: string; level?: 'trade' | 'warn' | 'critical' | 'info' }

const MAX_FAILURES = 10;

/**
 * Manages the app's push subscriptions. VAPID keys are generated on first use and kept in the database,
 * so there is nothing to configure: open the app on the iPhone, tap "Enable notifications", done.
 */
export class PushHub {
  private kv: KeyValue;
  private keys?: VapidKeys;

  constructor(private sql: Sql, private fetchFn?: typeof fetch) { this.kv = new KeyValue(sql); }

  async vapid(): Promise<VapidKeys> {
    if (this.keys) return this.keys;
    let k = this.kv.get<VapidKeys>('push.vapid');
    if (!k) { k = await generateVapidKeys(); this.kv.set('push.vapid', k); log.info('push: generated VAPID keys'); }
    return (this.keys = k);
  }

  get count(): number { return this.sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM push_subs')?.n ?? 0; }

  subscribe(sub: PushSubscriptionJson, label: string | undefined, origin: string, now = Date.now()) {
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('invalid subscription');
    if (!sub.endpoint.startsWith('https://')) throw new Error('push endpoint must be https');
    this.sql.run(`INSERT INTO push_subs (endpoint, p256dh, auth, label, created_at) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, failures = 0`,
      sub.endpoint, sub.keys.p256dh, sub.keys.auth, label?.slice(0, 60) ?? null, now);
    // The VAPID "sub" claim: the app's own origin (Apple requires a mailto: or https: subject).
    this.kv.set('push.subject', origin);
  }

  unsubscribe(endpoint: string) { this.sql.run('DELETE FROM push_subs WHERE endpoint = ?', endpoint); }

  /** Sends to every subscription; prunes dead ones. Returns how many were delivered. */
  async send(msg: PushMessage): Promise<number> {
    const subs = this.sql.all<{ endpoint: string; p256dh: string; auth: string; failures: number }>('SELECT endpoint, p256dh, auth, failures FROM push_subs');
    if (subs.length === 0) return 0;
    const keys = await this.vapid();
    const subject = this.kv.get<string>('push.subject') ?? 'https://trencher.invalid';
    let delivered = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        const r = await sendPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, msg, keys, subject,
          { urgency: msg.level === 'critical' ? 'high' : 'normal', fetchFn: this.fetchFn });
        if (r.ok) { delivered++; this.sql.run('UPDATE push_subs SET last_ok_at = ?, failures = 0 WHERE endpoint = ?', Date.now(), s.endpoint); }
        else if (r.gone || s.failures + 1 >= MAX_FAILURES) this.unsubscribe(s.endpoint);
        else this.sql.run('UPDATE push_subs SET failures = failures + 1 WHERE endpoint = ?', s.endpoint);
        if (!r.ok) log.debug('push delivery failed', { status: r.status, host: new URL(s.endpoint).host });
      } catch (err) {
        log.debug('push error', { err: String(err) });
      }
    }));
    return delivered;
  }
}
