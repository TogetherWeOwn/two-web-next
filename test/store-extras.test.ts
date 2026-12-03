import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fetchSteamStoreExtras,
  refreshSteamStoreExtras,
  steamStoreExtras,
  viaDb,
} from "../src/games/store-extras";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

type Route = [RegExp, () => Response];
function fakeFetch(routes: Route[]) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const route = routes.find(([pattern]) => pattern.test(url));
    return route ? route[1]() : new Response("", { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

const APP = {
  platforms: { windows: true, mac: true, linux: false },
  pc_requirements: {
    minimum:
      "<strong>Minimum:</strong><br><ul><li><strong>OS:</strong> Windows&nbsp;10</li><li>Memory: 8 GB</li></ul>",
    recommended: `<h2>REQUIRED</h2><ul><li><b>GPU:</b> RTX &lt;script&gt; &amp; more</li><li>${"a".repeat(299)}\ud800😀\0</li></ul>`,
  },
  mac_requirements: [],
  supported_languages:
    "English<strong>*</strong>, French, German<strong>*</strong><br><strong>*</strong>languages with full audio support",
  categories: [{ id: 18 }, { id: 23 }],
  achievements: { total: 42 },
  dlc: [20, 30, 20],
  metacritic: { score: 88, url: "https://www.metacritic.com/game/pc/example" },
  price_overview: { final: 999 },
};
const steamRoutes = (app: unknown = APP): Route[] => [
  [/appdetails\?appids=10&/, json({ 10: { success: true, data: app } })],
  [/deckappcompatibility.*nAppID=10$/, json({ success: 1, results: { resolved_category: 3 } })],
];

describe("Steam store extras", () => {
  it("reads and schedules nothing while off or for an invalid app id", async () => {
    const boom = (() => {
      throw new Error("touched");
    }) as never;
    for (const flag of [undefined, "false", "TRUE"])
      expect(await steamStoreExtras(boom, { GAME_EXTRAS_ENABLED: flag }, 10, boom)).toBeNull();
    for (const appId of [0, 1.5, 2 ** 32])
      expect(await steamStoreExtras(boom, { GAME_EXTRAS_ENABLED: "true" }, appId, boom)).toBeNull();
  });

  it("holds request-client queries until the gate settles", async () => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const execute = vi.fn(async () => [{ ok: 1 }]);
    const pending = viaDb({ execute } as never, gate)`select 1`;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(execute).not.toHaveBeenCalled();
    open();
    expect(await pending).toEqual([{ ok: 1 }]);
  });

  it("refreshes a missing row through the refresh client only", async () => {
    const read = vi.fn(async () => []);
    const refresh = vi.fn(async () => []);
    const deferred: Promise<unknown>[] = [];
    const extras = await steamStoreExtras(
      read as never,
      { GAME_EXTRAS_ENABLED: "true" },
      10,
      (task) => deferred.push(task),
      fakeFetch([]).fetcher,
      refresh as never,
    );
    await Promise.all(deferred);
    expect([extras, read.mock.calls.length, refresh.mock.calls.length]).toEqual([null, 1, 1]);
  });

  it("maps appdetails and the Deck report without prices", async () => {
    const extras = await fetchSteamStoreExtras(10, fakeFetch(steamRoutes()).fetcher);
    expect(extras).toEqual({
      platforms: { windows: true, mac: true, linux: false },
      pcRequirements: {
        minimum: ["OS: Windows 10", "Memory: 8 GB"],
        recommended: ["REQUIRED", "GPU: RTX script & more", `${"a".repeat(299)}😀`],
      },
      macRequirements: null,
      languages: { interface: ["English", "French", "German"], audio: ["English", "German"] },
      controller: "partial",
      deck: "verified",
      achievements: 42,
      cloud: true,
      dlc: [20, 30],
      metacritic: { score: 88, url: "https://www.metacritic.com/game/pc/example" },
    });
  });

  it("returns null for a missing store page and tolerates a failed Deck report", async () => {
    const missing = fakeFetch([[/appdetails/, json({ 10: { success: false } })]]);
    expect(await fetchSteamStoreExtras(10, missing.fetcher)).toBeNull();
    const noDeck = fakeFetch(steamRoutes().slice(0, 1));
    expect((await fetchSteamStoreExtras(10, noDeck.fetcher))?.deck).toBeNull();
  });

  it("rejects malformed or foreign-linked store data", async () => {
    const bad = { ...APP, metacritic: { score: 88, url: "javascript:alert(1)" } };
    await expect(fetchSteamStoreExtras(10, fakeFetch(steamRoutes(bad)).fetcher)).rejects.toThrow(
      "invalid appdetails",
    );
    const down = fakeFetch([[/appdetails/, json({}, 503)]]);
    await expect(fetchSteamStoreExtras(10, down.fetcher)).rejects.toThrow("status 503");
  });
});

const raw = process.env.DATABASE_URL ?? "postgres://agent_test@agent-testdb:5432/postgres";

describe("Postgres extras cache", () => {
  let fixture: MemberDataFixture;
  const on = { GAME_EXTRAS_ENABLED: "true" };
  beforeAll(async () => {
    fixture = await createMemberDataFixture(raw, { max: 2 });
  }, 30_000);
  afterAll(() => fixture?.dispose());

  it("lets one of two racing refreshes call Steam, then serves the cached row", async () => {
    const sql = fixture.client;
    const { fetcher, calls } = fakeFetch(steamRoutes());
    const claims = await Promise.all([
      refreshSteamStoreExtras(sql, 10, fetcher),
      refreshSteamStoreExtras(sql, 10, fetcher),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(calls.filter((url) => url.includes("appdetails"))).toHaveLength(1);
    const deferred: Promise<unknown>[] = [];
    const extras = await steamStoreExtras(sql, on, 10, (task) => deferred.push(task), fetcher);
    expect(extras).toMatchObject({ deck: "verified", achievements: 42, dlc: [20, 30] });
    expect(deferred).toHaveLength(0);
    const [row] = await sql`select refresh_after > now() + interval '23 hours' as fresh
      from game_steam_store_details where app_id = 10`;
    expect(row?.fresh).toBe(true);
  });

  it("refreshes and serves the row through the request Drizzle client", async () => {
    const sql = viaDb(fixture.db);
    const { fetcher } = fakeFetch([
      [/appdetails\?appids=12&/, json({ 12: { success: true, data: APP } })],
    ]);
    expect(await refreshSteamStoreExtras(sql, 12, fetcher)).toBe(true);
    const deferred: Promise<unknown>[] = [];
    expect(await steamStoreExtras(sql, on, 12, (task) => deferred.push(task), fetcher)).toEqual(
      await fetchSteamStoreExtras(12, fetcher),
    );
    expect(deferred).toHaveLength(0);
  });

  it("backs off after a failed fetch without storing details", async () => {
    const sql = fixture.client;
    const down = fakeFetch([[/appdetails/, json({}, 503)]]);
    const deferred: Promise<unknown>[] = [];
    expect(
      await steamStoreExtras(sql, on, 11, (task) => deferred.push(task), down.fetcher),
    ).toBeNull();
    await Promise.all(deferred);
    const [row] =
      await sql`select details, fetched_at, refresh_after > now() + interval '14 minutes' as backoff
      from game_steam_store_details where app_id = 11`;
    expect(row).toEqual({ details: null, fetched_at: null, backoff: true });
    expect(await refreshSteamStoreExtras(sql, 11, down.fetcher)).toBe(false);
  });

  it("drops a late completion after its claim expired", async () => {
    const sql = fixture.client;
    const expire = () =>
      sql`update game_steam_store_details set refresh_after = now() - interval '1 second'`;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    const { fetcher } = fakeFetch(steamRoutes());
    const slow = (async (...args) => {
      entered();
      return gate.then(() => fetcher(...args));
    }) as typeof fetch;
    await expire();
    const late = refreshSteamStoreExtras(sql, 10, slow);
    await started;
    await expire();
    expect(await refreshSteamStoreExtras(sql, 10, fakeFetch([]).fetcher)).toBe(true);
    release();
    expect(await late).toBe(true);
    const [row] = await sql`select refresh_after < now() + interval '1 hour' as backoff
      from game_steam_store_details where app_id = 10`;
    expect(row?.backoff).toBe(true);
  });
});
