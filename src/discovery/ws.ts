import { log } from '../logger.js';

const STABLE_AFTER_MS = 60_000;

export interface ReconnectingWsOpts {
  url: string;
  name: string;
  /** Called on every (re)connect - send subscriptions here. */
  onOpen: (send: (msg: unknown) => void) => void;
  onMessage: (data: string) => void;
  /** Reconnect if nothing is received for this long (dead-socket detection). */
  staleAfterMs?: number;
  maxBackoffMs?: number;
}

/** WebSocket that reconnects with exponential backoff and detects silent stalls. Uses Node's global WebSocket. */
export class ReconnectingWs {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private connectedAt = 0;
  private lastMsgAt = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  connected = false;
  reconnects = 0;
  lastError?: string;

  constructor(private o: ReconnectingWsOpts) {}

  start() {
    this.stopped = false;
    this.connect();
    const stale = this.o.staleAfterMs ?? 60_000;
    this.watchdog = setInterval(() => {
      if (this.connected && Date.now() - this.lastMsgAt > stale) {
        log.warn(`${this.o.name}: no data for ${stale / 1000}s, reconnecting`);
        this.ws?.close();
      }
    }, Math.min(stale, 10_000));
    this.watchdog.unref();
  }

  stop() {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  private connect() {
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.connectedAt = Date.now();
      this.lastMsgAt = Date.now();
      log.info(`${this.o.name}: connected`);
      this.o.onOpen((m) => ws.send(JSON.stringify(m)));
    };
    ws.onmessage = (e) => {
      this.lastMsgAt = Date.now();
      try { this.o.onMessage(String(e.data)); } catch (err) { log.debug(`${this.o.name}: bad message`, { err: String(err) }); }
    };
    ws.onerror = (e) => { this.lastError = (e as ErrorEvent).message ?? 'socket error'; };
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      if (this.stopped) return;
      this.reconnects++;
      // Only a connection that stayed up a while counts as healthy; flapping ones keep backing off.
      if (was && Date.now() - this.connectedAt > STABLE_AFTER_MS) this.attempt = 0;
      const delay = Math.min(this.o.maxBackoffMs ?? 30_000, 1_000 * 2 ** this.attempt++);
      log.warn(`${this.o.name}: disconnected${was ? '' : ' (connect failed)'}, retry in ${delay / 1000}s`, { err: this.lastError });
      this.retryTimer = setTimeout(() => this.connect(), delay);
      this.retryTimer.unref();
    };
  }
}
