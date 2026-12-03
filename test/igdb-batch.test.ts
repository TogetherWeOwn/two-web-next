import { describe, expect, it, vi } from "vitest";
import { createIgdbClient, IGDB_BATCH_SIZE } from "../src/games/igdb";
import { batchResponse, cachedGame, upstreamGame, upstreamResponse } from "./fixtures/igdb";

describe("IGDB multiquery", () => {
  it("posts a full batch of IDs, retains healthy metadata and honors both endpoints’ 429s", async () => {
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
        body: expect.stringContaining(`where id = (${ids.join(",")}); limit ${IGDB_BATCH_SIZE};`),
        redirect: "manual",
      }),
    ]);
    expect(fetcher.mock.calls[2]?.[1]?.body).toContain('query game_time_to_beats "times"');
    expect(fetcher.mock.calls[2]?.[1]?.body).toContain('query games "editions"');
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
      .mockResolvedValueOnce(Response.json(batchResponse([{ id: 2, name: "Wrong" }])))
      .mockResolvedValueOnce(Response.json([{ name: "catalog", result: "malformed" }]));
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1])).rejects.toThrow("Unexpected IGDB game identifier");
    await expect(games([1])).rejects.toThrow("Invalid IGDB multiquery response");
  });

  it("stops and cancels oversized, deeply nested and failed bodies", async () => {
    const cancelled: string[] = [];
    // Bodies that never end unless cancelled, so a missing cancel is visible.
    const streamed = (label: string, text: string | Uint8Array, status = 200) => {
      const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
      const padding = new TextEncoder().encode(" ".repeat(64 * 1024));
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(sent ? padding : bytes);
          sent = true;
        },
        cancel() {
          cancelled.push(label);
        },
      });
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    };
    const token = () => Response.json({ access_token: "fixture", expires_in: 1_000 });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(streamed("token", "{"))
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(streamed("catalog", "["))
      .mockResolvedValueOnce(
        new Response(`${"[".repeat(10)}${"]".repeat(10)}`, {
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(streamed("utf8", new Uint8Array([0x5b, 0xff])))
      .mockResolvedValueOnce(streamed("limited", "{}", 429))
      .mockResolvedValueOnce(streamed("failed", "{}", 503));
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1])).rejects.toThrow("IGDB response exceeded the size limit");
    // A lone oversized record is reported missing, so the queue retries it later.
    await expect(games([1])).resolves.toEqual({ games: [] });
    await expect(games([1])).rejects.toThrow("IGDB returned invalid JSON");
    await expect(games([1])).rejects.toThrow("IGDB returned invalid JSON");
    await expect(games([1])).resolves.toEqual({ retryAfter: null });
    await expect(games([1])).rejects.toThrow("IGDB multiquery failed (503)");
    expect(cancelled).toEqual(["token", "catalog", "utf8", "limited", "failed"]);
  });

  it("splits batches over the byte or JSON container limit", async () => {
    const oversized = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
          },
        }),
      );
    const catalog = (id: number) => Response.json(batchResponse([{ ...upstreamGame, id }], id));
    const manyContainers = batchResponse([{ ...upstreamGame, keywords: Array(20_001).fill({}) }]);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "fixture", expires_in: 1_000 }))
      .mockResolvedValueOnce(Response.json(manyContainers))
      .mockResolvedValueOnce(catalog(1))
      .mockResolvedValueOnce(oversized())
      .mockResolvedValueOnce(catalog(3))
      .mockResolvedValueOnce(oversized());
    const games = createIgdbClient("client", "fixture", fetcher);
    await expect(games([1, 2, 3, 4])).resolves.toEqual({
      games: [cachedGame, { ...cachedGame, igdb_id: 3 }],
    });
    const queried = fetcher.mock.calls
      .slice(1)
      .map(([, options]) => String(options?.body).match(/where id = \(([\d,]+)\)/)?.[1]);
    expect(queried).toEqual(["1,2,3,4", "1,2", "3,4", "3", "4"]);
  });
});
