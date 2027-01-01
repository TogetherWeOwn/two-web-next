import { globSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvWithAdminDb } from "../src/admin/db";
import { events } from "../src/db/admin-schema";
import { profiles, users } from "../src/db/schema";
import { factsFor, type LiveFeed } from "../src/discord-live/feed";
import { LIVE_ISLAND } from "../src/discord-live/page";
import { prepareKitHomePanels } from "../src/kit-home-panels";
import { memberReadResponse } from "../src/member-reads";
import { botFeed, FRIEND, liveEnv, ME, STRANGER } from "./fixtures/discord-live";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

type PageLoad = (event: unknown) => Promise<Record<string, unknown>>;

const runtime = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", () => runtime);

const APP = "https://next.example.test";
const VIEWER = "900000000000000299";
const EVENT_KEY = "01J5V000000000000000000021";
const HOME = "web/src/routes/+page";
const EVENT = "web/src/routes/e/[key]/+page";
const NO_PROFILE = "900000000000000298";
const ELSEWHERE = "900000000000000297";
const IN_VOICE = [
  { id: ME, username: "synth-shown", avatar: "aaaa1111" },
  { id: FRIEND, username: "synth-hid-in-discord", avatar: "bbbb2222" },
  { id: STRANGER, username: "synth-hid-on-site", avatar: "cccc3333" },
  { id: NO_PROFILE, username: "synth-no-profile", avatar: "dddd4444" },
  { id: ELSEWHERE, username: "synth-in-another-room", avatar: "eeee5555" },
];
const member = { userId: VIEWER, username: "viewer", avatar: null, member: true, moderator: false };
const viewers = {
  member: { status: "authenticated", session: member },
  "signed-in guest": { status: "authenticated", session: { ...member, member: false } },
  visitor: { status: "guest", session: null },
};

it("covers every page that shows voice rooms", () => {
  const pages = globSync("web/src/routes/**/+page.server.ts").filter((path) =>
    readFileSync(path, "utf8").includes("voiceView("),
  );
  expect(pages.sort()).toEqual([`${HOME}.server.ts`, `${EVENT}.server.ts`].sort());
});

describe.skipIf(!process.env.DATABASE_URL)("people in voice on a page", () => {
  let fixture: MemberDataFixture;
  const render: Record<string, RenderPage> = {};
  const cleanups: (() => void)[] = [];
  /** What the bot knows about hides, how old its picture is, and which hub release passes it on. */
  let picture: {
    hidden_ids?: string[] | null;
    freshness?: "frozen";
    oldHub?: true;
    /** Authoritative Bot DB hides when different from the hub's cached picture. */
    botHidden?: string[] | null;
    botDown?: true;
    driftDuringRead?: true;
  } = {};
  let botRevReads = 0;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    // Only the bot knows who hides in Discord, so the site alone sees nothing wrong with FRIEND.
    await fixture.db
      .insert(users)
      .values([...IN_VOICE, { id: VIEWER, username: member.username, avatar: null }]);
    await fixture.db
      .insert(profiles)
      .values([
        { userId: ME },
        { userId: FRIEND },
        { userId: STRANGER, leaderboardOptOut: true },
        { userId: ELSEWHERE },
      ]);
    await fixture.db.insert(events).values({
      eventKey: EVENT_KEY,
      title: "Synthetic Raid",
      startsAt: new Date(Date.now() + 3_600_000),
      endsAt: new Date(Date.now() + 7_200_000),
      status: "published",
    });
    const { voice } = botFeed();
    const [room, , away] = voice.rooms;
    room!.event_key = EVENT_KEY;
    room!.member_ids = [ME, FRIEND, STRANGER, NO_PROFILE];
    voice.rooms.push({
      ...away!,
      channel_id: "14",
      name: "Lounge",
      afk: false,
      member_ids: [ELSEWHERE],
    });
    voice.total_in_voice = 6;
    runtime.env = {
      APP_URL: APP,
      DISCORD_INVITE_URL: "https://discord.gg/example",
      ADMIN_DB: fixture.db,
      BOT_READS: drizzle(async (statement) => {
        if (picture.botDown) throw new Error("Bot DB unavailable");
        const hidden = picture.botHidden !== undefined ? picture.botHidden : picture.hidden_ids;
        if (hidden == null) return { rows: [] };
        if (statement.includes("hidden.member_id")) {
          botRevReads = 0;
          const base = { guild_id: liveEnv(() => null).DISCORD_GUILD_ID, hides_revision: "1" };
          return {
            rows:
              hidden.length === 0
                ? [{ ...base, member_id: null }]
                : hidden.map((member_id) => ({ ...base, member_id })),
          };
        }
        botRevReads += 1;
        return {
          rows: [
            {
              guild_id: liveEnv(() => null).DISCORD_GUILD_ID,
              hides_revision: picture.driftDuringRead && botRevReads >= 1 ? "2" : "1",
            },
          ],
        };
      }),
      ...liveEnv((viewerId) => {
        const { freshness = "fresh", oldHub, ...hides } = picture;
        const facts = factsFor(botFeed({ voice, ...hides }) as LiveFeed, viewerId);
        // A deploy moves the site Worker first, so its pages read the released hub for a while.
        if (oldHub && facts.voice.audience === "member")
          facts.voice.rooms = [
            {
              channelId: "11",
              name: "Raid 1",
              memberIds: room!.member_ids,
              occupiedSince: null,
              seats: null,
              eventKey: EVENT_KEY,
            },
          ];
        return { rev: "r1", eventsRev: "e1", facts, freshness, ageMs: 0 };
      }),
    };
    for (const page of [HOME, EVENT]) {
      const { renderPage, cleanup } = await createKitSsrRenderer(`${page}.svelte`);
      render[page] = renderPage;
      cleanups.push(cleanup);
    }
  });
  afterAll(async () => {
    for (const cleanup of cleanups) cleanup();
    await fixture?.dispose();
  });

  beforeEach(() => {
    picture = {};
  });

  /** The page's own load and markup, as a browser gets them, and whom the access log names. */
  async function open(page: string, viewer: keyof typeof viewers, headers: HeadersInit) {
    const url = new URL(page === HOME ? "/" : `/e/${EVENT_KEY}`, APP);
    const request = new Request(url, { headers });
    const { session } = viewers[viewer];
    const env = runtime.env as unknown as EnvWithAdminDb;
    const homePanels =
      page === HOME &&
      (await prepareKitHomePanels(env, request, Promise.resolve(session?.member ? VIEWER : null)));
    const { load } = await vi.importActual<{ load: PageLoad }>(`../${page}.server.ts`);
    const logged: string[] = [];
    const route = page === HOME ? "home" : "events.page";
    const response = await memberReadResponse(
      { method: "GET", route },
      { viewer: session?.userId ?? null, resource: "member", action: "list", route },
      async (entry) => {
        logged.push(...entry.subjectUserIds);
        return true;
      },
      async () => {
        const data = await load({
          url,
          request,
          params: { key: EVENT_KEY },
          locals: { ...viewers[viewer], homePanels },
          cookies: { get: () => undefined, delete: () => {} },
          setHeaders: () => {},
        });
        return new Response(render[page]!(data));
      },
    );
    expect(response.status).toBe(200);
    return { html: await response.text(), logged };
  }

  /** Counted in the room, and otherwise nowhere on the page. */
  function expectUnnamed(html: string, people: typeof IN_VOICE) {
    for (const { id, username, avatar } of people)
      for (const part of [id, username, avatar]) expect(html).not.toContain(part);
  }

  describe.each([
    ["opened", {}],
    ["fetched by the live update", { accept: "text/html", "x-two-island": LIVE_ISLAND }],
  ])("%s", (_, headers) => {
    it.each([
      [HOME, "member", "4 people"],
      [EVENT, "member", "4 people"],
      [HOME, "signed-in guest", "6 in voice"],
      [EVENT, "signed-in guest", "6 in voice"],
      [HOME, "visitor", "6 in voice"],
      [EVENT, "visitor", "6 in voice"],
    ] as const)(
      "%s shows a %s how many, and nobody's name or picture",
      async (page, viewer, count) => {
        const { html, logged } = await open(page, viewer, headers);
        expect(html).toContain(count);
        expect(html.includes("Raid 1")).toBe(viewer === "member");
        expect(html).not.toMatch(
          /directory-avatar|cdn\.discordapp\.com\/avatars|sharing their names/,
        );
        expectUnnamed(html, IN_VOICE);
        expect(logged).toEqual([]);
      },
    );

    it.each([
      [HOME, [ME, ELSEWHERE]],
      [EVENT, [ME]],
    ])("%s names only members in its rooms whom nothing hides", async (page, shown) => {
      picture = { hidden_ids: [FRIEND] };
      const { html, logged } = await open(page, "member", headers);
      expect(html).toContain("4 people");
      for (const { id, username } of IN_VOICE)
        if (shown.includes(id)) expect(html).toContain(username);
      expectUnnamed(
        html,
        IN_VOICE.filter(({ id }) => !shown.includes(id)),
      );
      expect(logged.sort()).toEqual([...shown].sort());
    });

    it.each([
      ["the bot cannot tell who is hidden", { hidden_ids: null }],
      ["the picture is frozen", { hidden_ids: [], freshness: "frozen" as const }],
      ["the hub is a release behind", { oldHub: true as const }],
      ["the bot DB is unavailable", { hidden_ids: [], botDown: true as const }],
    ])("names nobody while %s", async (_, unknown) => {
      picture = unknown;
      for (const page of [HOME, EVENT]) {
        const { html, logged } = await open(page, "member", headers);
        expect(html).toContain("4 people");
        expectUnnamed(html, IN_VOICE);
        expect(logged).toEqual([]);
      }
    });

    it.each([
      [HOME, [ME, ELSEWHERE]],
      [EVENT, [ME]],
    ])(
      "%s excludes a member hidden in the bot DB even when the hub picture is stale",
      async (page, shown) => {
        picture = { hidden_ids: [], botHidden: [FRIEND] };
        const { html, logged } = await open(page, "member", headers);
        expect(html).toContain("4 people");
        for (const { id, username } of IN_VOICE)
          if (shown.includes(id)) expect(html).toContain(username);
        expectUnnamed(
          html,
          IN_VOICE.filter(({ id }) => !shown.includes(id)),
        );
        expect(logged.sort()).toEqual([...shown].sort());
      },
    );

    it("refuses the page with an empty audit log when bot hide revision drifts during name lookup", async () => {
      picture = { hidden_ids: [], botHidden: [], driftDuringRead: true };
      const url = new URL("/", APP);
      const request = new Request(url, { headers });
      const env = runtime.env as unknown as EnvWithAdminDb;
      const homePanels = await prepareKitHomePanels(env, request, Promise.resolve(VIEWER));
      const { load } = await vi.importActual<{ load: PageLoad }>(`../${HOME}.server.ts`);
      const logged: string[] = [];
      const response = await memberReadResponse(
        { method: "GET", route: "home" },
        { viewer: VIEWER, resource: "member", action: "list", route: "home" },
        async (entry) => {
          logged.push(...entry.subjectUserIds);
          return true;
        },
        async () => {
          const data = await load({
            url,
            request,
            params: { key: EVENT_KEY },
            locals: { ...viewers.member, homePanels },
            cookies: { get: () => undefined, delete: () => {} },
            setHeaders: () => {},
          });
          return new Response(render[HOME]!(data));
        },
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expectUnnamed(await response.text(), IN_VOICE);
      expect(logged).toEqual([]);
    });
  });
});
