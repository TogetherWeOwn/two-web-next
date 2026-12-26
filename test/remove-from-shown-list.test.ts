import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { games } from "../src/db/catalog-schema";
import { accountGameLists } from "../src/games/account-lists";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MEMBER, seed } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

const me = MEMBER.userId;
const alert = { belowCents: 900, email: false, discord: true };

describe.skipIf(!process.env.DATABASE_URL)("removing a game from an older profile page", () => {
  let fixture: MemberDataFixture;
  let cookie: string;
  const sessions = createMemorySessionStore();
  const store = () => accountGameLists(fixture.db);

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    cookie = await cookieFor(sessions, MEMBER);
    await fixture.db.insert(games).values({
      igdbId: 1,
      slug: "alpha",
      name: "Alpha",
      steamAppId: 440,
      allowlisted: true,
      fetchedAt: new Date("2026-12-01T00:00:00Z"),
      staleAt: new Date("2026-12-08T00:00:00Z"),
    });
  });
  beforeEach(async () => {
    await fixture.reset();
    await seed(fixture.db);
  });
  afterAll(() => fixture?.dispose());

  const request = (path: string, body?: URLSearchParams) =>
    site.request(
      path,
      {
        method: body ? "POST" : "GET",
        headers: { cookie, origin: env.APP_URL, accept: "text/html" },
        ...(body && { body }),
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

  /** The fields the profile's own button sends, read from the page as the member has it open. */
  async function button(label: string) {
    const html = await (await request("/profile")).text();
    const form = html.match(/<form[\s\S]*?<\/form>/g)?.find((f) => f.includes(`"${label}"`));
    expect(form, label).toBeDefined();
    return new URLSearchParams(
      [...form!.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [
        name!,
        value!,
      ]),
    );
  }
  async function press(fields: URLSearchParams) {
    const response = await request("/account/games", fields);
    expect(response.headers.get("location")).toBe("/profile#account-games");
    const { wishlist, ignored, alerts } = await store().read(me);
    return { wishlist: wishlist.map((g) => g.slug), ignored: ignored.map((g) => g.slug), alerts };
  }

  it("keeps the wishlist entry and its alert when the page still shows the game as ignored", async () => {
    await store().set(me, 1, "ignored");
    const removeFromIgnored = await button("Remove Alpha from Ignored");
    // Meanwhile, on another device.
    await store().set(me, 1, "wishlist");
    expect(await store().setAlert(me, "alpha", alert)).toBe(true);

    expect(await press(removeFromIgnored)).toEqual({
      wishlist: ["alpha"],
      ignored: [],
      alerts: { alpha: alert },
    });
  });

  it("keeps a game ignored when the page still shows it on the wishlist", async () => {
    await store().set(me, 1, "wishlist");
    const removeFromWishlist = await button("Remove Alpha from Wishlist");
    await store().set(me, 1, "ignored");
    expect(await press(removeFromWishlist)).toMatchObject({ wishlist: [], ignored: ["alpha"] });
  });

  it("still removes a game from the list the page shows, and from a page without the field", async () => {
    const empty = { wishlist: [], ignored: [], alerts: {} };
    await store().set(me, 1, "wishlist");
    expect(await press(await button("Remove Alpha from Wishlist"))).toEqual(empty);
    await store().set(me, 1, "ignored");
    expect(await press(await button("Remove Alpha from Ignored"))).toEqual(empty);
    await store().set(me, 1, "wishlist");
    expect(await press(new URLSearchParams({ game: "alpha", list: "none" }))).toEqual(empty);
  });

  it("refuses a list it does not know without removing anything", async () => {
    await store().set(me, 1, "wishlist");
    const unknown = new URLSearchParams({ game: "alpha", list: "none", from: "owned" });
    const response = await request("/account/games", unknown);
    expect(response.headers.get("location")).toBe("/profile?games=not-saved#account-games");
    expect((await store().read(me)).wishlist).toHaveLength(1);
  });
});
