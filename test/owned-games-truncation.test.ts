import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { games } from "../src/db/catalog-schema";
import { memberSteamGames, memberSteamLinks } from "../src/db/schema";
import {
  type AccountGameLists,
  accountGameLists,
  MAX_OWNED_GAMES_READ,
  type OwnedGameList,
} from "../src/games/account-lists";
import { createMemorySessionStore } from "../src/sessions";
import { htmlText, withoutSvelteMarkers } from "./helpers/html-text";
import { cookieFor, env, MEMBER, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

const BASE_ID = 800_000;
const FETCHED_AT = new Date("2026-12-01T00:00:00Z");
const STALE_AT = new Date("2026-12-08T00:00:00Z");
const pad = (n: number) => String(n).padStart(3, "0");
const cutOffNote = `Showing the first ${MAX_OWNED_GAMES_READ} games by playtime.`;
const moreOwnedNote = "More owned games are not shown.";

it("requires narrowing owned completeness before reading the game array", () => {
  expectTypeOf<AccountGameLists["owned"]>().toEqualTypeOf<OwnedGameList>();
  expectTypeOf<keyof OwnedGameList>().toEqualTypeOf<"complete">();
});

describe.skipIf(!process.env.DATABASE_URL)("owned Steam games list cap on profile", () => {
  let fixture: MemberDataFixture;
  let memberCookie: string;
  let subjectCookie: string;
  const statements: string[] = [];
  const sessions = createMemorySessionStore();

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, {
      onStatement: (query) => statements.push(query),
    });
    memberCookie = await cookieFor(sessions, MEMBER);
    subjectCookie = await cookieFor(sessions, SUBJECT);
    const catalog = Array.from({ length: MAX_OWNED_GAMES_READ + 1 }, (_, i) => {
      const rank = i + 1;
      return {
        igdbId: BASE_ID + rank,
        slug: `owned-${pad(rank)}`,
        name: `Owned Game ${pad(rank)}`,
        steamAppId: BASE_ID + rank,
        allowlisted: true,
        fetchedAt: FETCHED_AT,
        staleAt: STALE_AT,
      };
    });
    await fixture.db.insert(games).values([
      ...catalog,
      {
        igdbId: BASE_ID + MAX_OWNED_GAMES_READ + 2,
        slug: "owned-unpublished",
        name: "Owned Unpublished",
        steamAppId: BASE_ID + MAX_OWNED_GAMES_READ + 2,
        allowlisted: false,
        fetchedAt: FETCHED_AT,
        staleAt: STALE_AT,
      },
    ]);
  });

  beforeEach(async () => {
    await fixture.reset();
    await seed(fixture.db);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(() => fixture?.dispose());

  async function seedOwned(memberId: string, steamId64: string, count: number, extras = false) {
    await fixture.db.insert(memberSteamLinks).values({ memberId, steamId64, syncOptIn: true });
    const rows = Array.from({ length: count }, (_, i) => ({
      memberId,
      appId: BASE_ID + i + 1,
      playtimeMinutes: 1_000 - i,
    }));
    if (extras) {
      rows.push(
        { memberId, appId: BASE_ID + MAX_OWNED_GAMES_READ + 2, playtimeMinutes: 5_000 },
        { memberId, appId: BASE_ID + 999, playtimeMinutes: 6_000 },
      );
    }
    await fixture.db.insert(memberSteamGames).values(rows);
  }

  async function loadProfile(cookie: string) {
    statements.length = 0;
    const response = await site.request(
      "/profile",
      {
        method: "GET",
        headers: { cookie, origin: env.APP_URL, accept: "text/html" },
      },
      {
        ...env,
        ACCOUNT_GAME_LISTS_ENABLED: "true",
        IGDB_GAMES_ENABLED: "true",
        STEAM_LINKING_ENABLED: "true",
        ADMIN_DB: fixture.db,
        SESSION_STORE: sessions,
        THROTTLE_STORE: async () => fixture.client,
      },
    );
    expect(response.status).toBe(200);
    const queries = [...statements];
    const html = await response.text();
    const match = /<h3 id="account-games-owned">[\s\S]*?<\/section>/.exec(html);
    expect(match).not.toBeNull();
    return {
      section: withoutSvelteMarkers(match![0]),
      version: response.headers.get("x-two-profile-version"),
      queries,
    };
  }

  function ownedItems(section: string) {
    const items = section.matchAll(/<li><a href="\/games\/([^"]+)">([^<]+)<\/a><\/li>/g);
    return [...items].map(([, slug, name]) => ({ slug, name }));
  }

  const ownedQueries = (qs: string[]) => qs.filter((q) => q.includes("member_steam_games"));
  const last = pad(MAX_OWNED_GAMES_READ);
  const dropped = pad(MAX_OWNED_GAMES_READ + 1);

  it("renders 500 owned catalog games as before", async () => {
    await seedOwned(MEMBER.userId, "76561197960265729", MAX_OWNED_GAMES_READ, true);
    await seedOwned(SUBJECT.userId, "76561197960265730", MAX_OWNED_GAMES_READ + 1);

    statements.length = 0;
    const read500 = await accountGameLists(fixture.db).read(MEMBER.userId);
    expect(statements).toHaveLength(2);
    expect(ownedQueries(statements)).toHaveLength(1);
    expect(read500.owned.complete).toBe(true);
    if (read500.owned.complete) expect(read500.owned.games).toHaveLength(MAX_OWNED_GAMES_READ);

    const { section, queries } = await loadProfile(memberCookie);
    expect(queries).toHaveLength(6);
    expect(ownedQueries(queries)).toHaveLength(1);
    expect(section).toMatch(/^<h3 id="account-games-owned">Owned on Steam<\/h3>\s*<ul\b/);
    expect(section).toContain('<ul aria-labelledby="account-games-owned">');
    expect(section).toMatch(/<\/ul>\s*<\/section>$/);
    expect(section).not.toContain("<p");

    const items = ownedItems(section);
    expect(items).toHaveLength(MAX_OWNED_GAMES_READ);
    expect(items[0]).toEqual({ slug: "owned-001", name: "Owned Game 001" });
    expect(items.at(-1)).toEqual({ slug: `owned-${last}`, name: `Owned Game ${last}` });
    expect(section).not.toContain("owned-unpublished");
    expect(section).not.toContain(`owned-${dropped}`);
  });

  it("marks 501 owned catalog games as cut off without an extra query", async () => {
    await seedOwned(MEMBER.userId, "76561197960265729", MAX_OWNED_GAMES_READ);
    await seedOwned(SUBJECT.userId, "76561197960265730", MAX_OWNED_GAMES_READ + 1);

    statements.length = 0;
    const read501 = await accountGameLists(fixture.db).read(SUBJECT.userId);
    expect(statements).toHaveLength(2);
    expect(ownedQueries(statements)).toHaveLength(1);
    expect(read501.owned.complete).toBe(false);
    if (!read501.owned.complete) expect(read501.owned.shown).toHaveLength(MAX_OWNED_GAMES_READ);

    const before = await loadProfile(memberCookie);
    const over = await loadProfile(subjectCookie);
    expect(over.queries).toHaveLength(before.queries.length);
    expect(ownedQueries(over.queries)).toHaveLength(1);

    const items = ownedItems(over.section);
    expect(items).toHaveLength(MAX_OWNED_GAMES_READ);
    expect(items[0]).toEqual({ slug: "owned-001", name: "Owned Game 001" });
    expect(items.at(-1)).toEqual({ slug: `owned-${last}`, name: `Owned Game ${last}` });
    expect(over.section).not.toContain(`owned-${dropped}`);
    expect(htmlText(over.section)).toContain(`${cutOffNote} ${moreOwnedNote}`);

    await fixture.db.insert(memberSteamGames).values({
      memberId: MEMBER.userId,
      appId: BASE_ID + MAX_OWNED_GAMES_READ + 1,
      playtimeMinutes: 1_000 - MAX_OWNED_GAMES_READ,
    });
    const after = await loadProfile(memberCookie);
    expect(after.version).not.toBe(before.version);
    expect(htmlText(after.section)).toContain(`${cutOffNote} ${moreOwnedNote}`);
  });
});
