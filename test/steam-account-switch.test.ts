import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memberSteamGames, memberSteamLinks, profiles } from "../src/db/schema";
import { SESSION_COOKIE } from "../src/session-cookie";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MEMBER, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

type Browser = { cookie: string };

/**
 * The profile hides an old tab after an account switch only while game lists are on.
 * With Steam linking alone, the old tab stays usable.
 */
describe.skipIf(!process.env.DATABASE_URL)("Steam buttons on a tab from another account", () => {
  let fixture: MemberDataFixture;
  const sessions = createMemorySessionStore();
  let first: Browser;
  let second: Browser;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
  });
  beforeEach(async () => {
    await fixture.reset();
    await fixture.client`delete from web_throttle_hits`;
    await seed(fixture.db);
    first = { cookie: await cookieFor(sessions, MEMBER) };
    second = { cookie: await cookieFor(sessions, SUBJECT) };
    await fixture.db.insert(memberSteamLinks).values([
      { memberId: MEMBER.userId, steamId64: "76561197960265729", syncOptIn: true },
      { memberId: SUBJECT.userId, steamId64: "76561197960265730", syncOptIn: true },
    ]);
    await fixture.db.insert(memberSteamGames).values([
      { memberId: MEMBER.userId, appId: 440, playtimeMinutes: 5 },
      { memberId: SUBJECT.userId, appId: 440, playtimeMinutes: 9 },
    ]);
  });
  beforeEach(() => {
    // Steam would answer a sync with an empty library.
    vi.stubGlobal("fetch", async () => Response.json({ response: { game_count: 0 } }));
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => fixture?.dispose());

  async function request(browser: Browser, path: string, body?: URLSearchParams) {
    const response = await site.request(
      path,
      {
        method: body ? "POST" : "GET",
        headers: { cookie: browser.cookie, origin: env.APP_URL, accept: "text/html" },
        ...(body && { body }),
      },
      {
        ...env,
        STEAM_LINKING_ENABLED: "true",
        STEAM_WEB_API_KEY: "synthetic",
        ADMIN_DB: fixture.db,
        SESSION_STORE: sessions,
        THROTTLE_STORE: async () => fixture.client,
      },
    );
    // Opening the profile can renew the session cookie.
    const renewed = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (renewed) browser.cookie = renewed.split(";")[0]!;
    return response;
  }

  /** What the profile's own button sends, read from the page `browser` has open. */
  async function button(browser: Browser, label: string) {
    const html = await (await request(browser, "/profile")).text();
    const form = html.match(/<form[\s\S]*?<\/form>/g)?.find((f) => f.includes(`>${label}<`));
    expect(form, label).toBeDefined();
    return {
      action: /action="([^"]+)"/.exec(form!)![1]!,
      fields: new URLSearchParams(
        [...form!.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((match) => [
          match[1]!,
          match[2]!,
        ]),
      ),
    };
  }
  const stored = async (memberId: string) => ({
    links: await fixture.db
      .select({ syncOptIn: memberSteamLinks.syncOptIn })
      .from(memberSteamLinks)
      .where(eq(memberSteamLinks.memberId, memberId)),
    games: await fixture.db.$count(memberSteamGames, eq(memberSteamGames.memberId, memberId)),
  });

  it.each(["Unlink Steam", "Save sync preference", "Sync now", "Save Community preference"])(
    "%s changes nothing for the account that is signed in now",
    async (label) => {
      const oldTab = await button(first, label);
      if (label === "Save Community preference") oldTab.fields.set("opt_out", "1");
      const before = [await stored(MEMBER.userId), await stored(SUBJECT.userId)];

      const response = await request(second, oldTab.action, oldTab.fields);
      expect([await stored(MEMBER.userId), await stored(SUBJECT.userId)]).toEqual(before);
      const [profile] = await fixture.db
        .select({ optOut: profiles.communityGameSnapshotsOptOut })
        .from(profiles)
        .where(eq(profiles.userId, SUBJECT.userId));
      expect(profile?.optOut).toBe(false);

      expect(response.status).toBe(303);
      const shown = await request(second, response.headers.get("location")!.split("#")[0]!);
      const html = await shown.text();
      expect(html).toContain("The page you used was open for a different account.");
      expect(html).toContain(SUBJECT.username);
    },
  );

  it("still unlinks the member's own account from their own page", async () => {
    const own = await button(second, "Unlink Steam");
    expect((await request(second, own.action, own.fields)).status).toBe(303);
    expect(await stored(SUBJECT.userId)).toEqual({ links: [], games: 0 });
    expect((await stored(MEMBER.userId)).games).toBe(1);
  });
});
