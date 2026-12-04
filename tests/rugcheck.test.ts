import { describe, expect, it } from 'vitest';
import { normaliseReport } from '../src/data/rugcheck.js';

describe('normaliseReport', () => {
  it('maps a pump.fun style report', () => {
    const r = normaliseReport({
      tokenProgram: 'Tokenz', creator: 'Dev', creatorBalance: 50_000_000_000_000,
      token: { mintAuthority: null, freezeAuthority: '11111111111111111111111111111111', supply: 1_000_000_000_000_000, decimals: 6 },
      tokenMeta: { mutable: false },
      topHolders: [{ address: 'A', owner: 'PoolOwner', pct: 38, insider: false }],
      markets: [{ pubkey: null, lp: { lpLockedPct: 100, quoteUSD: 4000 } }],
      knownAccounts: { PoolOwner: { name: 'Pump Fun', type: 'AMM' }, Dev: { name: 'Creator', type: 'CREATOR' } },
      insiderNetworks: [{ tokenAmount: 100_000_000_000_000 }],
      score_normalised: 3, totalHolders: 683, totalMarketLiquidity: 4244,
    });
    expect(r.mintAuthority).toBeNull();
    expect(r.freezeAuthority).toBeNull(); // null-address counts as revoked
    expect(r.poolAddresses).toContain('PoolOwner');
    expect(r.poolAddresses).not.toContain('Dev');
    expect(r.lpLockedPct).toBe(100);
    expect(r.creatorBalancePct).toBeCloseTo(5);
    expect(r.insiderNetworkPct).toBeCloseTo(10);
  });

  it('defaults to unsafe values when fields are missing', () => {
    const r = normaliseReport({});
    expect(r.scoreNormalised).toBe(100);
    expect(r.lpLockedPct).toBe(0);
    expect(r.metadataMutable).toBe(true);
  });
});
