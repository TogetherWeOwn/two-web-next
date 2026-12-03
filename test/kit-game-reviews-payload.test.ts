import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import { handleGameReviewRequest } from "../src/games/review-handler";
import { gameReviewStore } from "../src/games/reviews";

const ORIGIN = "https://next.example.test";
const REVIEW = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("Kit GET /game-reviews/:slug anonymous payload", () => {
  it("serves visible reviews and the score without authors or a session lookup", async () => {
    const query = vi.fn(async (sql: string) => {
      expect(sql).not.toMatch(/member_id|reporter_id/);
      expect(sql).toContain(`"game_reviews"."status" = $`);
      return { rows: [[REVIEW, 4, "Fun co-op", "2026-12-01T00:00:00.000Z", 3, "4.3333"]] };
    });
    const principal = vi.fn();
    const cookie = "__Host-two_session=probe-session-bearer";
    const request = new Request(`${ORIGIN}/game-reviews/hades`, { headers: { cookie } });
    const env = { APP_URL: ORIGIN, GAME_REVIEWS_ENABLED: "true", IGDB_GAMES_ENABLED: "true" };
    const response = await handleGameReviewRequest(request, env, {
      principal,
      store: async () => gameReviewStore(drizzle(query) as unknown as Db),
      limitRequest: async () => null,
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      score: { average: 4.3, count: 3 },
      reviews: [
        { id: REVIEW, rating: 4, body: "Fun co-op", createdAt: "2026-12-01T00:00:00.000Z" },
      ],
    });
    expect(principal).not.toHaveBeenCalled();
  });
});
