type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type { Level as LogLevel };
let current: Level = ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.LOG_LEVEL as Level) || 'info';
export const setLogLevel = (l: Level) => (current = l);

export interface LogRecord { at: number; level: Level; msg: string; meta?: Record<string, unknown> }
type Sink = (r: LogRecord) => void;
const sinks: Sink[] = [];
/** Extra log destinations (e.g. the dashboard's recent-log ring buffer). Returns an unsubscribe function. */
export function addLogSink(s: Sink) { sinks.push(s); return () => { const i = sinks.indexOf(s); if (i >= 0) sinks.splice(i, 1); }; }

function emit(level: Level, msg: string, meta?: Record<string, unknown>) {
  if (order[level] < order[current]) return;
  for (const s of sinks) { try { s({ at: Date.now(), level, msg, meta }); } catch { /* never let a sink break logging */ } }
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  const out = meta && Object.keys(meta).length ? `${line} ${JSON.stringify(meta)}` : line;
  (level === 'error' || level === 'warn' ? console.error : console.log)(out);
}

export const log = {
  debug: (m: string, meta?: Record<string, unknown>) => emit('debug', m, meta),
  info: (m: string, meta?: Record<string, unknown>) => emit('info', m, meta),
  warn: (m: string, meta?: Record<string, unknown>) => emit('warn', m, meta),
  error: (m: string, meta?: Record<string, unknown>) => emit('error', m, meta),
};
