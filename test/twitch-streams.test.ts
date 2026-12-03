import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fetchTwitchStreams,
  liveTwitchStreams,
  refreshTwitchStreams,
} from "../src/games/twitch-streams";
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

const STREAM = {
  user_login: "caster_1",
  user_name: "Caster",
  title: "t".repeat(200),
  viewer_count: 12,
  started_at: "2026-12-03T10:00:00Z",
  language: "en",
  thumbnail_url:
    "https://static-cdn.jtvnw.net/previews-ttv/live_user_caster_1-{width}x{height}.jpg",
};
const twitchRoutes = (): Route[] => [
  [/oauth2\/token$/, json({ access_token: "tok", expires_in: 3600 })],
  [/helix\/games\?igdb_id=7$/, json({ data: [{ id: "555" }] })],
  [/helix\/streams\?game_id=555&type=live&first=6$/, json({ data: [STREAM] })],
];
const creds = { TWITCH_CLIENT_ID: "client", TWITCH_CLIENT_SECRET: "secret" };

describe("Twitch streams", () => {
  it("resolves the Twitch game by IGDB id and trims stream fields", async () => {
    const { fetcher, calls } = fakeFetch(twitchRoutes());
    const live = await fetchTwitchStreams({ ...creds, TWITCH_CLIENT_ID: "a" }, 7, null, fetcher);
    expect(live.gameId).toBe("555");
    expect(live.streams[0]).toMatchObject({ login: "caster_1", viewers: 12, language: "en" });
    expect(live.streams[0]!.title).toHaveLength(140);
    expect(calls).toHaveLength(3);
  });

  it("skips the game lookup when the id is cached and drops a rejected token", async () => {
    const { fetcher, calls } = fakeFetch(twitchRoutes());
    await fetchTwitchStreams({ ...creds, TWITCH_CLIENT_ID: "b" }, 7, "555", fetcher);
    expect(calls.some((url) => url.includes("helix/games"))).toBe(false);
    const expired = fakeFetch([[/helix\/streams/, json({}, 401)], ...twitchRoutes()]);
    const env = { ...creds, TWITCH_CLIENT_ID: "b" };
    await expect(fetchTwitchStreams(env, 7, "555", expired.fetcher)).rejects.toThrow("status 401");
    await expect(fetchTwitchStreams(env, 7, "555", expired.fetcher)).rejects.toThrow("status 401");
    expect(expired.calls.filter((url) => url.endsWith("oauth2/token"))).toHaveLength(1);
  });

  it("returns no streams when Twitch has no game for the IGDB id", async () => {
    const { fetcher } = fakeFetch([twitchRoutes()[0]!, [/helix\/games/, json({ data: [] })]]);
    expect(await fetchTwitchStreams({ ...creds, TWITCH_CLIENT_ID: "c" }, 7, null, fetcher)).toEqual(
      {
        gameId: null,
        streams: [],
      },
    );
  });
  it("keeps a refresh's own token when another refresh gets a 401", async () => {
    const env = { ...creds, TWITCH_CLIENT_ID: "race" };
    await fetchTwitchStreams(env, 7, "555", fakeFetch(twitchRoutes()).fetcher);
    let streamCalls = 0;
    const { fetcher } = fakeFetch([
      [/helix\/streams/, () => (streamCalls++ === 0 ? json({}, 401)() : json({ data: [] })())],
      ...twitchRoutes(),
    ]);
    const [first, second] = await Promise.allSettled([
      fetchTwitchStreams(env, 7, null, fetcher),
      fetchTwitchStreams(env, 7, null, fetcher),
    ]);
    expect(first).toMatchObject({ status: "rejected", reason: { message: "status 401" } });
    expect(second).toEqual({ status: "fulfilled", value: { gameId: "555", streams: [] } });
  });
});

describe("flag off", () => {
  it("reads and schedules nothing while off or for an invalid IGDB id", async () => {
    const boom = (() => {
      throw new Error("touched");
    }) as never;
    for (const flag of [undefined, "false", "TRUE"])
      expect(
        await liveTwitchStreams(boom, { GAME_EXTRAS_ENABLED: flag, ...creds }, 7, boom),
      ).toBeNull();
    for (const igdbId of [0, 1.5, 2 ** 31])
      expect(
        await liveTwitchStreams(boom, { GAME_EXTRAS_ENABLED: "true" }, igdbId, boom),
      ).toBeNull();
  });
});

const raw = process.env.DATABASE_URL ?? "postgres://agent_test@agent-testdb:5432/postgres";

describe("Postgres Twitch cache", () => {
  let fixture: MemberDataFixture;
  const on = { GAME_EXTRAS_ENABLED: "true", ...creds, TWITCH_CLIENT_ID: "pg" };
  beforeAll(async () => {
    fixture = await createMemberDataFixture(raw, { max: 2 });
    await fixture.client`insert into games (igdb_id, slug) values (7, 'seven')`;
  }, 30_000);
  afterAll(() => fixture?.dispose());

  it("caches live streams and the resolved Twitch game for a catalog game", async () => {
    const sql = fixture.client;
    const { fetcher } = fakeFetch(twitchRoutes());
    const deferred: Promise<unknown>[] = [];
    expect(await liveTwitchStreams(sql, on, 7, (task) => deferred.push(task), fetcher)).toBeNull();
    await Promise.all(deferred);
    const streams = await liveTwitchStreams(sql, on, 7, () => expect.unreachable(), fetcher);
    expect(streams).toEqual([expect.objectContaining({ login: "caster_1", viewers: 12 })]);
    const [row] = await sql`select twitch_game_id from game_twitch_streams where igdb_id = 7`;
    expect(row?.twitch_game_id).toBe("555");
  });

  it("drops a late completion after its claim expired", async () => {
    const sql = fixture.client;
    const expire = () =>
      sql`update game_twitch_streams set refresh_after = now() - interval '1 second'`;
    await expire();
    expect(await refreshTwitchStreams(sql, on, 7, fakeFetch(twitchRoutes()).fetcher)).toBe(true);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    const { fetcher } = fakeFetch([[/helix\/streams/, json({ data: [] })], ...twitchRoutes()]);
    await expire();
    const late = refreshTwitchStreams(sql, on, 7, (async (...args) => {
      entered();
      return gate.then(() => fetcher(...args));
    }) as typeof fetch);
    await started;
    await expire();
    expect(await refreshTwitchStreams(sql, on, 7, fakeFetch([]).fetcher)).toBe(true);
    release();
    expect(await late).toBe(true);
    const [row] =
      await sql`select jsonb_array_length(streams) as n from game_twitch_streams where igdb_id = 7`;
    expect(row?.n).toBe(1);
  });
});
