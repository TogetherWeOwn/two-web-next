import { globSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withLiveCounts } from "../src/counts";
import { profiles, users } from "../src/db/schema";
import { factsFor, type LiveFeed } from "../src/discord-live/feed";
import type { LiveReading } from "../src/discord-live/hub";
import { liveWidget } from "../src/discord-live/join";
import { ageLabel, SOCKET_PATH } from "../src/discord-live/page";
import { announceSiteChange, livePage, liveViewer, readLive } from "../src/discord-live/reader";
import { handleLiveRequest } from "../src/discord-live/route";
import { voiceView } from "../src/discord-live/view";
import type { Env } from "../src/env";
import { cachedDiscordEventsSource } from "../src/events/discord-transients-cached";
import { discordEventsSource } from "../src/events/discord-transients-source";
import { memberReadResponse } from "../src/member-reads";
import { SESSION_COOKIE } from "../src/session-cookie";
import {
  botFeed,
  feedRequest,
  FRIEND,
  GUILD,
  liveEnv,
  ME,
  STRANGER,
} from "./fixtures/discord-live";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

vi.mock("../src/events/discord-transients-cached");

function reading(viewerId: string | null, overrides = {}, age = {}): LiveReading {
  const facts = factsFor(botFeed(overrides) as LiveFeed, viewerId);
  return { rev: "r1", eventsRev: "e1", facts, freshness: "fresh", ageMs: 4_000, ...age };
}
const down: LiveReading = { rev: "r2", eventsRev: "e2", facts: null };
const never = async (): Promise<never> => {
  throw new Error("This page needs no database");
};

describe("reading the hub", () => {
  it("is off without a binding and says it is down when the hub fails or hangs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readLive({ DISCORD_GUILD_ID: GUILD }, null)).toBeNull();
    await announceSiteChange({ DISCORD_GUILD_ID: GUILD });
    expect(warn).not.toHaveBeenCalled();
    const gone = { rev: "", eventsRev: "", facts: null };
    expect(await readLive(liveEnv(never), null)).toEqual(gone);
    vi.useFakeTimers();
    const hung = readLive(
      liveEnv(() => new Promise(() => {})),
      null,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    expect(await hung).toEqual(gone);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("personalises only for members and gives the browser no facts", () => {
    expect(liveViewer({ session: { userId: ME, member: true } })).toBe(ME);
    expect(liveViewer({ session: { userId: ME, member: false } })).toBeNull();
    expect(liveViewer({ session: null })).toBeNull();
    expect(livePage(reading(ME))).toEqual({ rev: "r1", ageMs: 4_000 });
    expect(livePage(down)).toEqual({ rev: "r2", ageMs: null });
    expect(livePage(null)).toBeNull();
  });
});

describe("the live routes", () => {
  const hub = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
  const store = { get: vi.fn() };
  const env = {
    APP_URL: "https://site.example",
    DISCORD_GUILD_ID: GUILD,
    SESSION_SECRET: "synthetic-session-secret-of-32-bytes",
    SESSION_STORE: store,
    LIVE_HUB: { getByName: () => ({ fetch: hub }) },
  } as unknown as Env;
  const socket = (headers: Record<string, string> = {}) =>
    new Request(`https://site.example${SOCKET_PATH}`, {
      headers: { Upgrade: "websocket", Origin: "https://site.example", ...headers },
    });

  it("leaves other paths alone and answers 503 while live data is off", async () => {
    expect(await handleLiveRequest(new Request("https://site.example/"), env)).toBeNull();
    const { LIVE_HUB: _, ...off } = env;
    expect((await handleLiveRequest(socket(), off as Env))?.status).toBe(503);
    expect((await handleLiveRequest(feedRequest(botFeed()), off as Env))?.status).toBe(503);
  });

  it("passes the bot's post through and refuses other methods", async () => {
    const post = feedRequest(botFeed());
    expect((await handleLiveRequest(post, env))?.status).toBe(204);
    expect(hub).toHaveBeenLastCalledWith(post);
    expect((await handleLiveRequest(new Request(post.url), env))?.status).toBe(405);
  });

  it("opens a socket for this site only, and never takes the viewer from the request", async () => {
    hub.mockClear();
    const plain = new Request(`https://site.example${SOCKET_PATH}`);
    expect((await handleLiveRequest(plain, env))?.status).toBe(426);
    const foreign = socket({ Origin: "https://other.example" });
    expect((await handleLiveRequest(foreign, env))?.status).toBe(403);
    expect(hub).not.toHaveBeenCalled();
    await handleLiveRequest(socket({ "X-Live-Viewer": ME }), env);
    expect(hub.mock.lastCall![0].headers.has("X-Live-Viewer")).toBe(false);
    // A cookie that is no session of ours opens a visitor's socket.
    await handleLiveRequest(socket({ Cookie: `${SESSION_COOKIE}=forged` }), env);
    expect(hub.mock.lastCall![0].headers.has("X-Live-Viewer")).toBe(false);
    expect(hub).toHaveBeenCalledTimes(2);
    // The hub counts sockets by the address Cloudflare saw, not by one the caller claims.
    const claimed = { "X-Live-Client": "192.0.2.9", "CF-Connecting-IP": "192.0.2.1" };
    await handleLiveRequest(socket(claimed), env);
    expect(hub.mock.lastCall![0].headers.get("X-Live-Client")).toBe("192.0.2.1");
  });

  it("answers 503 when the hub is unreachable", async () => {
    hub.mockRejectedValueOnce(new Error("reset"));
    expect((await handleLiveRequest(socket(), env))?.status).toBe(503);
  });
});

describe("numbers on a page", () => {
  const stored = {
    counts: {
      memberCount: 50,
      onlineCount: null,
      ranks: [{ key: "prospect", label: "Prospect", memberCount: 2 }],
    },
    countsSnapshot: null,
  } as unknown as Parameters<typeof withLiveCounts>[0];

  it("prefers live counts and keeps stored ones that the bot does not know", () => {
    const live = withLiveCounts(stored, reading(null));
    expect(live.counts).toMatchObject({ memberCount: 54, onlineCount: 21 });
    expect(live.counts.ranks[0]!.memberCount).toBe(3);
    expect(live.countsSnapshot).toMatchObject({ stale: false });
    const noRanks = { counts: { members: 54, online: null, ranks: null } };
    const partial = withLiveCounts(stored, reading(null, noRanks, { freshness: "frozen" }));
    expect(partial.counts).toMatchObject({ memberCount: 54, onlineCount: null });
    expect(partial.counts.ranks[0]!.memberCount).toBe(2);
    expect(partial.countsSnapshot).toMatchObject({ stale: true });
    const unknown = { counts: { members: null, online: 21, ranks: null } };
    for (const live of [null, down, reading(null, unknown)])
      expect(withLiveCounts(stored, live)).toBe(stored);
  });

  it("gives the join page the open rooms and who is online, or nothing", () => {
    expect(liveWidget(reading(null))).toMatchObject({
      widgetSnapshot: { presenceCount: 21, channels: [{ name: "Raid 1" }] },
      widgetStale: false,
    });
    const offline = { counts: { members: 54, online: null, ranks: null } };
    for (const live of [null, down, reading(null, offline), reading(ME)])
      expect(liveWidget(live)).toBeNull();
  });

  it("puts the live component on every page that loads live data", () => {
    const live = globSync("web/src/routes/**/+page.server.ts").filter((path) =>
      readFileSync(path, "utf8").includes("livePage("),
    );
    expect(live.length).toBeGreaterThan(2);
    for (const path of live) {
      const page = readFileSync(path.replace(".server.ts", ".svelte"), "utf8");
      expect(page, path).toContain("<LiveFeed live={data.live} />");
    }
  });

  it("labels an age in seconds, then minutes", () => {
    expect([-5, 0, 59_999, 60_000, 185_000].map(ageLabel)).toEqual([
      "0 s",
      "0 s",
      "59 s",
      "1 min",
      "3 min",
    ]);
  });
});

describe("Discord's scheduled events", () => {
  const event = {
    id: "700",
    name: "Synthetic Night",
    description: null,
    status: 1,
    scheduled_start_time: "2026-11-05T20:00:00Z",
    scheduled_end_time: null,
    entity_metadata: { location: "Raid 1" },
  };
  const now = new Date("2026-11-03T19:04:15Z");

  it("come from the feed, and from Discord itself while the feed has none", async () => {
    const upcoming = vi.fn(async () => []);
    vi.mocked(cachedDiscordEventsSource).mockReturnValue({ upcoming, lastReadFailed: () => true });
    const env = {} as Env;
    const fed = discordEventsSource(env, reading(null, { scheduled_events: [event] }));
    expect(await fed.upcoming(now)).toMatchObject([{ discordId: "700", title: "Synthetic Night" }]);
    expect(fed.lastReadFailed()).toBe(false);
    expect(upcoming).not.toHaveBeenCalled();
    for (const live of [null, down, reading(null, { scheduled_events: null })]) {
      const source = discordEventsSource(env, live);
      expect(await source.upcoming(now)).toEqual([]);
      expect(source.lastReadFailed()).toBe(true);
    }
    expect(upcoming).toHaveBeenCalledTimes(3);
  });
});

describe("voice rooms on a page", () => {
  it("says off, down and visitor views without a database", async () => {
    expect(await voiceView(null, true, never)).toBeUndefined();
    expect(await voiceView(down, true, never)).toEqual({ audience: "member", snapshot: null });
    // The page and the feed disagree about who is looking, so it shows neither.
    expect(await voiceView(reading(null), true, never)).toEqual({
      audience: "member",
      snapshot: null,
    });
    expect(await voiceView(reading(null), false, never)).toEqual({
      audience: "guest",
      snapshot: { freshness: "fresh", ageMs: 4_000, count: 5, rooms: ["Raid 1"] },
    });
  });

  describe.skipIf(!process.env.DATABASE_URL)("with names", () => {
    let fixture: MemberDataFixture;
    beforeAll(async () => {
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
      await fixture.db.insert(users).values([
        { id: ME, username: "synth-me" },
        { id: FRIEND, username: "synth-friend" },
      ]);
      await fixture.db.insert(profiles).values({ userId: FRIEND, leaderboardOptOut: true });
    });
    afterAll(() => fixture?.dispose());

    it("counts everyone, names only site members who allow it, and records whose names it showed", async () => {
      const recorded: string[][] = [];
      const response = await memberReadResponse(
        { method: "GET", route: "/" },
        () => ({ viewer: STRANGER, resource: "member", action: "list", route: "home" }),
        async (entry) => {
          recorded.push([...entry.subjectUserIds]);
          return true;
        },
        async () => Response.json(await voiceView(reading(ME), true, async () => fixture.db)),
      );
      expect(await response.json()).toMatchObject({
        audience: "member",
        snapshot: { rooms: [{ name: "Raid 1", count: 3, occupants: [{ name: "synth-me" }] }] },
      });
      expect(recorded).toEqual([[ME, FRIEND]]);
    });
  });
});
