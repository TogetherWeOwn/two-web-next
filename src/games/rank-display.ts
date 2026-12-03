import type { Db } from "../db";
import { type CommunityRank, readCommunityRanks } from "./community-ranks";
import { GAME_STAT_SCOPE_LABELS, readGlobalRanks } from "./global-ranks";

type Scope = keyof typeof GAME_STAT_SCOPE_LABELS;

// Community ranks publish as tiers only, so a page never shows an exact position.
export const COMMUNITY_TIERS = [100, 250, 500, 1_000] as const;

export function communityTier(rank: number) {
  return COMMUNITY_TIERS.find((tier) => rank <= tier) ?? null;
}

export function rankText(scope: Scope, rank: number | null) {
  if (rank === null) return null;
  if (scope === "global") return `${GAME_STAT_SCOPE_LABELS.global} #${rank}`;
  const tier = communityTier(rank);
  return tier ? `${GAME_STAT_SCOPE_LABELS.community} Top ${tier}` : null;
}

export type CommunityRankTier = Omit<CommunityRank, "rank"> & { tier: number };

// Callers pass community only where members can manage their opt-out.
export async function readGameRankDisplay(db: Db, igdbId: number, community: boolean) {
  const global = await readGlobalRanks(db, igdbId);
  const members = community ? await readCommunityRanks(db, igdbId) : [];
  return {
    global,
    community: members.flatMap(({ rank, ...entry }): CommunityRankTier[] => {
      const tier = communityTier(rank);
      return tier ? [{ ...entry, tier }] : [];
    }),
  };
}
