import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type AccountGameListDeps,
  gameSlugFrom,
  handleAccountGameList,
  kitAccountGameListFamily,
  priceAlertFrom,
} from "../src/games/account-list-route";
import { dispatchHookRequest } from "../src/route-ownership";

const origin = "https://next.example.test";
const on = {
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
};
const env = { APP_URL: origin, SESSION_SECRET: "s", ...on } as typeof on & {
  APP_URL: string;
  SESSION_SECRET: string;
  ACCOUNT_PRICE_ALERTS_ENABLED?: string;
};
const alerts = { ...env, ACCOUNT_PRICE_ALERTS_ENABLED: "true" };
const notSaved = "/profile?games=not-saved#account-games";
type Init = { origin?: string; type?: string; path?: string };
const form = "application/x-www-form-urlencoded";
const post = (body: string, init: Init = {}) =>
  new Request(`${origin}${init.path ?? "/account/games"}`, {
    method: "POST",
    body,
    headers: { origin: init.origin ?? origin, "content-type": init.type ?? form },
  });
const deps = (overrides: Partial<AccountGameListDeps> = {}) => ({
  principal: vi.fn(async (): Promise<string | number | Response> => "1234567890"),
  find: vi.fn(async (slug: string) => (slug === "alpha" ? 1 : null)),
  set: vi.fn(async () => true),
  remove: vi.fn(async () => {}),
  saveEdition: vi.fn(async () => true),
  removeEdition: vi.fn(async () => {}),
  setAlert: vi.fn(async () => true),
  ...overrides,
});
const send = (d: AccountGameListDeps, body = "game=alpha&list=wishlist", init?: Init, e = env) =>
  handleAccountGameList(post(body, init), e, d);

describe("POST /account/games", () => {
  it("only sends email commands for the authenticated owner and an exclusive email field", async () => {
    const changeEmail = vi.fn(async () => true);
    const d = deps({ changeEmail });
    expect((await send(d, "email=a@example.test")).status).toBe(404);
    for (const body of ["email=invalid", "email=a@example.test&list=wishlist"])
      expect((await send(d, body, undefined, alerts)).headers.get("location")).toBe(notSaved);
    vi.mocked(d.principal).mockResolvedValueOnce(429);
    expect((await send(d, "email=a@example.test", undefined, alerts)).status).toBe(429);
    expect(changeEmail).not.toHaveBeenCalled();
    await send(d, "email=a@example.test", undefined, alerts);
    expect((await send(d, "email=off")).headers.get("location")).toBe("/profile#account-games");
    expect(changeEmail.mock.calls).toEqual([
      ["1234567890", "a@example.test"],
      ["1234567890", null],
    ]);
  });

  it("stays off unless the flag, the catalog and Steam linking are exactly true", async () => {
    const d = deps();
    for (const key of Object.keys(on)) {
      const res = await send(d, undefined, undefined, { ...env, [key]: "1" });
      expect(res.status).toBe(404);
    }
    expect(d.principal).not.toHaveBeenCalled();
  });

  it("refuses other methods, paths and cross-origin posts before reading the session", async () => {
    const d = deps();
    const get = new Request(`${origin}/account/games`);
    expect((await handleAccountGameList(get, env, d)).status).toBe(405);
    expect((await send(d, undefined, { path: "/account/other" })).status).toBe(404);
    expect((await send(d, undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect(d.principal).not.toHaveBeenCalled();
  });

  it("saves the signed-in account's own entry and redirects to the profile lists", async () => {
    const d = deps();
    const res = await send(d, "game=%2Fgames%2Falpha&list=ignored");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/profile#account-games");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(d.set).toHaveBeenCalledWith("1234567890", 1, "ignored");
  });

  it("saves and removes only the signed-in member's selected edition", async () => {
    const d = deps({ principal: vi.fn(async (): Promise<string | number> => "synthetic-owner") });
    const game = `${origin}/games/alpha?offer=steam%3A42&region=us`;
    const offer = { store: "steam", productId: "42", region: "us" };
    const save = new URLSearchParams({ game, list: "wishlist" }).toString();
    const remove = new URLSearchParams({ game, list: "none" }).toString();
    vi.mocked(d.principal).mockResolvedValueOnce(401);
    expect((await send(d, save)).status).toBe(401);
    expect(d.saveEdition).not.toHaveBeenCalled();
    expect((await send(d, save)).headers.get("location")).toBe("/profile#account-games");
    expect(d.saveEdition).toHaveBeenCalledWith("synthetic-owner", 1, offer);
    vi.mocked(d.find).mockResolvedValue(null);
    expect((await send(d, remove)).headers.get("location")).toBe("/profile#account-games");
    expect(d.removeEdition).toHaveBeenCalledWith("synthetic-owner", "alpha", offer);
    expect(d.set).not.toHaveBeenCalled();
    expect(d.remove).not.toHaveBeenCalled();
  });

  it("never falls back to a game-wide change for an invalid or unlisted offer", async () => {
    const d = deps({ saveEdition: vi.fn(async () => false) });
    for (const query of [
      "offer=steam:42",
      "offer=&region=us",
      "offer=steam:42&offer=steam:43&region=us",
      "offer=steam:42&region=us&region=gb",
    ]) {
      const body = new URLSearchParams({ game: `/games/alpha?${query}`, list: "none" });
      expect((await send(d, body.toString())).headers.get("location")).toBe(notSaved);
    }
    const save = "game=alpha%3Foffer%3Dsteam%3A42%26region%3Dus&list=wishlist";
    expect((await send(d, save)).headers.get("location")).toBe(notSaved);
    expect(d.removeEdition).not.toHaveBeenCalled();
    expect(d.set).not.toHaveBeenCalled();
    expect(d.remove).not.toHaveBeenCalled();
  });

  it("removes by the caller's own entry, even after the game is delisted", async () => {
    const d = deps({ find: vi.fn(async () => null) });
    const res = await send(d, "game=%2Fgames%2Fgone&list=none");
    expect(res.headers.get("location")).toBe("/profile#account-games");
    expect(d.remove).toHaveBeenCalledWith("1234567890", "gone");
    expect(d.find).not.toHaveBeenCalled();
    expect(d.set).not.toHaveBeenCalled();
  });

  it("stays off on a build that forces the catalog off", async () => {
    const global = globalThis as { __TWO_WEB_1033_COMPAT__?: boolean };
    global.__TWO_WEB_1033_COMPAT__ = true;
    try {
      const d = deps();
      expect((await send(d)).status).toBe(404);
      expect(kitAccountGameListFamily(env).flag).toBeUndefined();
      expect(d.principal).not.toHaveBeenCalled();
    } finally {
      delete global.__TWO_WEB_1033_COMPAT__;
    }
  });

  it("reports unknown games and malformed forms without writing", async () => {
    const d = deps();
    for (const body of ["game=nope&list=wishlist", "game=alpha&list=owned", "list=wishlist"]) {
      const res = await send(d, body);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(notSaved);
    }
    expect((await send(d, '{"game":"alpha"}', { type: "application/json" })).status).toBe(303);
    for (const pad of ["x".repeat(600), "é".repeat(300)]) {
      const huge = await send(d, `game=alpha&list=wishlist&pad=${pad}`);
      expect(huge.headers.get("location")).toBe(notSaved);
    }
    expect(d.set).not.toHaveBeenCalled();
  });

  it("returns the session or throttle refusal and fails closed on errors", async () => {
    expect((await send(deps({ principal: vi.fn(async () => 401) }))).status).toBe(401);
    const ipLimited = deps({ principal: vi.fn(async () => new Response(null, { status: 429 })) });
    expect((await send(ipLimited)).status).toBe(429);
    expect(ipLimited.set).not.toHaveBeenCalled();
    const broken = deps({ set: vi.fn(async () => Promise.reject(new Error("db"))) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await send(broken)).status).toBe(503);
  });

  it("keeps alert posts off until the price alert flag is also exactly true", async () => {
    const d = deps();
    const body = "game=alpha&alert=9.99&channel=email";
    expect((await send(d, body)).status).toBe(404);
    expect(
      (await send(d, body, undefined, { ...env, ACCOUNT_PRICE_ALERTS_ENABLED: "1" })).status,
    ).toBe(404);
    expect(d.principal).not.toHaveBeenCalled();
  });

  it("sets and clears the caller's own price alert", async () => {
    const d = deps();
    const set = await send(
      d,
      "game=alpha&alert=9.5&channel=email&channel=discord",
      undefined,
      alerts,
    );
    expect(set.headers.get("location")).toBe("/profile#account-games");
    expect(d.setAlert).toHaveBeenCalledWith("1234567890", "alpha", {
      belowCents: 950,
      email: true,
      discord: true,
    });
    await send(d, "game=alpha&alert=off", undefined, alerts);
    expect(d.setAlert).toHaveBeenLastCalledWith("1234567890", "alpha", null);
    expect(d.set).not.toHaveBeenCalled();
    const refused = deps({ setAlert: vi.fn(async () => false) });
    const missing = await send(refused, "game=beta&alert=5&channel=discord", undefined, alerts);
    expect(missing.headers.get("location")).toBe(notSaved);
  });

  it("refuses malformed alerts without reading the session", async () => {
    const d = deps();
    for (const body of [
      ...["9.999", "-1", "10001", "1e3", ""].map((p) => `alert=${p}&channel=email`),
      "alert=5",
      "alert=5&channel=email&channel=discordd",
      "alert=off&alert=9.99&channel=email",
    ]) {
      const res = await send(d, `game=alpha&${body}`, undefined, alerts);
      expect(res.headers.get("location")).toBe(notSaved);
    }
    expect(d.principal).not.toHaveBeenCalled();
    const unconfigured = { ...env, SESSION_SECRET: "" };
    expect((await send(d, "game=alpha&alert=off", undefined, unconfigured)).status).toBe(404);
    const parse = (q: string) => priceAlertFrom(new URLSearchParams(q));
    expect(parse("alert=0&channel=sms")).toBeUndefined();
    expect(parse("alert=1000&channel=email")).toEqual({
      belowCents: 100_000,
      email: true,
      discord: false,
    });
    expect(parse("alert=0.05&channel=discord")?.belowCents).toBe(5);
  });

  it("accepts only same-site game addresses as slugs", () => {
    expect(gameSlugFrom("alpha-2", origin)).toBe("alpha-2");
    expect(gameSlugFrom(`${origin}/games/alpha/`, origin)).toBe("alpha");
    expect(gameSlugFrom("/games/alpha?ref=x#top", origin)).toBe("alpha");
    expect(gameSlugFrom("https://evil.example/games/alpha", origin)).toBeNull();
    expect(gameSlugFrom("/games/alpha/reviews", origin)).toBeNull();
    expect(gameSlugFrom("/games/Alpha", origin)).toBeNull();
    expect(gameSlugFrom("", origin)).toBeNull();
    expect(gameSlugFrom(`${origin}.evil.example/games/alpha`, origin)).toBeNull();
    expect(gameSlugFrom(`/games/alpha?${"x".repeat(187)}`, origin)).toBe("alpha");
    expect(gameSlugFrom(`/games/alpha?${"x".repeat(188)}`, origin)).toBeNull();
  });
});

describe("Kit hook dispatch of /account/games", () => {
  it.each([
    [on, "kit"],
    [{ ...on, ACCOUNT_GAME_LISTS_ENABLED: "false" }, "fallback"],
    [{ ...on, IGDB_GAMES_ENABLED: undefined }, "fallback"],
    [{ ...on, STEAM_LINKING_ENABLED: "false" }, "fallback"],
  ] as const)("%o routes to %s", async (flags, owner) => {
    const request = post("game=alpha&list=wishlist");
    const route = vi.fn(async () => new Response(null, { status: 303 }));
    const resolveUnmatched = vi.fn(async () => new Response("Not found", { status: 404 }));
    const response = await dispatchHookRequest(
      {
        request,
        url: new URL(request.url),
        route: { id: "/account/games" },
        isDataRequest: false,
        locals: {},
      },
      {
        appUrl: origin,
        apiFamilies: [kitAccountGameListFamily(flags)],
        resolveUnmatched,
        resolve: route,
      },
    );
    expect(response.status).toBe(owner === "kit" ? 303 : 404);
    expect(route).toHaveBeenCalledTimes(owner === "kit" ? 1 : 0);
    expect(resolveUnmatched).toHaveBeenCalledTimes(owner === "kit" ? 0 : 1);
  });
});

it("is registered in the production Kit hook", () => {
  const hook = readFileSync(
    fileURLToPath(new URL("../web/src/hooks.server.ts", import.meta.url)),
    "utf8",
  );
  expect(hook).toContain("      kitAccountGameListFamily(env),\n");
});
