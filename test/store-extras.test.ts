import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RECONCILE_CRON } from "../src/jobs/constants";
import {
  handleSteamStoreExtrasScheduled,
  refreshDueSteamStoreExtras,
  STORE_APPS_PER_RUN,
} from "../src/games/store-extras-job";
import {
  fetchSteamStoreExtras,
  RateLimitedError,
  refreshSteamStoreExtras,
  steamStoreExtras,
  viaDb,
} from "../src/games/store-extras";
import { STEAM_CALLS_PER_UTC_HOUR } from "../src/steam/provider";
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
  it("reads nothing while off or for an invalid app id", async () => {
    const boom = (() => {
      throw new Error("touched");
    }) as never;
    for (const flag of [undefined, "false", "TRUE"])
      expect(await steamStoreExtras(boom, { GAME_EXTRAS_ENABLED: flag }, 10)).toBeNull();
    for (const appId of [0, 1.5, 2 ** 32])
      expect(await steamStoreExtras(boom, { GAME_EXTRAS_ENABLED: "true" }, appId)).toBeNull();
  });

  it("reads a missing row once and never calls Steam from the request path", async () => {
    const read = vi.fn(async () => []);
    const fetcher = vi.spyOn(globalThis, "fetch");
    try {
      expect(await steamStoreExtras(read as never, { GAME_EXTRAS_ENABLED: "true" }, 10)).toBeNull();
      expect([read.mock.calls.length, fetcher.mock.calls.length]).toEqual([1, 0]);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("raises a Steam 429 on appdetails or the Deck report as a rate limit", async () => {
    const limited = () => new Response("", { status: 429, headers: { "retry-after": "120" } });
    for (const routes of [
      [[/appdetails/, limited]],
      [steamRoutes()[0]!, [/deckappcompatibility/, limited]],
    ] as Route[][]) {
      const error = await fetchSteamStoreExtras(10, fakeFetch(routes).fetcher).catch((e) => e);
      expect(error).toBeInstanceOf(RateLimitedError);
      expect(error.retryAfterSeconds).toBe(120);
    }
  });

  it("runs the refresh only on the ten-minute cron with the flag on", async () => {
    const run = (cron: string, flag?: string) =>
      handleSteamStoreExtrasScheduled({ cron } as never, { GAME_EXTRAS_ENABLED: flag } as never);
    await expect(run(RECONCILE_CRON)).resolves.toBeUndefined();
    await expect(run("0 0 * * *", "true")).resolves.toBeUndefined();
    await expect(run(RECONCILE_CRON, "true")).rejects.toThrow("missing DB configuration");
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
    expect(claims.sort()).toEqual(["lost_claim", "written"]);
    expect(calls.filter((url) => url.includes("appdetails"))).toHaveLength(1);
    const extras = await steamStoreExtras(sql, on, 10);
    expect(extras).toMatchObject({ deck: "verified", achievements: 42, dlc: [20, 30] });
    const [row] = await sql`select refresh_after > now() + interval '23 hours' as fresh
      from game_steam_store_details where app_id = 10`;
    expect(row?.fresh).toBe(true);
  });

  it("refreshes and serves the row through the request Drizzle client", async () => {
    const sql = viaDb(fixture.db);
    const { fetcher } = fakeFetch([
      [/appdetails\?appids=12&/, json({ 12: { success: true, data: APP } })],
    ]);
    expect(await refreshSteamStoreExtras(sql, 12, fetcher)).toBe("written");
    expect(await steamStoreExtras(sql, on, 12)).toEqual(await fetchSteamStoreExtras(12, fetcher));
  });

  it("backs off after a failed fetch without storing details", async () => {
    const sql = fixture.client;
    const down = fakeFetch([[/appdetails/, json({}, 503)]]);
    expect(await refreshSteamStoreExtras(sql, 11, down.fetcher)).toBe("retryable_failure");
    expect(await steamStoreExtras(sql, on, 11)).toBeNull();
    const [row] =
      await sql`select details, fetched_at, refresh_after > now() + interval '59 minutes' as backoff
      from game_steam_store_details where app_id = 11`;
    expect(row).toEqual({ details: null, fetched_at: null, backoff: true });
    expect(await refreshSteamStoreExtras(sql, 11, down.fetcher)).toBe("lost_claim");
  });

  it("drops a late completion after its claim expired", async () => {
    const sql = fixture.client;
    const expire = () =>
      sql`update game_steam_store_details set refresh_after = now() - interval '1 second'
        where app_id = 10`;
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
    expect(await refreshSteamStoreExtras(sql, 10, fakeFetch([]).fetcher)).toBe("retryable_failure");
    release();
    expect(await late).toBe("lost_claim");
    const [row] = await sql`select refresh_after < now() + interval '2 hours' as backoff
      from game_steam_store_details where app_id = 10`;
    expect(row?.backoff).toBe(true);
  });

  // Any app id gets store data; listed ids answer 429, and every call is recorded.
  function steamFor(limited: number[] = []) {
    const apps: number[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const id = Number(/appdetails\?appids=(\d+)&/.exec(String(input))?.[1]);
      if (!id) return new Response("", { status: 404 });
      apps.push(id);
      if (limited.includes(id))
        return new Response("", { status: 429, headers: { "retry-after": "120" } });
      return Response.json({ [id]: { success: true, data: APP } });
    }) as typeof fetch;
    return { fetcher, apps };
  }
  // Each budget test starts with no budget row and only its own catalog apps.
  const resetBudget = () =>
    fixture.client.unsafe(`delete from steam_api_budget;
      update games set allowlisted = false where igdb_id >= 900000`);
  const budget = async () =>
    (
      await fixture.client`select calls, coalesce(blocked_until > now() + interval '100 seconds', false)
      as blocked from steam_api_budget`
    )[0];

  it("refreshes due allowlisted apps one at a time from the shared Steam budget", async () => {
    const sql = fixture.client;
    await resetBudget();
    // IGDB ids sit above the seeded catalog (migration 1051).
    await sql`insert into games (igdb_id, slug, allowlisted, steam_app_id) values
      (900500, 'five-hundred', true, 500), (900501, 'five-oh-one', true, 501),
      (900502, 'five-oh-one-dup', true, 501), (900503, 'hidden', false, 503)`;
    const wait = vi.fn(async () => {});
    const steam = steamFor();
    expect(await refreshDueSteamStoreExtras(sql, steam.fetcher, wait)).toEqual({
      status: "completed",
      due: 2,
      written: 2,
      lost_claim: 0,
      retryable_failure: 0,
      rate_limited: 0,
    });
    expect([steam.apps, wait.mock.calls]).toEqual([[500, 501], [[1_000]]]);
    expect(await budget()).toEqual({ calls: 4, blocked: false });
    expect(await steamStoreExtras(sql, on, 501)).toMatchObject({ achievements: 42 });
    // Fresh rows spend no calls and no budget on the next run.
    expect(await refreshDueSteamStoreExtras(sql, steam.fetcher, wait)).toMatchObject({
      status: "no_due_work",
      due: 0,
      written: 0,
    });
    expect([steam.apps.length, await budget()]).toEqual([2, { calls: 4, blocked: false }]);
  });

  it("counts negative-cache writes, retry backoff and displaced leases separately", async () => {
    const sql = fixture.client;
    await resetBudget();
    await sql`insert into games (igdb_id, slug, allowlisted, steam_app_id) values
      (900510, 'missing-store-page', true, 510), (900511, 'upstream-failure', true, 511),
      (900512, 'lost-lease', true, 512)`;
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const id = url.searchParams.get("appids");
      if (id === "510") return Response.json({ 510: { success: false } });
      if (id === "512") {
        await sql`update game_steam_store_details set refresh_after = now() + interval '1 day'
          where app_id = 512`;
      }
      return Response.json({}, { status: 503 });
    };
    expect(await refreshDueSteamStoreExtras(sql, fetcher, async () => {})).toEqual({
      status: "completed",
      due: 3,
      written: 1,
      lost_claim: 1,
      retryable_failure: 1,
      rate_limited: 0,
    });
    const [row] = await sql`select details, fetched_at is not null as cached
      from game_steam_store_details where app_id = 510`;
    expect(row).toEqual({ details: null, cached: true });
  });

  it("reports due work held by an exhausted budget", async () => {
    const sql = fixture.client;
    await resetBudget();
    await sql`insert into games (igdb_id, slug, allowlisted, steam_app_id)
      values (900520, 'over-budget', true, 520)`;
    // Keep the reservation in the current budget hour even across a clock boundary.
    await sql`insert into steam_api_budget (hour, calls)
      values (floor(extract(epoch from now()) / 3600)::int + 1, ${STEAM_CALLS_PER_UTC_HOUR})`;
    const steam = steamFor();
    expect(await refreshDueSteamStoreExtras(sql, steam.fetcher)).toMatchObject({
      status: "budget_denied",
      due: 1,
      written: 0,
      rate_limited: 0,
    });
    expect(steam.apps).toEqual([]);
  });

  it("caps each run and stops every Steam caller on a 429", async () => {
    const sql = fixture.client;
    await resetBudget();
    const count = STORE_APPS_PER_RUN + 5;
    for (let id = 600; id < 600 + count; id++)
      await sql`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (${900_000 + id}, ${`app-${id}`}, true, ${id})`;
    const limited = steamFor([601]);
    expect(await refreshDueSteamStoreExtras(sql, limited.fetcher, async () => {})).toMatchObject({
      status: "rate_limited",
      due: STORE_APPS_PER_RUN,
      written: 1,
      rate_limited: 1,
    });
    expect(limited.apps).toEqual([600, 601]);
    expect(await budget()).toEqual({ calls: 2 * STORE_APPS_PER_RUN, blocked: true });
    // The 429 writes nothing to the row; its claim lapses on its own.
    const [row] = await sql`select details is null and refresh_after < now() + interval '2 minutes'
      as released from game_steam_store_details where app_id = 601`;
    expect(row?.released).toBe(true);
    // Blocked: no claim, no call, no budget.
    const steam = steamFor();
    expect(await refreshDueSteamStoreExtras(sql, steam.fetcher, async () => {})).toMatchObject({
      status: "rate_limited",
      due: STORE_APPS_PER_RUN,
      written: 0,
      rate_limited: 0,
    });
    expect(steam.apps).toEqual([]);
    await sql`update steam_api_budget set blocked_until = null`;
    expect(await refreshDueSteamStoreExtras(sql, steam.fetcher, async () => {})).toMatchObject({
      status: "completed",
      written: STORE_APPS_PER_RUN,
    });
    expect(steam.apps).toEqual(Array.from({ length: STORE_APPS_PER_RUN }, (_, i) => 602 + i));
  });

  it("stops reserved calls when another Steam caller is blocked mid-run", async () => {
    const sql = fixture.client;
    await resetBudget();
    await sql`insert into games (igdb_id, slug, allowlisted, steam_app_id)
      values (900700, 'app-700', true, 700), (900701, 'app-701', true, 701)`;
    const calls: string[] = [];
    // The first appdetails answer lands just as another job's 429 blocks the budget.
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      await sql`update steam_api_budget set blocked_until = now() + interval '5 minutes'`;
      const id = Number(/appids=(\d+)/.exec(url)?.[1]);
      return Response.json({ [id]: { success: true, data: APP } });
    }) as typeof fetch;
    expect(await refreshDueSteamStoreExtras(sql, fetcher, async () => {})).toMatchObject({
      status: "rate_limited",
      due: 2,
      written: 0,
      rate_limited: 1,
    });
    // No Deck call after the block, no later app, and no hour-long delay for the refused app.
    expect(calls).toEqual([expect.stringContaining("appdetails?appids=700&")]);
    const [row] = await sql`select details is null and refresh_after < now() + interval '2 minutes'
      as released from game_steam_store_details where app_id = 700`;
    expect(row?.released).toBe(true);
  });
});
