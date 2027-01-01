import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DROPPED_MS, FRESH_MS, FROZEN_MS } from "../src/discord-live/feed";
import { LiveHub, type LiveHubEnv } from "../src/discord-live/hub";
import { botFeed, feedRequest, FRIEND, GUILD, KEY, ME, STRANGER } from "./fixtures/discord-live";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const env = { DISCORD_GUILD_ID: GUILD, BOT_KEY_ID: KEY.id, BOT_SHARED_SECRET: KEY.secret };

/** The hub with one open page per viewer. `heard` lists the revisions a page was told. */
function hubWith(viewers: Array<string | null> = [], settings: LiveHubEnv = env) {
  const pages = viewers.map((viewerId) => {
    const heard: Array<{ rev: string; ageMs: number | null }> = [];
    let notify = () => {};
    const nextMessage = () =>
      new Promise<void>((resolve) => {
        notify = resolve;
      });
    const socket = {
      deserializeAttachment: () => viewerId,
      send(text: string) {
        heard.push(JSON.parse(text));
        notify();
      },
      close: vi.fn(),
    };
    return { heard, socket, nextMessage };
  });
  const ctx = { getWebSockets: () => pages.map(({ socket }) => socket) };
  const hub = new LiveHub(ctx as never, settings);
  const post = async (...args: Parameters<typeof feedRequest>) =>
    (await hub.fetch(feedRequest(...args))).status;
  return { hub, pages, post };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 3, 19, 4, 12) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows each viewer only what they may see and tells every open page", async () => {
  const { hub, pages, post } = hubWith([null, ME, FRIEND]);
  expect(await hub.read(ME)).toMatchObject({ facts: null });
  expect(await post(botFeed())).toBe(204);

  const guest = await hub.read(null);
  expect(guest.facts?.voice).toEqual({ audience: "guest", count: 5, rooms: ["Raid 1"] });
  expect(JSON.stringify(guest)).not.toMatch(/Officers|90000000000000020/);
  const member = await hub.read(ME);
  expect(member.facts?.voice).toMatchObject({
    audience: "member",
    rooms: [{ channelId: "11", name: "Raid 1", seats: 10, eventKey: "raid-night-1" }],
  });
  expect(JSON.stringify(member)).not.toContain("Officers");
  expect(JSON.stringify(await hub.read(FRIEND))).toContain("Officers");
  const readers = [null, ME, FRIEND];
  for (const [index, viewerId] of readers.entries())
    expect(pages[index]!.heard).toEqual([{ rev: (await hub.read(viewerId)).rev, ageMs: 0 }]);
});

it("changes a revision only for people who can see the change", async () => {
  const { hub, post } = hubWith();
  await post(botFeed());
  const before = {
    guest: await hub.read(null),
    me: await hub.read(ME),
    friend: await hub.read(FRIEND),
  };

  // One officer leaves a private room. The public total stays the same.
  const feed = botFeed({ seq: 1_001 });
  feed.voice.rooms[1]!.member_ids.pop();
  await post(feed);
  expect((await hub.read(null)).rev).toBe(before.guest.rev);
  expect((await hub.read(ME)).rev).toBe(before.me.rev);
  const friend = await hub.read(FRIEND);
  expect(friend.rev).not.toBe(before.friend.rev);
  expect(friend.eventsRev).toBe(before.friend.eventsRev);

  await post(botFeed({ seq: 1_002, scheduled_events: [{ id: "700" }] }));
  const guest = await hub.read(null);
  expect(guest.rev).not.toBe(before.guest.rev);
  expect(guest.eventsRev).not.toBe(before.guest.eventsRev);
});

it("tells members' pages at once when someone in voice hides", async () => {
  const { hub, post } = hubWith();
  await post(botFeed({ hidden_ids: [] }));
  const before = { guest: await hub.read(null), me: await hub.read(ME) };
  expect(before.me.facts?.voice).toMatchObject({
    rooms: [{ nameableIds: [ME, FRIEND, STRANGER] }],
  });
  await post(botFeed({ seq: 1_001, hidden_ids: [FRIEND] }));
  const me = await hub.read(ME);
  expect(me.rev).not.toBe(before.me.rev);
  // A site Worker that is a release behind, or rolled back, counts `memberIds`.
  expect(me.facts?.voice).toMatchObject({
    rooms: [{ memberIds: [ME, FRIEND, STRANGER], nameableIds: [ME, STRANGER] }],
  });
  expect((await hub.read(null)).rev).toBe(before.guest.rev);
});

it("gives visitors no number while few people are in voice", async () => {
  const { hub, post } = hubWith();
  const feed = botFeed();
  feed.voice.total_in_voice = 4;
  await post(feed);
  expect((await hub.read(null)).facts?.voice).toMatchObject({ count: null });
});

it("ages, freezes and drops the picture when the bot goes quiet, then recovers", async () => {
  const { hub, pages, post } = hubWith([null]);
  await post(botFeed());
  await vi.advanceTimersByTimeAsync(FRESH_MS);
  expect(await hub.read(null)).toMatchObject({ freshness: "aging", ageMs: FRESH_MS });
  const frozen = pages[0]!.nextMessage();
  await vi.advanceTimersByTimeAsync(FROZEN_MS - FRESH_MS);
  await frozen;
  expect(await hub.read(null)).toMatchObject({ freshness: "frozen" });
  const dropped = pages[0]!.nextMessage();
  await vi.advanceTimersByTimeAsync(DROPPED_MS - FROZEN_MS);
  await dropped;
  expect(await hub.read(null)).toMatchObject({ facts: null });

  // Fresh, frozen, dropped: the open page heard about each one by itself.
  const { heard } = pages[0]!;
  expect(heard.map(({ ageMs }) => ageMs)).toEqual([0, FROZEN_MS, null]);
  expect(new Set(heard.map(({ rev }) => rev)).size).toBe(3);

  await post(botFeed({ seq: 1_001 }));
  expect(heard.at(-1)).toEqual({ rev: heard[0]!.rev, ageMs: 0 });
});

it("ignores a post that arrives out of order", async () => {
  const { hub, pages, post } = hubWith([null]);
  await post(botFeed({ seq: 2_000 }));
  expect(await post(botFeed({ counts: { members: 1, online: 1, ranks: null } }))).toBe(204);
  expect((await hub.read(null)).facts?.counts.members).toBe(54);
  expect(pages[0]!.heard).toHaveLength(1);
});

it("tells open pages about a change on the site", async () => {
  const { hub, pages, post } = hubWith([null]);
  await post(botFeed());
  const before = await hub.read(null);
  await hub.siteChanged();
  const after = await hub.read(null);
  expect(after.eventsRev).not.toBe(before.eventsRev);
  expect(pages[0]!.heard.at(-1)?.rev).toBe(after.rev);
});

it("refuses an address that already holds its share of the sockets", async () => {
  const held = { "192.0.2.1": 50, "192.0.2.2": 49 } as Record<string, number>;
  const getWebSockets = (client?: string) => Array(client ? (held[client] ?? 0) : 99);
  const acceptWebSocket = vi.fn();
  vi.stubGlobal("WebSocketPair", function () {
    return [{}, { serializeAttachment() {}, deserializeAttachment: () => null, send() {} }];
  });
  // Node cannot build the 101 response that Workers can.
  vi.stubGlobal("Response", function (_: null, init: ResponseInit) {
    return init;
  });
  const hub = new LiveHub({ getWebSockets, acceptWebSocket } as never, env);
  const open = async (client: string) =>
    (
      await hub.fetch(
        new Request("https://site.example/api/discord-live/v1", {
          headers: { "X-Live-Client": client },
        }),
      )
    ).status;
  expect(await open("192.0.2.1")).toBe(429);
  expect(acceptWebSocket).not.toHaveBeenCalled();
  expect(await open("192.0.2.2")).toBe(101);
  expect(acceptWebSocket.mock.calls[0]![1]).toEqual(["192.0.2.2"]);
});

it("closes a page it cannot reach and still tells the others", async () => {
  const { pages, post } = hubWith([null, ME]);
  pages[0]!.socket.send = () => {
    throw new Error("gone");
  };
  expect(await post(botFeed())).toBe(204);
  expect(pages[0]!.socket.close).toHaveBeenCalledOnce();
  expect(pages[1]!.heard).toHaveLength(1);
});

it.each([
  ["another secret", botFeed(), { secret: "someone-elses-secret" }, 401],
  ["an old signature", botFeed(), { at: Date.UTC(2026, 10, 3, 19, 3, 11) }, 401],
  ["a malformed nonce", botFeed(), { nonce: "short" }, 401],
  ["another server", botFeed({ guild_id: "100000000000000901" }), {}, 400],
  ["an older format", botFeed({ v: 1 }), {}, 400],
  ["an oversized body", botFeed({ scheduled_events: ["x".repeat(1024 * 1024)] }), {}, 413],
])("refuses a post with %s", async (_, feed, signing, status) => {
  const { hub, post } = hubWith();
  expect(await post(feed, signing)).toBe(status);
  expect(await hub.read(null)).toMatchObject({ facts: null });
});

it("refuses every post until the bot's key is installed", async () => {
  const { post } = hubWith([], { DISCORD_GUILD_ID: GUILD });
  expect(await post(botFeed())).toBe(503);
});
