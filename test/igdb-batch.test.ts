import { describe, expect, it, vi } from "vitest";
import { createIgdbClient, IGDB_BATCH_SIZE } from "../src/games/igdb";

describe("IGDB multiquery", () => {
  it("posts up to 500 numeric IDs and returns normalized metadata or a 429 retry hint", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(
        Response.json([
          {
            name: "catalog",
            result: [
              {
                id: 1,
                name: " Example Game ",
                cover: { image_id: "abc12" },
                platforms: [{ name: "PC" }],
                first_release_date: 1_700_000_000,
              },
            ],
          },
        ]),
      )
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "80" } }));
    const games = createIgdbClient("client", "fixture", fetcher);
    const ids = Array.from({ length: IGDB_BATCH_SIZE }, (_, index) => index + 1);
    await expect(games([...ids, 501])).rejects.toThrow("Invalid IGDB batch");
    await expect(games([Number.NaN])).rejects.toThrow("Invalid IGDB batch");
    expect(fetcher).not.toHaveBeenCalled();
    await expect(games(ids)).resolves.toEqual({
      games: [
        {
          igdb_id: 1,
          name: "Example Game",
          summary: null,
          cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/abc12.jpg",
          platforms: ["PC"],
          genres: [],
          release_date: "2023-11-14",
        },
      ],
    });
    expect(fetcher.mock.calls[1]).toEqual([
      "https://api.igdb.com/v4/multiquery",
      expect.objectContaining({
        body: expect.stringContaining(`where id = (${ids.join(",")}); limit 500;`),
        redirect: "manual",
      }),
    ]);
    await expect(games([1])).resolves.toEqual({ retryAfter: "80" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("refuses redirects from either credentialed endpoint", async () => {
    const redirect = () =>
      new Response(null, { status: 307, headers: { location: "https://redirect.example/" } });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirect())
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(redirect());
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1])).rejects.toThrow("Twitch token request failed (307)");
    await expect(games([1])).rejects.toThrow("IGDB multiquery failed (307)");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.every(([, options]) => options?.redirect === "manual")).toBe(true);
  });

  it("rejects unexpected IDs and malformed batches without echoing response data", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(
        Response.json([{ name: "catalog", result: [{ id: 2, name: "Wrong" }] }]),
      )
      .mockResolvedValueOnce(Response.json([{ name: "catalog", result: "malformed" }]));
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1])).rejects.toThrow("Unexpected IGDB game identifier");
    await expect(games([1])).rejects.toThrow("Invalid IGDB multiquery response");
  });
});
