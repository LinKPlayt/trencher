import type { Config } from '../config.js';
import { KeyValue, type Sql } from '../store/sql.js';

/** A setting the app may change at runtime. Bounds are hard: values outside them are rejected. */
export interface SettingSpec {
  key: string;
  label: string;
  help: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  integer?: boolean;
  get: (c: Config) => number;
  set: (c: Config, v: number) => void;
}

export const SETTINGS: SettingSpec[] = [
  { key: 'positionSizeSol', label: 'Position size', help: 'Base SOL per entry (scaled 0.5x to 1.5x by conviction).', unit: 'SOL', min: 0.01, max: 1, step: 0.01,
    get: (c) => c.risk.positionSizeSol, set: (c, v) => { c.risk.positionSizeSol = v; } },
  { key: 'maxOpenPositions', label: 'Max open positions', help: 'How many tokens can be held at once.', unit: '', min: 1, max: 10, step: 1, integer: true,
    get: (c) => c.risk.maxOpenPositions, set: (c, v) => { c.risk.maxOpenPositions = v; } },
  { key: 'maxExposureSol', label: 'Max exposure', help: 'Total SOL across all open positions.', unit: 'SOL', min: 0.01, max: 10, step: 0.01,
    get: (c) => c.risk.maxExposureSol, set: (c, v) => { c.risk.maxExposureSol = v; } },
  { key: 'maxDailyLossSol', label: 'Daily loss limit', help: 'Loss in a UTC day (closed trades plus open positions now below cost) that stops new entries.', unit: 'SOL', min: 0.01, max: 10, step: 0.01,
    get: (c) => c.risk.maxDailyLossSol, set: (c, v) => { c.risk.maxDailyLossSol = v; } },
  { key: 'maxEntriesPerDay', label: 'Max entries per day', help: 'Caps overtrading on busy days.', unit: '', min: 1, max: 50, step: 1, integer: true,
    get: (c) => c.risk.maxEntriesPerDay, set: (c, v) => { c.risk.maxEntriesPerDay = v; } },
  { key: 'stopLossPct', label: 'Stop loss', help: 'Exit when a position is down this much.', unit: '%', min: 5, max: 60, step: 1,
    get: (c) => c.risk.stopLossPct, set: (c, v) => { c.risk.stopLossPct = v; } },
  { key: 'trailingActivatePct', label: 'Trailing stop starts at', help: 'Gain at which the trailing stop arms (0 = off).', unit: '%', min: 0, max: 500, step: 5,
    get: (c) => c.risk.trailingActivatePct, set: (c, v) => { c.risk.trailingActivatePct = v; } },
  { key: 'trailingStopPct', label: 'Trailing stop distance', help: 'Exit on this drop from the peak once armed.', unit: '%', min: 5, max: 60, step: 1,
    get: (c) => c.risk.trailingStopPct, set: (c, v) => { c.risk.trailingStopPct = v; } },
  { key: 'maxHoldMinutes', label: 'Max hold time', help: 'Exit any position after this long.', unit: 'min', min: 5, max: 1440, step: 5, integer: true,
    get: (c) => c.risk.maxHoldMinutes, set: (c, v) => { c.risk.maxHoldMinutes = v; } },
  { key: 'liquidityDropExitPct', label: 'Liquidity-pull exit', help: 'Exit when pool liquidity falls this much since entry (0 = off).', unit: '%', min: 0, max: 90, step: 5,
    get: (c) => c.risk.liquidityDropExitPct, set: (c, v) => { c.risk.liquidityDropExitPct = v; } },
];

const KV_KEY = 'settings.overrides';

/**
 * Risk settings changed from the app. Stored in the database and re-applied on every start, on top of
 * wrangler.toml / .env. Only the whitelisted, bounded settings above can change; live hard caps still apply.
 */
export class Overrides {
  private kv: KeyValue;
  private defaults: Record<string, number>;

  constructor(sql: Sql, private config: Config) {
    this.kv = new KeyValue(sql);
    this.defaults = Object.fromEntries(SETTINGS.map((s) => [s.key, s.get(config)]));
    this.apply(this.stored());
  }

  private stored(): Record<string, number> { return this.kv.get<Record<string, number>>(KV_KEY) ?? {}; }

  private apply(values: Record<string, number>) {
    for (const s of SETTINGS) s.set(this.config, values[s.key] ?? this.defaults[s.key]!);
  }

  /** Current values, defaults and bounds, for the settings screen. */
  list() {
    const stored = this.stored();
    return SETTINGS.map(({ get, set: _set, ...s }) => ({ ...s, value: get(this.config), default: this.defaults[s.key]!, overridden: s.key in stored }));
  }

  /** Validates and saves. Throws with a readable message on any invalid value (nothing is saved then). */
  update(changes: Record<string, unknown>) {
    const next = { ...this.stored() };
    for (const [key, raw] of Object.entries(changes)) {
      const s = SETTINGS.find((x) => x.key === key);
      if (!s) throw new Error(`unknown setting ${key}`);
      if (raw === null) { delete next[key]; continue; } // null = back to default
      const v = Number(raw);
      if (!Number.isFinite(v) || v < s.min || v > s.max) throw new Error(`${s.label} must be between ${s.min} and ${s.max}`);
      if (s.integer && !Number.isInteger(v)) throw new Error(`${s.label} must be a whole number`);
      next[key] = v;
    }
    const exposure = next.maxExposureSol ?? this.defaults.maxExposureSol!;
    const size = next.positionSizeSol ?? this.defaults.positionSizeSol!;
    if (exposure < size * 0.5) throw new Error('Max exposure must allow at least one minimum-size position');
    this.kv.set(KV_KEY, next);
    this.apply(next);
    return this.list();
  }

  reset() { this.kv.delete(KV_KEY); this.apply({}); return this.list(); }
}
