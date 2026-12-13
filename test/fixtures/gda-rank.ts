export const gdaGameId = "a0f54d2e-6da2-4a2a-a283-9d62e74b4d04";
export const gdaRankCredit = {
  label:
    "Global score and ranks: Game Data API, blended from our own Steam player sampling and IGDB popularity ranks",
  notice: "Not affiliated with or endorsed by Valve or IGDB.",
};

export function gdaRankResponse(asOf: string) {
  return {
    data: {
      game_id: gdaGameId,
      global: {
        game_id: gdaGameId,
        as_of: asOf,
        rank: 12,
        steam_appid: 620,
        score: 76.5,
        rank_change_24h: 3,
        rank_change_7d: null,
        score_change_24h: 1.5,
        score_change_7d: null,
      },
      ranking: null,
      charts: [],
    },
    attribution: { global: gdaRankCredit },
  };
}
