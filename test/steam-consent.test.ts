import { describe, expect, it, vi } from "vitest";
import { POLICY_VERSION } from "../src/privacy";
import { dispatchHookRequest } from "../src/route-ownership";
import { handleSteamRequest } from "../src/steam/handler";
import { KIT_STEAM_ROUTES, STEAM_LOGIN_PATH, steamLinkingOrigin } from "../src/steam/routes";
import { origin, steamId } from "./helpers/steam-assertion";
import { env, memberId, post, setup, startRequest } from "./helpers/steam-handler-fixture";

describe("Steam route and consent guardrails", () => {
  it("rejects cross-site starts and writes, HEAD starts, guest and outsider requests before provider work", async () => {
    const f = setup();
    expect(
      (
        await handleSteamRequest(
          "login",
          startRequest({ "sec-fetch-site": "cross-site" }),
          env,
          f.deps,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleSteamRequest(
          "login",
          new Request(origin + STEAM_LOGIN_PATH, { method: "HEAD" }),
          env,
          f.deps,
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await handleSteamRequest(
          "unlink",
          post("unlink", undefined, "https://elsewhere.example.test"),
          env,
          f.deps,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleSteamRequest("sync", post("sync"), env, {
          ...f.deps,
          principal: async () => 401,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await handleSteamRequest("sync", post("sync"), env, {
          ...f.deps,
          principal: async () => 403,
        })
      ).status,
    ).toBe(403);
    expect(f.principal).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps routes and the profile panel off by default and requires v10 on the apex", async () => {
    const f = setup();
    for (const value of [undefined, "false", "True", "1"]) {
      expect(
        (
          await handleSteamRequest(
            "login",
            startRequest(),
            { ...env, STEAM_LINKING_ENABLED: value },
            f.deps,
          )
        ).status,
      ).toBe(404);
    }
    const production = "https://togetherweown.com";
    expect(steamLinkingOrigin({ ...env, APP_URL: production })).toBe(
      POLICY_VERSION < 10 ? undefined : production,
    );
    expect(
      steamLinkingOrigin({ ...env, APP_URL: "https://example.test/alternate" }),
    ).toBeUndefined();
    expect(steamLinkingOrigin({ ...env, APP_URL: "http://127.0.0.1:8787" })).toBe(
      "http://127.0.0.1:8787",
    );
    for (const { path, method } of [{ path: "/profile", method: "GET" }, ...KIT_STEAM_ROUTES]) {
      const url = new URL(path, origin);
      const response = await dispatchHookRequest(
        { url, request: new Request(url, { method }), route: { id: path } },
        {
          appUrl: origin,
          apiFamilies: [{ flag: "false", routes: KIT_STEAM_ROUTES }],
          honoFetch: async () => new Response(null, { status: 404 }),
          resolve: async () => {
            throw new Error("disabled feature reached Kit");
          },
        },
      );
      expect(response.status).toBe(404);
    }
    expect(f.principal).not.toHaveBeenCalled();
  });

  it("routes Steam endpoints to Kit after opt-in and refuses cross-origin writes", async () => {
    const resolve = vi.fn(async () => new Response(null, { status: 204 }));
    const honoFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const dispatch = (path: string, method: string, requestOrigin = origin) => {
      const url = new URL(path, origin);
      const request = new Request(url, { method, headers: { origin: requestOrigin } });
      return dispatchHookRequest(
        { url, request, route: { id: path } },
        {
          appUrl: origin,
          apiFamilies: [{ flag: "true", routes: KIT_STEAM_ROUTES }],
          honoFetch,
          resolve,
        },
      );
    };
    for (const { path, method } of KIT_STEAM_ROUTES) {
      const response = await dispatch(path, method);
      expect(response.status).toBe(204);
      expect(response.headers.get("x-two-renderer")).toBe("kit");
    }
    expect(
      (await dispatch("/auth/steam/unlink", "POST", "https://elsewhere.example.test")).status,
    ).toBe(403);
    expect((await dispatch("/auth/steam/unlink", "GET")).status).toBe(404);
    expect(resolve).toHaveBeenCalledTimes(KIT_STEAM_ROUTES.length);
    expect(honoFetch).toHaveBeenCalledOnce();
  });

  it("imports only on manual sync after consent, with the key in a server-side header", async () => {
    const f = setup();
    f.throttle.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await handleSteamRequest("sync", post("sync"), env, f.deps)).status).toBe(429);
    expect(f.throttle).toHaveBeenCalledExactlyOnceWith(memberId);
    expect(f.store.claimSync).not.toHaveBeenCalled();
    const save = (value: string) =>
      handleSteamRequest("consent", post("consent", new URLSearchParams(value)), env, f.deps);
    expect((await save("preference=steam&sync=1&sync=0")).status).toBe(400);
    await save("preference=steam&sync=1");
    await save("preference=steam");
    await handleSteamRequest("unlink", post("unlink"), env, f.deps);
    expect(f.store.setConsent.mock.calls).toEqual([
      [memberId, true],
      [memberId, false],
    ]);
    expect(f.store.unlink).toHaveBeenCalledExactlyOnceWith(memberId);
    f.store.claimSync.mockResolvedValueOnce({ kind: "skipped" });
    await handleSteamRequest("sync", post("sync"), env, f.deps);
    await handleSteamRequest(
      "sync",
      post("sync"),
      { ...env, STEAM_WEB_API_KEY: undefined },
      f.deps,
    );
    expect(f.fetcher).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce(
      Response.json({
        response: {
          game_count: 1,
          games: [{ appid: 440, playtime_forever: 12, name: "Discarded" }],
        },
      }),
    );
    await handleSteamRequest("sync", post("sync"), env, f.deps);
    expect(f.fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/?steamid=" +
        steamId +
        "&include_played_free_games=1",
      expect.objectContaining({
        redirect: "manual",
        headers: { "x-webapi-key": env.STEAM_WEB_API_KEY },
      }),
    );
    expect(f.store.finishSync).toHaveBeenCalledExactlyOnceWith(memberId, expect.any(String), [
      { appId: 440, playtimeMinutes: 12, playtime2wMinutes: null, lastPlayedAt: null },
    ]);
  });

  it("clears a private library without committing malformed or revoked-session results", async () => {
    const f = setup();
    f.fetcher.mockResolvedValueOnce(Response.json({ response: {} }));
    await handleSteamRequest("sync", post("sync"), env, f.deps);
    expect(f.store.finishSync).toHaveBeenCalledExactlyOnceWith(memberId, expect.any(String), []);
    f.fetcher.mockResolvedValueOnce(new Response("{"));
    await handleSteamRequest("sync", post("sync"), env, f.deps);
    f.fetcher.mockResolvedValueOnce(Response.json({ response: { game_count: 0 } }));
    f.isActive.mockResolvedValueOnce(false);
    expect((await handleSteamRequest("sync", post("sync"), env, f.deps)).status).toBe(401);
    expect(f.store.finishSync).toHaveBeenCalledTimes(1);
  });
});
