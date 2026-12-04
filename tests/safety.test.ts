import { describe, expect, it } from 'vitest';
import { evaluate } from '../src/safety/index.js';
import { realHolders } from '../src/safety/filters.js';
import { goodToken, safetyCfg } from './fixtures.js';

const failedIds = (t = goodToken()) => evaluate(t, safetyCfg).results.filter((r) => !r.pass).map((r) => r.id);

describe('safety filters', () => {
  it('passes a clean token', () => {
    const v = evaluate(goodToken(), safetyCfg);
    expect(v.safe).toBe(true);
    expect(v.score).toBe(100);
  });

  it('excludes the pool from holder concentration', () => {
    const t = goodToken();
    expect(realHolders(t).find((h) => h.owner === 'Pair111')).toBeUndefined();
  });

  const cases: [string, (t: ReturnType<typeof goodToken>) => void, string][] = [
    ['active mint authority', (t) => { t.risk!.mintAuthority = 'Dev'; }, 'mint_authority'],
    ['active freeze authority', (t) => { t.risk!.freezeAuthority = 'Dev'; }, 'freeze_authority'],
    ['permanent delegate', (t) => { t.risk!.hasPermanentDelegate = true; }, 'token_extensions'],
    ['transfer fee', (t) => { t.risk!.transferFeePct = 5; }, 'token_extensions'],
    ['unlocked LP', (t) => { t.risk!.lpLockedPct = 20; }, 'lp_locked'],
    ['low liquidity', (t) => { t.market!.liquidityUsd = 2000; t.risk!.totalMarketLiquidityUsd = 2000; }, 'min_liquidity'],
    ['whale', (t) => { t.risk!.topHolders[1]!.pct = 15; }, 'single_holder'],
    ['concentrated top10', (t) => { t.risk!.topHolders.forEach((h, i) => i > 0 && (h.pct = 4)); }, 'top10_holders'],
    ['insider network', (t) => { t.risk!.insiderNetworkPct = 25; }, 'insiders'],
    ['too new', (t) => { t.market!.pairCreatedAt = Date.now() - 60_000; }, 'token_age'],
    ['rugged', (t) => { t.risk!.rugged = true; }, 'not_rugged'],
    ['danger risk', (t) => { t.risk!.risks = [{ name: 'Copycat token', level: 'danger' }]; }, 'rugcheck_danger'],
    ['honeypot (cannot sell)', (t) => { t.tradability = { ...t.tradability!, sellable: false }; }, 'sellable'],
    ['hidden tax', (t) => { t.tradability!.roundTripLossPct = 40; }, 'roundtrip_loss'],
    ['high price impact', (t) => { t.tradability!.sellPriceImpactPct = 12; }, 'price_impact'],
  ];

  for (const [name, mutate, id] of cases) {
    it(`rejects: ${name}`, () => {
      const t = goodToken();
      mutate(t);
      const v = evaluate(t, safetyCfg);
      expect(v.safe).toBe(false);
      expect(failedIds(t)).toContain(id);
    });
  }

  it('fails closed when data is missing', () => {
    const t = goodToken();
    delete t.risk;
    delete t.tradability;
    expect(evaluate(t, safetyCfg).safe).toBe(false);
  });

  it('soft failures lower score but do not veto', () => {
    const t = goodToken();
    t.risk!.metadataMutable = true;
    t.market!.hasSocials = false; t.market!.hasWebsite = false;
    const v = evaluate(t, safetyCfg);
    expect(v.safe).toBe(true);
    expect(v.score).toBe(70);
  });
});
