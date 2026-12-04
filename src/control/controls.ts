import { KeyValue, type Sql } from '../store/sql.js';

export interface ControlState {
  /** No new entries; open positions keep being managed normally. */
  paused: boolean;
  /** No new entries AND exit every open position. Stays on until reset. */
  killed: boolean;
  reason?: string;
  changedAt?: number;
}

const KEY = 'controls';

/**
 * Operator controls persisted in SQL, so the dashboard (Cloudflare), the CLI and the
 * kill-switch file (Node) all flip the same switch.
 */
export class Controls {
  private kv: KeyValue;
  constructor(sql: Sql) { this.kv = new KeyValue(sql); }

  state(): ControlState {
    return this.kv.get<ControlState>(KEY) ?? { paused: false, killed: false };
  }

  private set(s: ControlState) { this.kv.set(KEY, { ...s, changedAt: Date.now() }); }

  pause(reason = 'paused by operator') { this.set({ ...this.state(), paused: true, reason }); }
  resume() { const s = this.state(); this.set({ paused: false, killed: s.killed, reason: s.killed ? s.reason : undefined }); }
  kill(reason = 'kill switch') { this.set({ paused: true, killed: true, reason }); }
  /** Clears both pause and kill. */
  reset() { this.set({ paused: false, killed: false }); }
}
