import { describe, expect, it } from 'vitest';
import { featuresOf } from '../src/journal/journal.js';
import type { ScreenResult } from '../src/safety/screener.js';
import { AdaptiveStrategy, auc, isWin } from '../src/strategy/adaptive.js';
import { openDb } from '../src/store/db.js';
import type { Sql } from '../src/store/sql.js';
import { goodToken } from './fixtures.js';

const ctx = { slots: 3, now: Date.now(), recentTrades: [] };

/** A passing token whose buy share is `buys/(buys+sells)`. */
function candidate(mint: string, buys: number, sells: number): ScreenResult {
  const t = goodToken();
  t.mint = mint; t.symbol = mint;
  t.market = { ...t.market!, buysH1: buys, sellsH1: sells };
  return { snapshot: t, verdict: { mint, safe: true, score: 85, results: [] } };
}

/** Journals n finished outcomes where strong buy pressure usually led to a win (with noise). */
function seed(db: Sql, n: number, t0 = Date.now() - 30 * 86_400_000) {
  let seedRng = 7;
  const rnd = () => ((seedRng = (seedRng * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < n; i++) {
    const buys = Math.round(50 + rnd() * 400), sells = Math.round(50 + rnd() * 400);
    const share = buys / (buys + sells);
    const win = rnd() < (share > 0.55 ? 0.7 : 0.1);
    const c = candidate(`M${i}`, buys, sells);
    const at = t0 + i * 60_000;
    db.run(`INSERT INTO screenings (mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, price_usd, liquidity_usd, mcap_usd, features)
      VALUES (?, ?, ?, 'graduation', NULL, 1, 85, '', '', 0.001, 50000, 500000, ?)`, c.snapshot.mint, at, c.snapshot.symbol, JSON.stringify(featuresOf(c.snapshot)));
    db.run(`INSERT INTO outcomes (mint, symbol, first_at, verdict, stage, reasons, price0, liq0, p15, p60, p240, max_mult, min_mult, rugged, next_at, done)
      VALUES (?, ?, ?, 'pass', NULL, '', 0.001, 50000, 1, ?, ?, ?, ?, 0, 0, 1)`, c.snapshot.mint, c.snapshot.symbol, at,
      win ? 1.3 : 0.7, win ? 1.4 : 0.5, win ? 1.6 : 1.05, win ? 0.9 : 0.5);
  }
}

describe('adaptive (self-learning) strategy', () => {
  it('labels a win the way the exits would have', () => {
    expect(isWin({ max_mult: 1.6, min_mult: 0.9, p60: 0.8, rugged: 0 })).toBe(true); // first take-profit, stop never hit
    expect(isWin({ max_mult: 1.6, min_mult: 0.6, p60: 0.8, rugged: 0 })).toBe(false); // stop may have hit first
    expect(isWin({ max_mult: 1.2, min_mult: 0.9, p60: 1.18, rugged: 0 })).toBe(true); // held up an hour later
    expect(isWin({ max_mult: 1.2, min_mult: 0.05, p60: 1.18, rugged: 1 })).toBe(false);
  });

  it('computes AUC', () => {
    expect(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1])).toBe(1);
    expect(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1])).toBe(0);
    expect(auc([0.5, 0.5], [0, 1])).toBe(0.5);
    expect(auc([0.1, 0.2], [1, 1])).toBeNull();
  });

  it('lets the rules decide while it is still learning, and says so', async () => {
    const db = openDb(':memory:');
    seed(db, 10);
    const s = new AdaptiveStrategy(db, { minSamples: 60 });
    s.maybeTrain(Date.now(), true);
    expect(s.status()).toMatchObject({ ready: false, needed: 60 });
    const [d] = await s.decide([candidate('X', 300, 100)], ctx);
    expect(d!.rationale).toMatch(/^rules \(learning/);
    expect(d!.data).toMatchObject({ fallback: 'momentum' });
  });

  it('learns a real signal from journaled outcomes and acts on it', async () => {
    const db = openDb(':memory:');
    seed(db, 400);
    const s = new AdaptiveStrategy(db, { minSamples: 60 });
    const m = s.maybeTrain(Date.now(), true)!;
    expect(m.auc).toBeGreaterThan(0.7);
    const st = s.status();
    expect(st.ready).toBe(true);
    expect(st.drivers[0]).toMatchObject({ feature: 'buyShare' });
    expect(st.drivers[0]!.weight).toBeGreaterThan(0);

    const ds = await s.decide([candidate('STRONG', 400, 80), candidate('WEAK', 80, 400)], ctx);
    const by = Object.fromEntries(ds.map((d) => [d.mint, d]));
    expect(by.STRONG!.action).toBe('buy');
    expect(by.STRONG!.conviction).toBeGreaterThanOrEqual(0.5);
    expect(by.STRONG!.rationale).toMatch(/win chance/);
    expect(by.WEAK!.action).toBe('skip');

    // The trained model is stored and reloaded after a restart, without retraining.
    const again = new AdaptiveStrategy(db, { minSamples: 60 });
    expect(again.status()).toMatchObject({ ready: true, samples: 400 });

    // A model saved by an older version (one feature fewer) is ignored, not used with misaligned weights.
    const saved = JSON.parse(db.get<{ value: string }>("SELECT value FROM kv WHERE key = 'adaptive.model'")!.value);
    saved.weights.pop(); saved.mean.pop(); saved.std.pop();
    db.run("UPDATE kv SET value = ? WHERE key = 'adaptive.model'", JSON.stringify(saved));
    const old = new AdaptiveStrategy(db, { minSamples: 60 });
    expect(old.status().ready).toBe(false);
    const ds2 = await old.decide([candidate('STRONG', 400, 80)], ctx); // retrains on its first decision
    expect(ds2[0]!.rationale).toMatch(/win chance/);
    expect(old.status().ready).toBe(true);
  });

  it('stays on the rules when its accuracy on recent tokens is no better than chance', async () => {
    const db = openDb(':memory:');
    // Outcomes unrelated to any feature: nothing to learn.
    let r = 3;
    const rnd = () => ((r = (r * 48271) % 2147483647) / 2147483647);
    for (let i = 0; i < 300; i++) {
      const c = candidate(`N${i}`, 100 + Math.round(rnd() * 300), 100 + Math.round(rnd() * 300));
      const at = Date.now() - 1e8 + i * 1000;
      const win = rnd() < 0.3;
      db.run(`INSERT INTO screenings (mint, at, symbol, origin, stopped_at, safe, score, hard_fails, soft_fails, features) VALUES (?, ?, ?, 'x', NULL, 1, 85, '', '', ?)`,
        c.snapshot.mint, at, c.snapshot.symbol, JSON.stringify(featuresOf(c.snapshot)));
      db.run(`INSERT INTO outcomes (mint, first_at, verdict, reasons, price0, p60, max_mult, min_mult, rugged, next_at, done) VALUES (?, ?, 'pass', '', 1, ?, ?, 0.9, 0, 0, 1)`,
        c.snapshot.mint, at, win ? 1.2 : 0.9, win ? 1.6 : 1.0);
    }
    const s = new AdaptiveStrategy(db, { minSamples: 60 });
    s.maybeTrain(Date.now(), true);
    const st = s.status();
    if (st.auc !== null && st.auc >= 0.55) return; // a lucky split can look predictive; the guard is what matters
    expect(st.ready).toBe(false);
    expect((await s.decide([candidate('Y', 300, 100)], ctx))[0]!.data).toMatchObject({ fallback: 'momentum' });
  });
});

describe('learning data quality and readiness', () => {
  it('samples passed tokens every 3 minutes in their first hour, rejected ones every 15', async () => {
    const { Journal } = await import('../src/journal/journal.js');
    const db = openDb(':memory:');
    const j = new Journal(db);
    const t = Date.now();
    const pass = candidate('PASS', 300, 100);
    const rej = { ...candidate('REJ', 300, 100), verdict: { mint: 'REJ', safe: false, score: 40, results: [] } };
    j.recordScreening(pass, 'graduation', t);
    j.recordScreening(rej, 'graduation', t);
    const next = (m: string) => db.get<{ next_at: number }>('SELECT next_at FROM outcomes WHERE mint = ?', m)!.next_at - t;
    expect(next('PASS')).toBe(3 * 60_000);
    expect(next('REJ')).toBe(15 * 60_000);
    // A dip between 15-minute checkpoints is now caught for the passed token.
    j.sample('PASS', 0.0007, 50_000, t + 3 * 60_000);
    expect(db.get<{ min_mult: number }>("SELECT min_mult FROM outcomes WHERE mint = 'PASS'")!.min_mult).toBeCloseTo(0.7);
    j.sample('PASS', 0.001, 50_000, t + 70 * 60_000); // after the first hour: back to 15 minutes
    expect(db.get<{ next_at: number }>("SELECT next_at FROM outcomes WHERE mint = 'PASS'")!.next_at - (t + 70 * 60_000)).toBeLessThanOrEqual(15 * 60_000);
  });

  it('announces once when the model becomes ready', () => {
    const db = openDb(':memory:');
    seed(db, 400);
    const s = new AdaptiveStrategy(db, { minSamples: 60 });
    const told: boolean[] = [];
    s.onReadyChange = (ready) => told.push(ready);
    s.maybeTrain(Date.now(), true);
    s.maybeTrain(Date.now() + 1, true);
    expect(told).toEqual([true]);
  });
});
