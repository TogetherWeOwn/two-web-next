import { sql } from "drizzle-orm";
import { COMMUNITY_RANK_SOURCES, type CommunityRank } from "./community-ranks";
import {
  currentGameRank,
  formatGameRanks,
  GAME_STAT_SCOPE_LABELS,
  GLOBAL_RANK_SOURCES,
  type RankRow,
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

export type ScopedRankRow = RankRow & { scope: Scope };

const metrics = (sources: object) =>
  sql.join(
    Object.keys(sources).map((metric) => sql`${metric}`),
    sql`, `,
  );

// Correlate with the allowlisted catalog row. Include only the bounded set of
// published metrics, and community only where members can manage their opt-out.
export function gameRankSnapshot(community: boolean) {
  const global = sql`(stat.scope = 'global' AND stat.metric IN (${metrics(GLOBAL_RANK_SOURCES)}))`;
  const visible = community
    ? sql`(${global} OR (stat.scope = 'community' AND stat.metric IN (${metrics(COMMUNITY_RANK_SOURCES)})))`
    : global;
  return sql`(SELECT json_agg(json_build_object('scope', stat.scope, 'metric', stat.metric,
      'rank', stat.value::text, 'observed_at', stat.observed_at) ORDER BY stat.metric)
    FROM game_member_stats stat WHERE ${currentGameRank} AND ${visible})`;
}

export function gameRankDisplay(rows: ScopedRankRow[]) {
  const global = formatGameRanks(
    rows.filter((row) => row.scope === "global"),
    GLOBAL_RANK_SOURCES,
  );
  const members = formatGameRanks(
    rows.filter((row) => row.scope === "community"),
    COMMUNITY_RANK_SOURCES,
  );
  return {
    global,
    community: members.flatMap(({ rank, ...entry }): CommunityRankTier[] => {
      const tier = communityTier(rank);
      return tier ? [{ ...entry, tier }] : [];
    }),
  };
}
