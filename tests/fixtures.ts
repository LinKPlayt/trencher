import type { SafetyConfig } from '../src/config.js';
import type { TokenSnapshot } from '../src/types.js';

export const safetyCfg: SafetyConfig = {
  minLiquidityUsd: 10_000, minTokenAgeMinutes: 10, maxTokenAgeHours: 72, maxTop10HolderPct: 30,
  maxSingleHolderPct: 10, minLpLockedPct: 90, maxRugcheckScoreNormalised: 40, maxInsiderNetworkPct: 10,
  maxRoundTripLossPct: 10, maxPriceImpactPct: 5, minHolders: 150,
  maxCreatorLaunches24h: 2, maxCreatorRugs: 0,
  maxBundlePct: 10, maxInsiderHoldingPct: 15, maxClusterPct: 10, maxFreshTop10: 0.8, maxDevLinkedPct: 5, minMinutesToGraduate: 10, maxDevBuySol: 3, onchainPrebuyCheck: true, goplusCheck: false,
};

/** A token that passes every filter. Tests mutate copies of it. */
export function goodToken(): TokenSnapshot {
  return {
    mint: 'GoodMint111', symbol: 'GOOD', name: 'Good', fetchedAt: Date.now(),
    market: {
      pairAddress: 'Pair111', dexId: 'raydium', quoteSymbol: 'SOL', priceUsd: 0.001, liquidityUsd: 50_000,
      fdvUsd: 500_000, marketCapUsd: 500_000, volumeH1Usd: 40_000, volumeH24Usd: 300_000, buysH1: 300,
      sellsH1: 200, priceChangeM5Pct: 2, priceChangeH1Pct: 25, pairCreatedAt: Date.now() - 3 * 3600_000,
      hasSocials: true, hasWebsite: true,
    },
    risk: {
      mintAuthority: null, freezeAuthority: null, tokenProgram: 'Tokenkeg', metadataMutable: false,
      transferFeePct: 0, hasPermanentDelegate: false, hasTransferHook: false, isNonTransferable: false,
      isPausable: false, scoreNormalised: 5, risks: [], rugged: false, totalHolders: 1200,
      topHolders: [
        { address: 'PoolVault', owner: 'Pair111', pct: 40, insider: false },
        ...Array.from({ length: 12 }, (_, i) => ({ address: `H${i}`, owner: `O${i}`, pct: 2, insider: false })),
      ],
      poolAddresses: [], lpLockedPct: 100, totalMarketLiquidityUsd: 50_000, creatorBalancePct: 0,
      insiderNetworkPct: 0,
    },
    tradability: { buyable: true, sellable: true, buyPriceImpactPct: 0.5, sellPriceImpactPct: 0.6, roundTripLossPct: 2 },
  };
}
