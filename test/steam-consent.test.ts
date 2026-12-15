import { describe, expect, it, vi } from "vitest";
import { POLICY_VERSION } from "../src/privacy";
import { dispatchHookRequest } from "../src/route-ownership";
import { handleSteamRequest, readSteamNotice } from "../src/steam/handler";
import {
  KIT_STEAM_ROUTES,
  STEAM_LOGIN_PATH,
  steamLinkingOrigin,
  steamNotices,
} from "../src/steam/routes";
import { origin, steamId } from "./helpers/steam-assertion";
import { env, memberId, post, setup, startRequest } from "./helpers/steam-handler-fixture";

describe("Steam route and consent guardrails", () => {
  it("refuses speculative links and missing signing configuration before reading the session", async () => {
    const f = setup();
    for (const request of [
      startRequest({ "sec-fetch-site": "same-origin", "sec-purpose": "prefetch" }),
      startRequest({}),
    ]) {
      expect((await handleSteamRequest("login", request, env, f.deps)).status).toBe(403);
    }
    const res = await handleSteamRequest(
      "unlink",
      post("unlink"),
      { ...env, SESSION_SECRET: "" },
      f.deps,
    );
    expect(res.status).toBe(503);
    expect(f.principal).not.toHaveBeenCalled();
    expect(f.store.unlink).not.toHaveBeenCalled();
  });

  it("admits a retry from the notice page, whose Referer is origin-only", async () => {
    const f = setup();
    const retry = startRequest({ referer: `${origin}/` });
    expect((await handleSteamRequest("login", retry, env, f.deps)).status).not.toBe(403);
    const foreign = startRequest({ referer: "https://hostile.example/" });
    expect((await handleSteamRequest("login", foreign, env, f.deps)).status).toBe(403);
  });

  it("ignores a forged outcome code or expiry in the owner profile notice", async () => {
    const f = setup();
    const result = await handleSteamRequest("unlink", post("unlink"), env, f.deps);
    const url = new URL(result.headers.get("location")!, origin);
    const read = (destination: URL) => readSteamNotice(destination, env.SESSION_SECRET, memberId);
    expect(await read(url)).toMatch(/unlinked/);
    for (const tampered of [
      url.href.replace("unlinked.", "linked."),
      url.href.replace(/\.\d{13}\./, `.${Date.now() + 30_000}.`),
    ]) {
      expect(await read(new URL(tampered))).toBeNull();
    }
  });

  it("rejects cross-site starts and writes, HEAD starts, guest and outsider requests before provider work", async () => {
    const f = setup();
    const crossSite = startRequest({ "sec-fetch-site": "cross-site" });
    const head = new Request(origin + STEAM_LOGIN_PATH, { method: "HEAD" });
    const crossOrigin = post("unlink", undefined, "https://elsewhere.example.test");
    expect((await handleSteamRequest("login", crossSite, env, f.deps)).status).toBe(403);
    expect((await handleSteamRequest("login", head, env, f.deps)).status).toBe(405);
    expect((await handleSteamRequest("unlink", crossOrigin, env, f.deps)).status).toBe(403);

    const syncWithoutMember = (denial: 401 | 403) =>
      handleSteamRequest("sync", post("sync"), env, {
        ...f.deps,
        principal: async () => denial,
      });
    expect((await syncWithoutMember(401)).status).toBe(401);
    expect((await syncWithoutMember(403)).status).toBe(403);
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

  it.each(["preference=steam&sync=1", "preference=steam"])(
    "rejects a Steam consent change after sign-out (%s)",
    async (fields) => {
      const f = setup();
      f.isActive.mockResolvedValue(false);
      const request = post("consent", new URLSearchParams(fields));
      const response = await handleSteamRequest("consent", request, env, f.deps);
      expect(response.status).toBe(401);
      expect(f.store.setConsent).not.toHaveBeenCalled();
    },
  );

  it("sets the Community snapshot opt-out without changing Steam sync consent", async () => {
    const f = setup();
    const save = (value: string) =>
      handleSteamRequest("consent", post("consent", new URLSearchParams(value)), env, f.deps);
    expect((await save("preference=community-snapshots&sync=1")).status).toBe(400);
    const optedOut = await save("preference=community-snapshots&opt_out=1");
    expect(optedOut.status).toBe(303);
    expect(new URL(optedOut.headers.get("location") ?? "", origin).hash).toBe("#community-counts");
    expect((await save("preference=community-snapshots")).status).toBe(303);
    f.isActive.mockResolvedValueOnce(false);
    expect((await save("preference=community-snapshots&opt_out=1")).status).toBe(401);
    expect(f.store.setCommunitySnapshotsOptOut.mock.calls).toEqual([
      [memberId, true],
      [memberId, false],
    ]);
    expect(f.store.setConsent).not.toHaveBeenCalled();
    f.store.setCommunitySnapshotsOptOut.mockRejectedValueOnce(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = new URL(
      (await save("preference=community-snapshots&opt_out=1")).headers.get("location") ?? "",
      origin,
    );
    expect(failed.hash).toBe("#community-counts");
    expect(failed.searchParams.get("steam_notice")).toMatch(/^community_snapshots_unavailable\./);
    expect(await readSteamNotice(failed, env.SESSION_SECRET, memberId)).toBe(
      steamNotices.community_snapshots_unavailable,
    );
    expect(await readSteamNotice(failed, env.SESSION_SECRET, `${memberId}1`)).toBeNull();
    warn.mockRestore();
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
