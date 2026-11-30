import { describe, expect, it } from "vitest";
import { handleSteamRequest, readSteamNotice } from "../src/steam/handler";
import { asserted, ns, origin, steamId } from "./helpers/steam-assertion";
import { env, memberId, post, setup, startRequest } from "./helpers/steam-handler-fixture";

describe("Steam OpenID", () => {
  it("spends a session-bound callback once and sends no Web API request when linking", async () => {
    const f = setup();
    const start = await handleSteamRequest("login", startRequest(), env, f.deps);
    expect(start.status).toBe(303);
    expect(start.headers.getSetCookie()).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
    const location = new URL(start.headers.get("location")!);
    const state = new URL(location.searchParams.get("openid.return_to")!).searchParams.get(
      "state",
    )!;
    const hashUsed = f.store.start.mock.calls[0];
    f.store.claim.mockImplementationOnce(async (_owner?: string, _hash?: string) => false);
    const request = new Request(asserted(state));
    const wrong = await handleSteamRequest("callback", request, env, {
      ...f.deps,
      principal: async () => ({ memberId, lineage: "different-login", isActive: f.isActive }),
    });
    expect(
      await readSteamNotice(
        new URL(wrong.headers.get("location")!, origin),
        env.SESSION_SECRET,
        memberId,
      ),
    ).toMatch(/could not link/);
    expect(f.store.claim.mock.calls[0]).not.toEqual(hashUsed);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce(new Response(`ns:${ns}\nis_valid:true\n`));
    const result = await handleSteamRequest("callback", request, env, f.deps);
    expect(f.store.claim.mock.calls[1]).toEqual(hashUsed);
    expect(f.fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://steamcommunity.com/openid/login",
      expect.objectContaining({
        method: "POST",
        redirect: "manual",
        body: expect.any(URLSearchParams),
      }),
    );
    expect((f.fetcher.mock.calls[0]?.[1]?.body as URLSearchParams).get("openid.mode")).toBe(
      "check_authentication",
    );
    expect(f.store.complete).toHaveBeenCalledExactlyOnceWith(memberId, expect.any(String), steamId);
    const destination = new URL(result.headers.get("location")!, origin);
    expect(destination.pathname + destination.hash).toBe("/profile#steam");
    expect(destination.href).not.toContain(memberId);
    expect(await readSteamNotice(destination, env.SESSION_SECRET, memberId)).toMatch(
      /account linked/,
    );
    expect(await readSteamNotice(destination, env.SESSION_SECRET, memberId + "1")).toBeNull();
    expect(
      await readSteamNotice(destination, env.SESSION_SECRET, memberId, Date.now() + 60_000),
    ).toBeNull();
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.headers.getSetCookie()).toEqual([]);
    f.store.claim.mockResolvedValueOnce(false);
    await handleSteamRequest("callback", request, env, f.deps);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
});

it("leaves the Steam controller off by default and refuses sync without stored consent", async () => {
  const f = setup();
  const disabled = await handleSteamRequest(
    "sync",
    post("sync"),
    { ...env, STEAM_LINKING_ENABLED: undefined },
    f.deps,
  );
  expect(disabled.status).toBe(404);
  expect(f.principal).not.toHaveBeenCalled();
  f.store.claimSync.mockResolvedValueOnce({ kind: "skipped" });
  await handleSteamRequest("sync", post("sync"), env, f.deps);
  await handleSteamRequest(
    "consent",
    post("consent", new URLSearchParams("preference=steam&sync=1")),
    env,
    f.deps,
  );
  expect(f.store.setConsent).toHaveBeenCalledExactlyOnceWith(memberId, true);
  expect(f.fetcher).not.toHaveBeenCalled();
});
