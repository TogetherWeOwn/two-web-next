import type { Db } from "../db";
import { COMMUNITY_RANK_SOURCES, type CommunityRank } from "./community-ranks";
import {
  GAME_STAT_SCOPE_LABELS,
  GLOBAL_RANK_SOURCES,
  gameRanksForScope,
  readGameRankRows,
} from "./global-ranks";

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
  const rows = await readGameRankRows(db, igdbId, community ? ["global", "community"] : ["global"]);
  const members = community ? gameRanksForScope(rows, "community", COMMUNITY_RANK_SOURCES) : [];
  return {
    global: gameRanksForScope(rows, "global", GLOBAL_RANK_SOURCES),
    community: members.flatMap(({ rank, ...entry }): CommunityRankTier[] => {
      const tier = communityTier(rank);
      return tier ? [{ ...entry, tier }] : [];
    }),
  };
}
