import { describe, expect, it, vi } from "vitest";
import {
  type AccountGameListDeps,
  gameSlugFrom,
  handleAccountGameList,
} from "../src/games/account-list-route";

const origin = "https://next.example.test";
const env = { APP_URL: origin, ACCOUNT_GAME_LISTS_ENABLED: "true", SESSION_SECRET: "s" };

function post(body: string, init: { origin?: string; type?: string; path?: string } = {}) {
  return new Request(`${origin}${init.path ?? "/account/games"}`, {
    method: "POST",
    body,
    headers: {
      origin: init.origin ?? origin,
      "content-type": init.type ?? "application/x-www-form-urlencoded",
    },
  });
}

function deps(overrides: Partial<AccountGameListDeps> = {}) {
  return {
    principal: vi.fn(async (): Promise<string | number> => "1234567890"),
    limit: vi.fn(async () => null),
    find: vi.fn(async (slug: string) => (slug === "alpha" ? 1 : null)),
    set: vi.fn(async () => true),
    ...overrides,
  };
}

describe("POST /account/games", () => {
  it("stays off unless the flag is exactly true", async () => {
    const d = deps();
    const res = await handleAccountGameList(
      post("game=alpha&list=wishlist"),
      { ...env, ACCOUNT_GAME_LISTS_ENABLED: "1" },
      d,
    );
    expect(res.status).toBe(404);
    expect(d.principal).not.toHaveBeenCalled();
  });

  it("refuses other methods, paths and cross-origin posts before reading the session", async () => {
    const d = deps();
    const get = new Request(`${origin}/account/games`);
    expect((await handleAccountGameList(get, env, d)).status).toBe(405);
    const other = post("game=alpha&list=wishlist", { path: "/account/other" });
    expect((await handleAccountGameList(other, env, d)).status).toBe(404);
    const cross = post("game=alpha&list=wishlist", { origin: "https://evil.example" });
    expect((await handleAccountGameList(cross, env, d)).status).toBe(403);
    expect(d.principal).not.toHaveBeenCalled();
  });

  it("saves the signed-in account's own entry and redirects to the profile lists", async () => {
    const d = deps();
    const res = await handleAccountGameList(post("game=%2Fgames%2Falpha&list=ignored"), env, d);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/profile#account-games");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(d.set).toHaveBeenCalledWith("1234567890", 1, "ignored");
    await handleAccountGameList(post("game=alpha&list=none"), env, d);
    expect(d.set).toHaveBeenLastCalledWith("1234567890", 1, null);
  });

  it("reports unknown games and malformed forms without writing", async () => {
    const d = deps();
    for (const body of ["game=nope&list=wishlist", "game=alpha&list=owned", "list=wishlist"]) {
      const res = await handleAccountGameList(post(body), env, d);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/profile?games=not-saved#account-games");
    }
    const json = post('{"game":"alpha"}', { type: "application/json" });
    expect((await handleAccountGameList(json, env, d)).status).toBe(303);
    const huge = post(`game=${"a".repeat(600)}&list=wishlist`);
    expect((await handleAccountGameList(huge, env, d)).status).toBe(303);
    expect(d.set).not.toHaveBeenCalled();
  });

  it("returns the session or throttle refusal and fails closed on errors", async () => {
    const signedOut = deps({ principal: vi.fn(async () => 401) });
    expect(
      (await handleAccountGameList(post("game=alpha&list=wishlist"), env, signedOut)).status,
    ).toBe(401);
    const limited = deps({ limit: vi.fn(async () => new Response(null, { status: 429 })) });
    expect(
      (await handleAccountGameList(post("game=alpha&list=wishlist"), env, limited)).status,
    ).toBe(429);
    expect(limited.set).not.toHaveBeenCalled();
    const broken = deps({ set: vi.fn(async () => Promise.reject(new Error("db"))) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      (await handleAccountGameList(post("game=alpha&list=wishlist"), env, broken)).status,
    ).toBe(503);
  });

  it("accepts only same-site game addresses as slugs", () => {
    expect(gameSlugFrom("alpha-2", origin)).toBe("alpha-2");
    expect(gameSlugFrom(`${origin}/games/alpha/`, origin)).toBe("alpha");
    expect(gameSlugFrom("https://evil.example/games/alpha", origin)).toBeNull();
    expect(gameSlugFrom("/games/alpha/reviews", origin)).toBeNull();
    expect(gameSlugFrom("/games/Alpha", origin)).toBeNull();
    expect(gameSlugFrom("", origin)).toBeNull();
  });
});
