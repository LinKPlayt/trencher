/**
 * Minimal local declarations of the Cloudflare Workers APIs we use, so this code typechecks with the
 * project's single tsconfig (full @cloudflare/workers-types conflicts with Node's types).
 */
export interface SqlCursor<T> extends Iterable<T> {
  toArray(): T[];
  /** Billed rows (read / written) so far for this statement. */
  readonly rowsRead: number;
  readonly rowsWritten: number;
}
export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}
export interface DurableObjectStorage {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}
export interface DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil(p: Promise<unknown>): void;
}
export interface DurableObjectStub { fetch(input: string | Request, init?: RequestInit): Promise<Response> }
export interface DurableObjectId { toString(): string }
export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}
export interface ExecutionContext { waitUntil(p: Promise<unknown>): void }
export interface ScheduledController { cron: string; scheduledTime: number }

/** A server-side WebSocket returned by fetch() with `Upgrade: websocket`. */
export interface CfWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', fn: (e: unknown) => void): void;
}

export interface Env {
  TRADER: DurableObjectNamespace;
  DASHBOARD_TOKEN?: string;
  [key: string]: unknown;
}
