import { describe, expect, it, vi } from "vitest";
import { createIgdbClient, IGDB_BATCH_SIZE } from "../src/games/igdb";
import { cachedGame, upstreamResponse } from "./fixtures/igdb";

describe("IGDB multiquery", () => {
  it("posts up to 500 IDs, retains healthy metadata and honors both endpoints’ 429s", async () => {
    const limited = () => new Response(null, { status: 429, headers: { "Retry-After": "80" } });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(Response.json(upstreamResponse))
      .mockResolvedValueOnce(limited());
    const games = createIgdbClient("client", "fixture", fetcher);
    const ids = Array.from({ length: IGDB_BATCH_SIZE }, (_, index) => index + 1);
    await expect(games([...ids, 501])).rejects.toThrow("Invalid IGDB batch");
    await expect(games([Number.NaN])).rejects.toThrow("Invalid IGDB batch");
    expect(fetcher).not.toHaveBeenCalled();
    await expect(games([1])).resolves.toEqual({ retryAfter: "80" });
    await expect(games(ids)).resolves.toEqual({ games: [cachedGame] });
    expect(fetcher.mock.calls[2]).toEqual([
      "https://api.igdb.com/v4/multiquery",
      expect.objectContaining({
        body: expect.stringContaining(`where id = (${ids.join(",")}); limit 500;`),
        redirect: "manual",
      }),
    ]);
    await expect(games([1])).resolves.toEqual({ retryAfter: "80" });
    expect(fetcher).toHaveBeenCalledTimes(4);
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

  it("stops reading oversized token and catalog bodies", async () => {
    const padded = (bytes: number, value: object) =>
      new Response(`${" ".repeat(bytes)}${JSON.stringify(value)}`, {
        headers: { "content-type": "application/json" },
      });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(padded(16 * 1024, { access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(padded(4 * 1024 * 1024, upstreamResponse));
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1])).rejects.toThrow("IGDB response exceeded the size limit");
    await expect(games([1])).rejects.toThrow("IGDB response exceeded the size limit");
  });
});
