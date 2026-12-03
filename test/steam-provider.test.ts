import { describe, expect, it, vi } from "vitest";
import {
  fetchSteamCurrentPlayers,
  fetchSteamLibrary,
  fetchSteamReviewSummary,
  parseSteamCallback,
  steamLoginUrl,
  verifySteamAssertion,
} from "../src/steam/provider";
import { asserted, callback, ns, origin, steamId } from "./helpers/steam-assertion";

describe("Steam provider", () => {
  it("reads public player counts and aggregate review totals using the documented endpoints", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ response: { result: 1, player_count: 0 } }))
      .mockResolvedValueOnce(
        Response.json({ success: 1, query_summary: { total_reviews: 200, total_positive: 180 } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
      );
    await expect(fetchSteamCurrentPlayers(1091500, fetcher)).resolves.toEqual({
      kind: "ok",
      value: 0,
    });
    await expect(fetchSteamReviewSummary(1091500, fetcher)).resolves.toEqual({
      kind: "ok",
      value: { total: 200, positive: 180 },
    });
    await expect(fetchSteamCurrentPlayers(1091500, fetcher)).resolves.toEqual({
      kind: "rate-limited",
      retryAfterSeconds: 120,
    });
    expect(String(fetcher.mock.calls[0]?.[0])).toContain(
      "/GetNumberOfCurrentPlayers/v1/?appid=1091500",
    );
    const url = new URL(String(fetcher.mock.calls[1]?.[0]));
    expect(url.searchParams.get("num_per_page")).toBe("0");
    expect(url.searchParams.get("purchase_type")).toBe("all");
  });

  it("binds the Steam-only provider, the return URL and signed identity fields", () => {
    const now = Date.now();
    const start = new URL(steamLoginUrl(origin, "test-state"));
    expect(start.origin).toBe("https://steamcommunity.com");
    expect(start.pathname).toBe("/openid/login");
    expect(start.searchParams.get("openid.return_to")).toBe(
      origin + callback + "?state=test-state",
    );
    expect(start.searchParams.get("openid.realm")).toBe(origin + "/");
    const url = asserted("test-state", now);
    expect(parseSteamCallback(url, origin, "test-state", now)).toMatchObject({
      kind: "assertion",
      steamId,
    });
    expect(parseSteamCallback(url, origin, "other-state", now)).toBeNull();
    const attacks = [
      ["openid.op_endpoint", "https://elsewhere.example.test/openid/login"],
      ["openid.identity", "https://elsewhere.example.test/openid/id/" + steamId],
      ["openid.claimed_id", "https://steamcommunity.com/openid/id/76561197960265730"],
      ["openid.return_to", "https://elsewhere.example.test/auth/steam/callback?state=test-state"],
      ["openid.signed", "identity,return_to,claimed_id"],
      ["openid.response_nonce", "2020-01-01T00:00:00Zold"],
      ["openid.response_nonce", "2020-02-31T00:00:00Zinvalid"],
      ["openid.sig", ""],
    ];
    for (const [name, value] of attacks) {
      const bad = new URL(url);
      bad.searchParams.set(name!, value!);
      expect(parseSteamCallback(bad, origin, "test-state", now)).toBeNull();
    }
    url.searchParams.append("openid.identity", url.searchParams.get("openid.identity")!);
    expect(parseSteamCallback(url, origin, "test-state", now)).toBeNull();
    expect(
      parseSteamCallback(
        new URL(origin + callback + "?state=test-state&openid.mode=cancel"),
        origin,
        "test-state",
        now,
      ),
    ).toEqual({ kind: "cancel" });
  });

  it("requires an affirmative, unambiguous Steam response", async () => {
    const parsed = parseSteamCallback(asserted("test-state"), origin, "test-state");
    if (parsed?.kind !== "assertion") throw new Error("fixture assertion rejected");
    for (const body of [
      `ns:${ns}\nis_valid:false\n`,
      `ns:${ns}\nis_valid:true\nis_valid:false\n`,
      `other:${ns}\nis_valid:true\n`,
    ])
      expect(await verifySteamAssertion(parsed.fields, async () => new Response(body))).toBe(false);
    expect(
      await verifySteamAssertion(parsed.fields, async () => new Response("x".repeat(2049))),
    ).toBeNull();
    expect(
      await verifySteamAssertion(parsed.fields, async () => new Response(null, { status: 503 })),
    ).toBeNull();
  });

  it("rejects invalid or duplicate game rows and caps the response", async () => {
    const row = { appid: 440, playtime_forever: 12 };
    for (const response of [
      { game_count: 2, games: [row] },
      { game_count: 2, games: [row, row] },
      { game_count: 1, games: [{ ...row, appid: 0 }] },
      { game_count: 1, games: [{ ...row, playtime_forever: -1 }] },
    ]) {
      expect(
        await fetchSteamLibrary(steamId, "fixture-key", async () => Response.json({ response })),
      ).toEqual({ kind: "unavailable" });
    }
    expect(
      await fetchSteamLibrary(
        steamId,
        "fixture-key",
        async () => new Response("x".repeat(4_194_305)),
      ),
    ).toEqual({ kind: "unavailable" });
  });

  it("refuses redirects and recognizes upstream throttling", async () => {
    const fetcher = vi.fn(async () =>
      Response.json(
        { response: { game_count: 0 } },
        { status: 307, headers: { location: "https://elsewhere.example.test/" } },
      ),
    );
    expect(await fetchSteamLibrary(steamId, "fixture-key", fetcher)).toEqual({
      kind: "unavailable",
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("https://api.steampowered.com/"),
      expect.objectContaining({ redirect: "manual" }),
    );
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await fetchSteamLibrary(steamId, "fixture-key", fetcher)).toEqual({
      kind: "rate-limited",
      retryAfterSeconds: 600,
    });
  });

  it("keeps recent playtime and the last-played timestamp from the owned-games response", async () => {
    const game = {
      appid: 440,
      playtime_forever: 900,
      playtime_2weeks: 0,
      rtime_last_played: 1_700_000_000,
    };
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ response: { game_count: 1, games: [game] } }),
    );
    expect(await fetchSteamLibrary(steamId, "fixture-key", fetcher)).toMatchObject({
      kind: "ok",
      games: [{ appId: 440, playtime2wMinutes: 0, lastPlayedAt: new Date(1_700_000_000_000) }],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.lastCall?.[0])).not.toContain("fixture-key");
    expect(fetcher.mock.lastCall?.[1]?.headers).toEqual({ "x-webapi-key": "fixture-key" });
  });
});
