import { globSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvWithAdminDb } from "../src/admin/db";
import { events } from "../src/db/admin-schema";
import { profiles, users } from "../src/db/schema";
import { factsFor, type LiveFeed } from "../src/discord-live/feed";
import { LIVE_ISLAND } from "../src/discord-live/page";
import { voiceView } from "../src/discord-live/view";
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
const IN_VOICE = [
  { id: ME, username: "synth-voice-one", avatar: "aaaa1111" },
  { id: FRIEND, username: "synth-voice-two", avatar: "bbbb2222" },
  { id: STRANGER, username: "synth-voice-three", avatar: null },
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
  /** What the bot knows about hides, and how old its picture is. */
  let picture: { hidden_ids?: string[] | null; freshness?: "frozen" } = {};

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    // One person hides on the site. Only the bot knows whether the others hide in Discord.
    await fixture.db
      .insert(users)
      .values([...IN_VOICE, { id: VIEWER, username: member.username, avatar: null }]);
    await fixture.db.insert(profiles).values({ userId: STRANGER, leaderboardOptOut: true });
    await fixture.db.insert(events).values({
      eventKey: EVENT_KEY,
      title: "Synthetic Raid",
      startsAt: new Date(Date.now() + 3_600_000),
      endsAt: new Date(Date.now() + 7_200_000),
      status: "published",
    });
    const { voice } = botFeed();
    voice.rooms[0]!.event_key = EVENT_KEY;
    runtime.env = {
      APP_URL: APP,
      DISCORD_INVITE_URL: "https://discord.gg/example",
      ADMIN_DB: fixture.db,
      ...liveEnv((viewerId) => {
        const { freshness = "fresh", ...hides } = picture;
        const facts = factsFor(botFeed({ voice, ...hides }) as LiveFeed, viewerId);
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

  /** The page's own load and markup, as a browser gets them. */
  async function open(page: string, viewer: keyof typeof viewers, headers: HeadersInit) {
    const url = new URL(page === HOME ? "/" : `/e/${EVENT_KEY}`, APP);
    const request = new Request(url, { headers });
    const { session } = viewers[viewer];
    const env = runtime.env as unknown as EnvWithAdminDb;
    const homePanels =
      page === HOME &&
      (await prepareKitHomePanels(env, request, Promise.resolve(session?.member ? VIEWER : null)));
    const { load } = await vi.importActual<{ load: PageLoad }>(`../${page}.server.ts`);
    const data = await load({
      url,
      request,
      params: { key: EVENT_KEY },
      locals: { ...viewers[viewer], homePanels },
      cookies: { get: () => undefined, delete: () => {} },
      setHeaders: () => {},
    });
    return render[page]!(data);
  }

  describe.each([
    ["opened", {}],
    ["fetched by the live update", { accept: "text/html", "x-two-island": LIVE_ISLAND }],
  ])("%s", (_, headers) => {
    it.each([
      [HOME, "member", "3 people"],
      [EVENT, "member", "3 people"],
      [HOME, "signed-in guest", "5 in voice"],
      [EVENT, "signed-in guest", "5 in voice"],
      [HOME, "visitor", "5 in voice"],
      [EVENT, "visitor", "5 in voice"],
    ] as const)(
      "%s shows a %s how many, and nobody's name or picture",
      async (page, viewer, count) => {
        const html = await open(page, viewer, headers);
        expect(html).toContain(count);
        expect(html.includes("Raid 1")).toBe(viewer === "member");
        expect(html).not.toMatch(
          /directory-avatar|cdn\.discordapp\.com\/avatars|sharing their names/,
        );
        for (const { id, username } of IN_VOICE) {
          expect(html).not.toContain(username);
          expect(html).not.toContain(id);
        }
      },
    );

    it.each([HOME, EVENT])("%s names only members whom nothing hides", async (page) => {
      const [shown, hidInDiscord, hidOnSite] = IN_VOICE;
      picture = { hidden_ids: [hidInDiscord!.id] };
      const html = await open(page, "member", headers);
      expect(html).toContain("3 people");
      expect(html).toContain(shown!.username);
      expect(html).not.toContain(hidInDiscord!.username);
      expect(html).not.toContain(hidOnSite!.username);
      // Nobody can say who is hidden: the bot could not read it, or stopped posting.
      for (const unknown of [
        { hidden_ids: null },
        { hidden_ids: [], freshness: "frozen" as const },
      ]) {
        picture = unknown;
        const html = await open(page, "member", headers);
        expect(html).toContain("3 people");
        for (const { username } of IN_VOICE) expect(html).not.toContain(username);
      }
    });
  });

  it("records whose names it looked up", async () => {
    const recorded: string[][] = [];
    const facts = factsFor(botFeed({ hidden_ids: [FRIEND] }) as LiveFeed, VIEWER);
    const live = { rev: "r1", eventsRev: "e1", facts, freshness: "fresh" as const, ageMs: 0 };
    await memberReadResponse(
      { method: "GET", route: "/" },
      () => ({ viewer: VIEWER, resource: "member", action: "list", route: "home" }),
      async (entry) => {
        recorded.push([...entry.subjectUserIds]);
        return true;
      },
      async () => Response.json(await voiceView(live, true, async () => fixture.db)),
    );
    expect(recorded).toEqual([[ME, STRANGER]]);
  });
});
