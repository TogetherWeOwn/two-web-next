import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { events } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, EVENT_KEY, MEMBER, MODERATOR, seed } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

const draft = "01J00000000000000000000016";
const draftTitle = "Moderator preview only";

describe.skipIf(!process.env.DATABASE_URL)("event read defaults on the installed Kit hook", () => {
  let fixture: MemberDataFixture;
  let member: string;
  const store = createMemorySessionStore();

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    await seed(fixture.db);
    await fixture.db.insert(events).values({
      eventKey: draft,
      status: "draft",
      title: draftTitle,
      startsAt: new Date("2099-12-01T18:00:00Z"),
      endsAt: new Date("2099-12-01T19:00:00Z"),
    });
    member = await cookieFor(store, MEMBER);
    // Public API max-age counts down on every cache hit. Compare GET and HEAD at the same instant.
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterAll(async () => {
    vi.useRealTimers();
    await fixture?.dispose();
  });

  async function compare(path: string, status: number, cookie?: string) {
    const read = async (method: string, validator?: string) => {
      const headers = new Headers();
      if (cookie) headers.set("cookie", cookie);
      if (validator) headers.set("if-none-match", validator);
      const bindings = {
        ...env,
        SESSION_STORE: store,
        ADMIN_DB: fixture.db,
      };
      const res = await site.request(path, { method, headers }, bindings);
      expect(res.headers.get("x-two-renderer"), method + " " + path).toBe("kit");
      expect(res.headers.has("set-cookie")).toBe(false);
      const requestId = res.headers.get("x-request-id");
      expect(requestId).toBeTruthy();
      return {
        status: res.status,
        type: res.headers.get("content-type"),
        cache: res.headers.get("cache-control"),
        vary: res.headers.get("vary"),
        etag: res.headers.get("etag"),
        location: res.headers.get("location"),
        disposition: res.headers.get("content-disposition"),
        body: (await res.text()).replaceAll(requestId!, "REQUEST_ID"),
      };
    };
    const get = await read("GET");
    expect(get.status).toBe(status);
    const head = await read("HEAD");
    expect(head).toEqual({ ...get, body: "" });
    if (get.etag && status === 200) {
      for (const method of ["GET", "HEAD"]) {
        const cached = await read(method, get.etag);
        expect(cached).toMatchObject({ status: 304, body: "", etag: get.etag });
      }
    }
    return get;
  }

  it.each(["/events.rss", "/events.ics", "/events/" + EVENT_KEY + ".ics"])(
    "preserves %s for subscribers",
    async (path) => {
      const feed = await compare(path, 200);
      expect(feed.body).toContain("Friday night games");
      expect(feed.body).not.toContain(draftTitle);
    },
  );

  it("keeps the JSON collection private and filters drafts", async () => {
    await compare("/events.json", 401);
    const list = await compare("/events.json", 200, member);
    expect(list.cache).toContain("private");
    expect(list.body).toContain(EVENT_KEY);
    expect(list.body).not.toContain(draftTitle);
    await compare("/events.json?event_key=invalid%2Fkey", 422, member);
  });

  it("keeps the same access checks on encoded keys and collection aliases", async () => {
    const key = "%30" + EVENT_KEY.slice(1);
    const preview = "/events/%30" + draft.slice(1);
    await compare("/events%2Ejson", 401);
    await compare("/%65vents/" + key, 200, member);
    await compare(preview, 403, member);
    const moderator = await cookieFor(store, MODERATOR);
    const allowed = await compare(preview, 200, moderator);
    expect(allowed.body).toContain(draftTitle);
    await compare("/api/public/%65vents/" + key, 200);
    await compare("/api/public" + preview, 404, moderator);
    for (const bad of [
      "%",
      "__data.json",
      "bad%2Fkey",
      "%2530" + EVENT_KEY.slice(1),
      "%%33%30" + EVENT_KEY.slice(1),
    ]) {
      await compare("/events/" + bad, 404, member);
      await compare("/api/public/events/" + bad, 422);
    }
  });

  it("limits event JSON to signed-in viewers and drafts to moderators", async () => {
    const moderator = await cookieFor(store, MODERATOR);
    const path = "/events/" + EVENT_KEY;
    const preview = "/events/" + draft;
    await compare(path, 401);
    const detail = await compare(path, 200, member);
    expect(detail.body).toContain("Friday night games");
    expect(detail.cache).toContain("private");
    await compare(preview, 403, member);
    const allowed = await compare(preview, 200, moderator);
    expect(allowed.body).toContain(draftTitle);
  });

  it.each([
    "/api/public/events",
    "/api/public/events/" + EVENT_KEY,
    "/api/public/community",
    "/api/public/join",
    "/openapi.json",
  ])("keeps %s public and independent of the session", async (path) => {
    const guest = await compare(path, 200);
    const signedIn = await compare(path, 200, member);
    expect(guest).toEqual(signedIn);
    expect(guest.cache).toContain("public");
    expect(guest.body).not.toContain(draftTitle);
    expect(guest.body).not.toContain(MEMBER.username);
    if (path.startsWith("/api/public/events")) expect(guest.body).toContain(EVENT_KEY);
  });

  it("keeps drafts private even with a moderator cookie on the public API", async () => {
    const moderator = await cookieFor(store, MODERATOR);
    const hidden = await compare("/api/public/events/" + draft, 404, moderator);
    expect(hidden.body).not.toContain(draftTitle);
    await compare("/api/public/events/invalid", 422);
  });

  it.each(["/events.md", "/e/" + EVENT_KEY + ".md"])(
    "serves published Markdown at %s",
    async (path) => {
      const page = await compare(path, 200);
      expect(page.type).toContain("text/markdown");
      expect(page.body).toContain("Friday night games");
      expect(page.body).not.toContain(draftTitle);
    },
  );

  it("keeps hidden event Markdown private and canonical redirects intact", async () => {
    const hidden = await compare("/e/" + draft + ".md", 403, member);
    expect(hidden.body).not.toContain(draftTitle);
    const redirect = await compare("/e/" + EVENT_KEY.toLowerCase() + ".md?source=feed", 301);
    expect(redirect.location).toBe("/e/" + EVENT_KEY + ".md?source=feed");
  });
});
