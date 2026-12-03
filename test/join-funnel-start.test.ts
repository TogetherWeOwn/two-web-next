// Funnel step 2 (OAuth start) telemetry for GET /join/discord.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { startDiscordJoin } from "../src/join/route-start";
import type { EnvWithJoin } from "../src/join/route-shared";
import { createMemorySessionStore, type SessionStore, type Sql } from "../src/sessions";
import { withThrottleTx } from "./helpers/throttle-tx-double";

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
} as Env;

const activated = {
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-User": "?1",
  Cookie: "session=private",
};

function start(
  init: RequestInit & { query?: string } = {},
  store: SessionStore = createMemorySessionStore(),
  bindings: EnvWithJoin = env,
) {
  const request = new Request(`${env.APP_URL}/join/discord${init.query ?? ""}`, init);
  return startDiscordJoin(request, bindings, async () => store);
}

afterEach(() => vi.restoreAllMocks());

describe("join OAuth start funnel count", () => {
  it("counts one user-activated start with only the sanitized source", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await start({ headers: activated, query: "?source=seo_deals&next=%2Fevents" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^https:\/\/discord\.com\//);
    expect(info).toHaveBeenCalledExactlyOnceWith({
      event: "join_oauth_start",
      result: "started",
      source: "seo_deals",
    });
  });

  it("drops a hostile source and skips HEAD, prefetch and scripted hits", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await start({ headers: activated, query: "?source=%3Cscript%3E" });
    expect(info).toHaveBeenCalledExactlyOnceWith({
      event: "join_oauth_start",
      result: "started",
      source: null,
    });
    await start({ method: "HEAD", headers: activated });
    await start({ headers: { "Sec-Fetch-Mode": "navigate" } });
    await start({ headers: { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-User": "?1" } });
    await start();
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("names a journey-store failure as degraded", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const store = createMemorySessionStore();
    store.journeys.issue = async () => {
      throw new Error("store down");
    };
    const res = await start({ headers: activated, query: "?source=seo_game_celeste" }, store);
    expect(res.headers.get("location")).toMatch(/^\/join\?notice=/);
    expect(info).toHaveBeenCalledExactlyOnceWith({
      event: "join_oauth_start",
      result: "degraded",
      source: "seo_game",
    });
  });

  it("names a refused throttle as rate_limited", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const busy = ((strings: TemplateStringsArray) =>
      Promise.resolve(
        (strings[0] ?? "").includes("SELECT count(*)") ? [{ n: 99, wait: 30 }] : [],
      )) as unknown as Sql;
    const bindings: EnvWithJoin = {
      ...env,
      JOIN_DEPS: { store: async () => withThrottleTx(busy) },
    } as EnvWithJoin;
    const res = await start({ headers: activated }, createMemorySessionStore(), bindings);
    expect(res.status).toBe(429);
    expect(info).toHaveBeenCalledExactlyOnceWith({
      event: "join_oauth_start",
      result: "rate_limited",
      source: null,
    });
  });

  it("logs an ID-shaped or unknown source only as other", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    for (const raw of ["123456789012345678", "0b9f3c1e-2a4d-4c8b-9e7f-1a2b3c4d5e6f", "partner"]) {
      await start({ headers: activated, query: `?source=${raw}` });
    }
    expect(info.mock.calls.map(([line]) => line)).toEqual(
      Array(3).fill({ event: "join_oauth_start", result: "started", source: "other" }),
    );
  });

  it("names an outage or setup failure as unavailable and rethrows it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const outage = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    const setupBug = new Error("store setup failed");
    const bindings: EnvWithJoin = {
      ...env,
      JOIN_DEPS: { store: async () => Promise.reject(outage) },
    } as EnvWithJoin;
    await expect(
      start(
        { headers: activated, query: "?source=seo_deals" },
        createMemorySessionStore(),
        bindings,
      ),
    ).rejects.toBe(outage);
    await expect(
      startDiscordJoin(
        new Request(`${env.APP_URL}/join/discord`, { headers: activated }),
        env,
        async () => {
          throw setupBug;
        },
      ),
    ).rejects.toBe(setupBug);
    expect(info.mock.calls.map(([line]) => line)).toEqual([
      { event: "join_oauth_start", result: "unavailable", source: "seo_deals" },
      { event: "join_oauth_start", result: "unavailable", source: null },
    ]);
  });

  it("names a failed redirect build as unavailable, not started", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const bindings = { ...env, SESSION_SECRET: "" } as Env;
    await expect(
      start(
        { headers: activated, query: "?source=seo_deals" },
        createMemorySessionStore(),
        bindings,
      ),
    ).rejects.toThrow();
    expect(info).toHaveBeenCalledExactlyOnceWith({
      event: "join_oauth_start",
      result: "unavailable",
      source: "seo_deals",
    });
  });
});
