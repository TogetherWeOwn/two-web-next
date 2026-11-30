import { describe, expect, it } from "vitest";
import { handleSteamRequest, readSteamNotice, STEAM_STATE_COOKIE } from "../src/steam/handler";
import { asserted, ns, origin, steamId } from "./helpers/steam-assertion";
import { env, memberId, post, setup, startRequest } from "./helpers/steam-handler-fixture";

function cookie(response: Response, name: string) {
  return (
    response.headers
      .getSetCookie()
      .find((value) => value.startsWith(name + "="))
      ?.split(";")[0] ?? ""
  );
}

describe("Steam OpenID", () => {
  it("spends a session-bound callback once and sends no Web API request when linking", async () => {
    const f = setup();
    const start = await handleSteamRequest("login", startRequest(), env, f.deps);
    expect(start.status).toBe(303);
    const raw = start.headers.getSetCookie()[0];
    expect(raw).toContain("Path=/; HttpOnly; Secure; SameSite=Lax");
    expect(f.fetcher).not.toHaveBeenCalled();
    const location = new URL(start.headers.get("location")!);
    const state = new URL(location.searchParams.get("openid.return_to")!).searchParams.get(
      "state",
    )!;
    const stateCookie = cookie(start, STEAM_STATE_COOKIE);
    const hashUsed = f.store.start.mock.calls[0];
    f.store.claim.mockImplementationOnce(async (_owner?: string, _hash?: string) => false);
    const request = new Request(asserted(state), { headers: { cookie: stateCookie } });
    const wrong = await handleSteamRequest("callback", request, env, {
      ...f.deps,
      principal: async () => ({ memberId, lineage: "different-login", isActive: f.isActive }),
    });
    expect(
      await readSteamNotice(
        new Request(origin, {
          headers: { cookie: wrong.headers.getSetCookie()[0]!.split(";")[0]! },
        }),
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
    expect(result.headers.get("location")).toBe("/profile#steam");
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(
      result.headers.getSetCookie().find((header) => header.startsWith(STEAM_STATE_COOKIE)),
    ).toContain("Max-Age=0");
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
  f.store.startSync.mockResolvedValueOnce(null);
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
