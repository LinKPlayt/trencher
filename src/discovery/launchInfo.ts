import type { LaunchInfo } from '../types.js';
import type { CreatorRegistry } from './creators.js';

/** Fills a token's launch context with the creator's current reputation. */
export function withCreatorIntel(
  base: Omit<LaunchInfo, 'creatorLaunches24h' | 'creatorKnownLaunches' | 'creatorRugs' | 'creatorManyRugged' | 'tokenRugged'>,
  mint: string,
  creators: CreatorRegistry | undefined,
  now = Date.now(),
): LaunchInfo {
  if (!creators) return { ...base };
  const info: LaunchInfo = { ...base, tokenRugged: !!creators.isRugged(mint) };
  if (!base.creator) return info;
  const p = creators.profile(base.creator, now);
  return {
    ...info,
    creatorLaunches24h: p.launches24h,
    creatorKnownLaunches: p.knownLaunches,
    creatorRugs: p.rugs,
    creatorManyRugged: p.manyRugged,
  };
}
