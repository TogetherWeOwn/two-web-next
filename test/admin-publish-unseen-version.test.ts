import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eventSaveBaseline } from "../src/admin/save-baseline";
import { getEvent } from "../src/admin/store";
import { events } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import { nativeForm, values } from "./helpers/admin-create-content-form";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { siteApp } from "./helpers/site-app";

const COLLEAGUE = { ...MODERATOR, userId: "100000000000000199", username: "second-moderator" };
const KEY = "01K00000000000000000000091";
const PATH = `/admin/events/${KEY}`;

describe.skipIf(!process.env.DATABASE_URL)("publishing from a page opened earlier", () => {
  let fixture: MemberDataFixture;
  const sessions = createMemorySessionStore();
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 3 });
  });
  afterAll(() => fixture?.dispose());
  beforeEach(async () => {
    await fixture.reset();
    await fixture.db.insert(events).values({
      eventKey: KEY,
      title: "Game night",
      startsAt: new Date("2099-06-05T19:00:00Z"),
      endsAt: new Date("2099-06-05T21:00:00Z"),
      timezone: "Europe/London",
      location: "Voice",
    });
  });

  async function request(path: string, actor: typeof MODERATOR, body?: URLSearchParams) {
    return siteApp.request(
      env.APP_URL + path,
      {
        method: body ? "POST" : "GET",
        headers: {
          cookie: await cookieFor(sessions, actor),
          accept: "text/html",
          ...(body && {
            origin: env.APP_URL,
            "content-type": "application/x-www-form-urlencoded",
          }),
        },
        body: body?.toString(),
      },
      { ...env, ADMIN_DB: fixture.db, SESSION_STORE: sessions },
    );
  }
  const saved = async () => (await getEvent(fixture.db, KEY))!;
  const publishForm = (html: string) => {
    const at = html.indexOf(`action="${PATH}/publish"`);
    expect(at).toBeGreaterThan(-1);
    return nativeForm(html.slice(html.lastIndexOf("<form", at))).body;
  };
  const colleagueSaves = async () =>
    request(
      PATH,
      COLLEAGUE,
      new URLSearchParams({
        ...values,
        title: "Half-written rewrite",
        saved_baseline: await eventSaveBaseline(await saved()),
      }),
    );

  it.each([
    ["editor", PATH],
    ["event list", "/admin/events"],
  ])("does not publish a colleague's later save from the %s", async (_page, path) => {
    const opened = await (await request(path, MODERATOR)).text();
    expect((await colleagueSaves()).status).toBe(303);

    const res = await request(`${PATH}/publish`, MODERATOR, publishForm(opened));
    expect(await saved()).toMatchObject({ status: "draft", title: "Half-written rewrite" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/e/${KEY}?review=1&publish_error=changed`);

    const review = await (await request(res.headers.get("location")!, MODERATOR)).text();
    expect(review).toContain("Nothing was published: this event changed");
    expect(review).toContain("Half-written rewrite");
    expect(review).toContain('data-testid="publish-reviewed-event"');
  });

  it.each([
    ["editor", PATH],
    ["event list", "/admin/events"],
  ])("publishes the version the %s showed", async (_page, path) => {
    const opened = await (await request(path, MODERATOR)).text();
    const res = await request(`${PATH}/publish`, MODERATOR, publishForm(opened));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(PATH);
    expect(await saved()).toMatchObject({ status: "published", title: "Game night" });
  });

  it("shows the published event when the same Publish is sent again", async () => {
    const form = publishForm(await (await request(PATH, MODERATOR)).text());
    await request(`${PATH}/publish`, MODERATOR, form);
    const again = await request(`${PATH}/publish`, MODERATOR, form);
    expect(again.status).toBe(303);
    const page = await (await request(again.headers.get("location")!, MODERATOR)).text();
    expect(page).toContain("This event is already published.");
    expect(page).not.toContain("Nothing was published");
  });

  it("does not publish the newer version from the page that refused a stale save", async () => {
    const baseline = await eventSaveBaseline(await saved());
    await colleagueSaves();
    const refused = await request(
      PATH,
      MODERATOR,
      new URLSearchParams({ ...values, title: "My own edit", saved_baseline: baseline }),
    );
    expect(refused.status).toBe(409);
    const res = await request(`${PATH}/publish`, MODERATOR, publishForm(await refused.text()));
    expect((await saved()).status).toBe("draft");
    expect(res.headers.get("location")).toBe(`/e/${KEY}?review=1&publish_error=changed`);
  });
});
