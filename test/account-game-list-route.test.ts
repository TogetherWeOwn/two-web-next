import { describe, expect, it, vi } from "vitest";
import {
  type AccountGameListDeps,
  gameSlugFrom,
  handleAccountGameList,
} from "../src/games/account-list-route";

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
    await send(d, "game=alpha&list=none");
    expect(d.set).toHaveBeenLastCalledWith("1234567890", 1, null);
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
  });
});
