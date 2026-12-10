import type { Config } from '../config.js';
import { KeyValue, type Sql } from '../store/sql.js';

/** A setting the app may change at runtime. Bounds are hard: values outside them are rejected. */
export interface SettingSpec {
  key: string;
  /** Section on the settings screen. */
  group: 'Size and limits' | 'Exits' | 'Entries' | 'Graduation play';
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
  { key: 'positionSizeSol', group: 'Size and limits', label: 'Position size', help: 'Base SOL per entry (scaled 0.5x to 1.5x by conviction).', unit: 'SOL', min: 0.01, max: 1, step: 0.01,
    get: (c) => c.risk.positionSizeSol, set: (c, v) => { c.risk.positionSizeSol = v; } },
  { key: 'maxOpenPositions', group: 'Size and limits', label: 'Max open positions', help: 'How many tokens can be held at once.', unit: '', min: 1, max: 10, step: 1, integer: true,
    get: (c) => c.risk.maxOpenPositions, set: (c, v) => { c.risk.maxOpenPositions = v; } },
  { key: 'maxExposureSol', group: 'Size and limits', label: 'Max exposure', help: 'Total SOL across all open positions.', unit: 'SOL', min: 0.01, max: 10, step: 0.01,
    get: (c) => c.risk.maxExposureSol, set: (c, v) => { c.risk.maxExposureSol = v; } },
  { key: 'maxDailyLossSol', group: 'Size and limits', label: 'Daily loss limit', help: 'Loss in a UTC day (closed trades plus open positions now below cost) that stops new entries.', unit: 'SOL', min: 0.01, max: 10, step: 0.01,
    get: (c) => c.risk.maxDailyLossSol, set: (c, v) => { c.risk.maxDailyLossSol = v; } },
  { key: 'maxEntriesPerDay', group: 'Size and limits', label: 'Max entries per day', help: 'Caps overtrading on busy days.', unit: '', min: 1, max: 50, step: 1, integer: true,
    get: (c) => c.risk.maxEntriesPerDay, set: (c, v) => { c.risk.maxEntriesPerDay = v; } },
  { key: 'stopLossPct', group: 'Exits', label: 'Stop loss', help: 'Exit when a position is down this much.', unit: '%', min: 5, max: 60, step: 1,
    get: (c) => c.risk.stopLossPct, set: (c, v) => { c.risk.stopLossPct = v; } },
  { key: 'tp1GainPct', group: 'Exits', label: 'First take-profit at', help: 'Gain at which the first part of a position is sold.', unit: '%', min: 10, max: 1000, step: 5,
    get: (c) => c.risk.takeProfitLevels[0]?.gainPct ?? 0,
    set: (c, v) => {
      if (!(v > 0)) { c.risk.takeProfitLevels = []; return; }
      c.risk.takeProfitLevels[0] = { gainPct: v, sellFraction: c.risk.takeProfitLevels[0]?.sellFraction ?? 0.5 };
    } },
  { key: 'tp1SellPct', group: 'Exits', label: 'First take-profit sells', help: 'Share of the position sold at the first take-profit (100 = all of it).', unit: '%', min: 10, max: 100, step: 5,
    get: (c) => Math.round((c.risk.takeProfitLevels[0]?.sellFraction ?? 0.5) * 100),
    set: (c, v) => { const l = c.risk.takeProfitLevels[0]; if (l) l.sellFraction = v / 100; } },
  { key: 'tp2GainPct', group: 'Exits', label: 'Second take-profit at', help: 'Gain for the second sale (0 = no second level). Must be above the first.', unit: '%', min: 0, max: 2000, step: 10,
    get: (c) => c.risk.takeProfitLevels[1]?.gainPct ?? 0,
    set: (c, v) => {
      if (!(v > 0)) { c.risk.takeProfitLevels = c.risk.takeProfitLevels.slice(0, 1); return; }
      c.risk.takeProfitLevels[1] = { gainPct: v, sellFraction: c.risk.takeProfitLevels[1]?.sellFraction ?? 1 };
    } },
  { key: 'tp2SellPct', group: 'Exits', label: 'Second take-profit sells', help: 'Share of what is left that the second take-profit sells.', unit: '%', min: 10, max: 100, step: 5,
    get: (c) => Math.round((c.risk.takeProfitLevels[1]?.sellFraction ?? 1) * 100),
    set: (c, v) => { const l = c.risk.takeProfitLevels[1]; if (l) l.sellFraction = v / 100; } },
  { key: 'trailingActivatePct', group: 'Exits', label: 'Trailing stop starts at', help: 'Gain at which the trailing stop arms (0 = off).', unit: '%', min: 0, max: 500, step: 5,
    get: (c) => c.risk.trailingActivatePct, set: (c, v) => { c.risk.trailingActivatePct = v; } },
  { key: 'trailingStopPct', group: 'Exits', label: 'Trailing stop distance', help: 'Exit on this drop from the peak once armed.', unit: '%', min: 5, max: 60, step: 1,
    get: (c) => c.risk.trailingStopPct, set: (c, v) => { c.risk.trailingStopPct = v; } },
  { key: 'maxHoldMinutes', group: 'Exits', label: 'Max hold time', help: 'Exit any position after this long.', unit: 'min', min: 5, max: 1440, step: 5, integer: true,
    get: (c) => c.risk.maxHoldMinutes, set: (c, v) => { c.risk.maxHoldMinutes = v; } },
  { key: 'staleAfterMinutes', group: 'Exits', label: 'Stale exit after', help: 'Sell a position that has barely moved after this long (0 = off).', unit: 'min', min: 0, max: 600, step: 5, integer: true,
    get: (c) => c.risk.staleAfterMinutes, set: (c, v) => { c.risk.staleAfterMinutes = v; } },
  { key: 'liquidityDropExitPct', group: 'Exits', label: 'Liquidity-pull exit', help: 'Exit when pool liquidity falls this much since entry (0 = off).', unit: '%', min: 0, max: 90, step: 5,
    get: (c) => c.risk.liquidityDropExitPct, set: (c, v) => { c.risk.liquidityDropExitPct = v; } },
  { key: 'minTokenAgeMinutes', group: 'Entries', label: 'Minimum token age', help: 'Only buy tokens whose pool has existed this long. Most rugs happen in the first 1-2 hours.', unit: 'min', min: 0, max: 1440, step: 5, integer: true,
    get: (c) => c.safety.minTokenAgeMinutes, set: (c, v) => { c.safety.minTokenAgeMinutes = v; } },
  { key: 'gradEntryPct', group: 'Graduation play', label: 'Buy when the curve passes', help: 'Share of the bonding curve sold at which the play buys. Tested at 90: lower buys more tokens that never graduate.', unit: '%', min: 80, max: 97, step: 1,
    get: (c) => c.graduation.entryPct, set: (c, v) => { c.graduation.entryPct = v; } },
  { key: 'gradPositionSol', group: 'Graduation play', label: 'Play size', help: 'SOL per graduation play (fixed, not scaled by conviction).', unit: 'SOL', min: 0.01, max: 1, step: 0.01,
    get: (c) => c.graduation.positionSol, set: (c, v) => { c.graduation.positionSol = v; } },
  { key: 'gradMaxOpen', group: 'Graduation play', label: 'Plays open at once', help: 'Separate from the main strategy\'s positions.', unit: '', min: 1, max: 10, step: 1, integer: true,
    get: (c) => c.graduation.maxOpen, set: (c, v) => { c.graduation.maxOpen = v; } },
  { key: 'gradStopPct', group: 'Graduation play', label: 'Curve stop', help: 'Sell a play whose price falls this far below entry before it graduates.', unit: '%', min: 10, max: 50, step: 1,
    get: (c) => c.graduation.stopPct, set: (c, v) => { c.graduation.stopPct = v; } },
  { key: 'gradMaxMinutes', group: 'Graduation play', label: 'Give up after', help: 'Sell a play that has not graduated after this long.', unit: 'min', min: 10, max: 240, step: 5, integer: true,
    get: (c) => c.graduation.maxMinutes, set: (c, v) => { c.graduation.maxMinutes = v; } },
];

/** Keeps the take-profit ladder valid after settings change: level 2 above level 1, nothing after a 100% sale. */
function normaliseLadder(c: Config) {
  const l = c.risk.takeProfitLevels;
  if (l[0] && l[1] && (l[0].sellFraction >= 1 || l[1].gainPct <= l[0].gainPct)) c.risk.takeProfitLevels = l.slice(0, 1);
}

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
    normaliseLadder(this.config);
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
    const eff = (k: string) => next[k] ?? this.defaults[k]!;
    if (eff('tp2GainPct') > 0 && eff('tp1SellPct') < 100 && eff('tp2GainPct') <= eff('tp1GainPct')) {
      throw new Error('Second take-profit must be above the first (or 0 to turn it off)');
    }
    this.kv.set(KV_KEY, next);
    this.apply(next);
    return this.list();
  }

  reset() { this.kv.delete(KV_KEY); this.apply({}); return this.list(); }
}
