import type { SafetyConfig } from '../config.js';
import type { FilterResult, SafetyVerdict, TokenSnapshot } from '../types.js';
import { ALL_FILTERS, type Filter } from './filters.js';

export function evaluate(t: TokenSnapshot, c: SafetyConfig, filters: Filter[] = ALL_FILTERS): SafetyVerdict {
  const results = filters.map((f) => f(t, c));
  return { mint: t.mint, safe: results.every((r) => r.pass || r.severity === 'soft'), score: scoreOf(results), results };
}

/** Hard fails zero the score; each soft fail costs 15 points. */
export function scoreOf(results: FilterResult[]): number {
  if (results.some((r) => !r.pass && r.severity === 'hard')) return 0;
  const softFails = results.filter((r) => !r.pass).length;
  return Math.max(0, 100 - softFails * 15);
}

export function failures(v: SafetyVerdict): FilterResult[] {
  return v.results.filter((r) => !r.pass);
}
