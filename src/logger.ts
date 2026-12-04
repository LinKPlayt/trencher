type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let current: Level = (process.env.LOG_LEVEL as Level) || 'info';
export const setLogLevel = (l: Level) => (current = l);

function emit(level: Level, msg: string, meta?: Record<string, unknown>) {
  if (order[level] < order[current]) return;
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
