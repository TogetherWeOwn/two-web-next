import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type AccountGameListDeps,
  gameSlugFrom,
  handleAccountGameList,
  kitAccountGameListFamily,
} from "../src/games/account-list-route";
import { purgeQueuedHiddenGames } from "../src/games/owner-games";
import { dispatchHookRequest } from "../src/route-ownership";

const origin = "https://next.example.test";
const on = {
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
};
const env = { APP_URL: origin, SESSION_SECRET: "s", ...on };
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
  ...overrides,
});
const send = (d: AccountGameListDeps, body = "game=alpha&list=wishlist", init?: Init, e = env) =>
  handleAccountGameList(post(body, init), e, d);

describe("POST /account/games", () => {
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
    // A valid game plus padding past the 512-byte cap, in ASCII and multibyte.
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

// The Kit hook serves the family only when every flag is on; otherwise the
// request falls through to the default (Hono) 404 and never reaches the route.
describe("Kit hook dispatch of /account/games", () => {
  it.each([
    [on, "kit"],
    [{ ...on, ACCOUNT_GAME_LISTS_ENABLED: "false" }, "fallback"],
    [{ ...on, IGDB_GAMES_ENABLED: undefined }, "fallback"],
    [{ ...on, STEAM_LINKING_ENABLED: "false" }, "fallback"],
  ] as const)("%o routes to %s", async (flags, owner) => {
    const request = post("game=alpha&list=wishlist");
    const route = vi.fn(async () => new Response(null, { status: 303 }));
    const honoFetch = vi.fn(async () => new Response("Not found", { status: 404 }));
    const response = await dispatchHookRequest(
      {
        request,
        url: new URL(request.url),
        route: { id: "/account/games" },
        isDataRequest: false,
        locals: {},
      },
      { appUrl: origin, apiFamilies: [kitAccountGameListFamily(flags)], honoFetch, resolve: route },
    );
    expect(response.status).toBe(owner === "kit" ? 303 : 404);
    expect(route).toHaveBeenCalledTimes(owner === "kit" ? 1 : 0);
    expect(honoFetch).toHaveBeenCalledTimes(owner === "kit" ? 0 : 1);
  });
});

describe("production wiring", () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  it("registers the family and the post-release purge in the Kit hook", () => {
    const hook = read("../web/src/hooks.server.ts");
    expect(hook).toContain("      kitAccountGameListFamily(env),\n");
    expect(hook).toContain("await purgeQueuedHiddenGames(event.locals, response.status);");
    expect(read("../web/src/routes/profile/+page.server.ts")).toContain(
      "await ownerGamesFor(env, outcome.member.id, url, locals)",
    );
  });

  it("purges only after a released 200 and consumes the queue either way", async () => {
    for (const [status, runs] of [
      [200, 1],
      [503, 0],
    ] as const) {
      const purge = vi.fn(async () => {});
      const locals = { accountGamesPurge: purge };
      await purgeQueuedHiddenGames(locals, status);
      await purgeQueuedHiddenGames(locals, 200);
      expect(purge).toHaveBeenCalledTimes(runs);
    }
    const failing = { accountGamesPurge: vi.fn(async () => Promise.reject(new Error("db"))) };
    await expect(purgeQueuedHiddenGames(failing, 200)).resolves.toBeUndefined();
  });
});
