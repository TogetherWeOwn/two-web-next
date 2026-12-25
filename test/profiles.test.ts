// route-inventory: GET /profile
// route-inventory: GET /members
// route-inventory: GET /members/
// route-inventory: GET /members/:user
// route-inventory: PATCH /members/:user
// route-inventory: POST /members/:user

import { sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import type { Sql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessEntry } from "../src/access-log";
import { memberDataAccessLogs } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { createWebV1Fixture } from "./helpers/web-v1-fixture";
import { profiles, users } from "../src/db/schema";
import type { Env } from "../src/env";
import mountedApp from "./app";
import { confirmedDiscordList, KIT_DISCORD_SYNC_ROUTE } from "../src/leaderboards/discord-sync";
import { LEADERBOARD_SYNC_PENDING } from "../src/profiles/leaderboard-preference";
import { sameOrigin } from "../src/same-origin";
import { JOIN_RESULT_COOKIE } from "../src/return-journey";
import { recordAccess } from "../src/admin/store";
import { writeKitProfile } from "../src/profiles/kit-write";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { profilePages } from "./helpers/profiles-app";
import { PROFILE_WRITE_THROTTLE_PER_MINUTE } from "../src/profiles/routes";
import {
  createDbProfileStore,
  createMemoryProfileStore,
  type MemberView,
} from "../src/profiles/store";
import { validateProfile } from "../src/profiles/validation";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
} from "../src/sessions";

const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const APP_URL = "https://next.example.test";
const env: Env = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET,
};

const ALICE = { userId: "100000000000000001", username: "alice", member: true, moderator: false };
const BOB = { userId: "100000000000000002", username: "bob", member: true, moderator: false };
const MOD = { userId: "100000000000000003", username: "mod", member: true, moderator: true };
const OUTSIDER = {
  userId: "100000000000000004",
  username: "outsider",
  member: false,
  moderator: false,
};

async function cookieFor(store: SessionStore, row: typeof ALICE): Promise<string> {
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: row.userId,
    username: row.username,
    avatar: null,
    member: row.member,
    moderator: row.moderator,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const serialized = await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
  });
  return serialized.split(";")[0]!;
}

const seedMembers = (): MemberView[] => [
  {
    id: ALICE.userId,
    username: "alice",
    avatar: null,
    bio: "Alice bio <b>x</b>",
    games: ["Chess", "Go"],
    timezone: "Europe/London",
  },
  { id: BOB.userId, username: "bob", avatar: "abc123", bio: null, games: [], timezone: null },
  { id: MOD.userId, username: "mod", avatar: null, bio: null, games: [], timezone: null },
];

function harness(
  opts: {
    logDown?: boolean;
    throttle?: (b: string) => Promise<{ limited: false } | { limited: true; retryAfter: number }>;
  } = {},
) {
  const sessions = createMemorySessionStore();
  const store = createMemoryProfileStore(seedMembers());
  const log: AccessEntry[] = [];
  const app = profilePages({
    sessionStore: sessions,
    store,
    accessLog: async (e) => {
      if (opts.logDown) throw new Error("log down");
      const subjects = [...new Set(e.subjectUserIds.filter((s) => s !== e.viewerUserId))];
      if (subjects.length === 0) return false;
      log.push({ ...e, subjectUserIds: subjects });
      return true;
    },
    ...(opts.throttle ? { throttle: opts.throttle } : {}),
  });
  return { app, sessions, store, log };
}

describe("exposure matrix: who sees what (memory doubles)", () => {
  it("guest: reads go to OAuth, writes to explicit recovery, nothing rendered or logged", async () => {
    const { app, log } = harness();
    for (const [method, path] of [
      ["GET", "/profile"],
      ["GET", `/members/${ALICE.userId}`],
      ["PATCH", `/members/${ALICE.userId}`],
    ] as const) {
      const res = await app.request(path, { method }, env);
      expect(res.status, `${method} ${path}`).toBe(method === "PATCH" ? 303 : 302);
      expect(res.headers.get("location")).toBe(
        method === "PATCH" ? "/auth/recover?next=%2Fprofile" : "/auth/discord",
      );
      expect(await res.text()).not.toContain("alice");
    }
    expect(log).toHaveLength(0);
  });

  it("a cookie with no live session row is a guest (revoked/expired/forged)", async () => {
    const { app } = harness();
    const res = await app.request(
      "/profile",
      { headers: { cookie: "__Host-two_session=garbage" } },
      env,
    );
    expect(res.status).toBe(302);
  });

  it("session failure refuses contents with no-store and class-only diagnostics", async () => {
    const { app, sessions, store, log } = harness();
    const cookie = await cookieFor(sessions, BOB);
    const find = vi.spyOn(store, "find");
    const fail = vi
      .spyOn(sessions, "get")
      .mockRejectedValue(new Error(`private-query ${BOB.userId} ${ALICE.userId}`));
    const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await app.request(`/members/${ALICE.userId}`, { headers: { cookie } }, env);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toMatch(/alice|private-query|10000000000000000/);
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("kit session store unavailable", {
        exception: "Error",
      });
      expect(find).not.toHaveBeenCalled();
      expect(log).toHaveLength(0);
    } finally {
      fail.mockRestore();
      find.mockRestore();
      diagnostic.mockRestore();
    }
  });

  it("signed-in non-member: 403 on every route, nothing rendered, nothing logged", async () => {
    const { app, sessions, log } = harness();
    const headers = { cookie: await cookieFor(sessions, OUTSIDER) };
    for (const path of ["/profile", `/members/${ALICE.userId}`]) {
      const res = await app.request(path, { headers }, env);
      expect(res.status, path).toBe(403);
      expect(await res.text()).not.toContain("alice");
    }
    expect(log).toHaveLength(0);
  });

  it("member sees another member's public profile, escaped, private-no-store, noindex", async () => {
    const { app, sessions } = harness();
    const res = await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toContain("alice");
    expect(html).toContain("Chess");
    expect(html).toContain("Europe/London");
    expect(html).toContain("&lt;b>x&lt;/b>");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).not.toContain("Edit your profile");
  });

  it("moderator sees exactly what a member sees on a profile (no extra fields, no edit form on others)", async () => {
    const { app, sessions } = harness();
    const asMember = await (
      await app.request(
        `/members/${ALICE.userId}`,
        { headers: { cookie: await cookieFor(sessions, BOB) } },
        env,
      )
    ).text();
    const asMod = await (
      await app.request(
        `/members/${ALICE.userId}`,
        { headers: { cookie: await cookieFor(sessions, MOD) } },
        env,
      )
    ).text();
    const adminLink = '<a href="/admin">Admin</a>';
    expect(asMember).not.toContain("/admin");
    expect(asMod).toContain(adminLink);
    const memberLink = `href="/profile">${BOB.username}</a>`;
    const moderatorLink = `href="/profile">${MOD.username}</a>`;
    expect(asMember).toContain(memberLink);
    expect(asMod).toContain(moderatorLink);
    const normalized = asMod.replace(adminLink, "").replace(moderatorLink, memberLink);
    expect(withoutSvelteMarkers(normalized)).toBe(withoutSvelteMarkers(asMember));
  });

  it("every signed-in member gets a sign-out form on both profile routes; only moderators get the admin link", async () => {
    const { app, sessions } = harness();
    for (const [row, admin] of [
      [ALICE, false],
      [BOB, false],
      [MOD, true],
    ] as const) {
      const headers = { cookie: await cookieFor(sessions, row) };
      for (const path of ["/profile", `/members/${ALICE.userId}`]) {
        const html = await (await app.request(path, { headers }, env)).text();
        expect(html, `${row.username} ${path}`).toContain('<form method="post" action="/logout">');
        expect(html.includes('href="/admin"'), `${row.username} ${path}`).toBe(admin);
      }
    }
  });

  it("owner sees the edit form on their own profile; /profile is the viewer's own", async () => {
    const { app, sessions } = harness();
    const res = await app.request(
      "/profile",
      { headers: { cookie: await cookieFor(sessions, ALICE) } },
      env,
    );
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("Edit your profile");
    expect(html).toContain("alice");
  });

  it.each([
    ["GET", "/members"],
    ["HEAD", "/members"],
    ["GET", "/members/"],
    ["HEAD", "/members/"],
  ])(
    "%s %s is the frozen 404 for every role, with no session read or log row",
    async (method, path) => {
      const { app, sessions, store, log } = harness();
      const getSession = vi.spyOn(sessions, "get");
      const find = vi.spyOn(store, "find");
      const guest = await app.request(path, { method }, env);
      expect(guest.status).toBe(404);
      expect(guest.headers.get("location")).toBeNull();
      expect(guest.headers.get("set-cookie")).toBeNull();
      for (const row of [OUTSIDER, BOB, MOD]) {
        const res = await app.request(
          path,
          { method, headers: { cookie: await cookieFor(sessions, row) } },
          env,
        );
        expect(res.status, row.username).toBe(404);
        expect(res.headers.get("location"), row.username).toBeNull();
        expect(res.headers.get("set-cookie"), row.username).toBeNull();
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
      expect(log).toHaveLength(0);
    },
  );

  it("unknown and malformed ids are 404 with no log row", async () => {
    const { app, sessions, log } = harness();
    const headers = { cookie: await cookieFor(sessions, ALICE) };
    for (const id of ["999999999999999999", "not-a-snowflake", "1"]) {
      expect((await app.request(`/members/${id}`, { headers }, env)).status, id).toBe(404);
    }
    expect(log).toHaveLength(0);
  });
});

describe("member-access-log (memory doubles)", () => {
  it("reading another member writes exactly one row naming viewer, subject and route name", async () => {
    const { app, sessions, log } = harness();
    await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      viewerDiscordId: BOB.userId,
      resource: "profile",
      action: "view",
      subjectUserIds: [ALICE.userId],
      route: "profiles.show",
    });
  });

  it.each(["/profile", `/members/${ALICE.userId}`])(
    "HEAD %s leaves the banner for exactly one visible GET",
    async (path) => {
      const { app, sessions } = harness();
      const session = await cookieFor(sessions, BOB);
      const flash = (
        await serializeSigned(JOIN_RESULT_COOKIE, "already_member", SESSION_SECRET, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        })
      ).split(";")[0]!;
      const cookie = `${session}; ${flash}`;
      const head = await app.request(path, { method: "HEAD", headers: { cookie } }, env);
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.getSetCookie().some((c) => c.startsWith(`${JOIN_RESULT_COOKIE}=`))).toBe(
        false,
      );

      const first = await app.request(path, { headers: { cookie } }, env);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("private, no-store");
      expect(await first.text()).toContain('data-testid="join-result"');
      expect(first.headers.getSetCookie().join("\n")).toContain(
        `${JOIN_RESULT_COOKIE}=; Max-Age=0`,
      );
      const second = await app.request(path, { headers: { cookie: session } }, env);
      expect(await second.text()).not.toContain('data-testid="join-result"');
    },
  );

  it("a moderator's read is logged the same as a member's", async () => {
    const { app, sessions, log } = harness();
    await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, MOD) } },
      env,
    );
    expect(log.map((l) => l.viewerDiscordId)).toEqual([MOD.userId]);
  });

  it("reading your own profile names no other member, so writes no row (viewer is never their own subject)", async () => {
    const { app, sessions, log } = harness();
    await app.request("/profile", { headers: { cookie: await cookieFor(sessions, ALICE) } }, env);
    expect(log).toHaveLength(0);
  });

  it("never records a URL, username or bio: the row carries ids and a route name only", async () => {
    const { app, sessions, log } = harness();
    await app.request(
      `/members/${ALICE.userId}?q=secret-search`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    const dump = JSON.stringify(log);
    expect(dump).not.toContain("secret-search");
    expect(dump).not.toContain("alice");
    expect(dump).not.toContain("Chess");
  });

  it("fails closed: log down → 503 and the profile is not served (enforce is the default)", async () => {
    const { app, sessions } = harness({ logDown: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).not.toContain("alice");
    expect(JSON.stringify(spy.mock.calls)).not.toContain(ALICE.userId);
    spy.mockRestore();
  });

  it.each(["already_member", "added"])(
    "audit-failure 503 preserves %s until one successful display",
    async (result) => {
      const opts = { logDown: true };
      const { app, sessions, log } = harness(opts);
      const session = await cookieFor(sessions, BOB);
      const flash = (
        await serializeSigned(JOIN_RESULT_COOKIE, result, SESSION_SECRET, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        })
      ).split(";")[0]!;
      const jar = new Map([session, flash].map((pair) => [pair.slice(0, pair.indexOf("=")), pair]));
      const apply = (res: Response) => {
        for (const cookie of res.headers.getSetCookie()) {
          const pair = cookie.split(";")[0]!;
          const name = pair.slice(0, pair.indexOf("="));
          if (/max-age=0/i.test(cookie)) jar.delete(name);
          else jar.set(name, pair);
        }
      };
      const get = () =>
        app.request(
          `/members/${ALICE.userId}`,
          {
            headers: { cookie: [...jar.values()].join("; ") },
          },
          env,
        );
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const refused = await get();
        expect(refused.status).toBe(503);
        expect(refused.headers.get("cache-control")).toBe("private, no-store");
        const refusedBody = await refused.text();
        expect(refusedBody).toContain("Together We Own");
        expect(refusedBody).toContain('<a class="ember-logo" href="/"');
        expect(refusedBody).not.toContain("alice");
        expect(log).toHaveLength(0);
        expect(spy).toHaveBeenCalled();
        apply(refused);
        expect(jar.get(JOIN_RESULT_COOKIE)).toBe(flash);

        opts.logDown = false;
        const first = await get();
        expect(first.status).toBe(200);
        expect(first.headers.get("cache-control")).toBe("private, no-store");
        const html = await first.text();
        expect(html).toContain('data-testid="join-result"');
        if (result === "already_member") expect(html).toContain('data-testid="reinvite-link"');
        else
          expect(html).toContain(
            "You are in. Finish Discord's rules screening before you can post.",
          );
        expect(log).toHaveLength(1);
        expect(log[0]?.subjectUserIds).toEqual([ALICE.userId]);
        apply(first);
        expect(jar.has(JOIN_RESULT_COOKIE)).toBe(false);

        const second = await get();
        expect(second.status).toBe(200);
        expect(await second.text()).not.toContain('data-testid="join-result"');
        expect(log).toHaveLength(2);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("fails closed when the access log is down", async () => {
    const { app, sessions } = harness({ logDown: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("alice");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("PATCH /members/:user (memory doubles)", () => {
  const form = (
    cookie: string,
    fields: Record<string, string>,
    extra: Record<string, string> = {},
  ) => ({
    method: "PATCH" as const,
    headers: {
      cookie,
      origin: APP_URL,
      "content-type": "application/x-www-form-urlencoded",
      ...extra,
    },
    body: new URLSearchParams(fields),
  });

  it("owner saves bio/games/timezone: trimmed, de-duplicated, 303 back to the profile", async () => {
    const { app, sessions, store } = harness();
    const res = await app.request(
      `/members/${ALICE.userId}`,
      form(await cookieFor(sessions, ALICE), {
        bio: "  hello  ",
        games_text: "Chess\n Go \n\nChess\r\nDoom",
        timezone: "America/New_York",
      }),
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/members/${ALICE.userId}`);
    expect(store.rows.get(ALICE.userId)).toMatchObject({
      bio: "hello",
      games: ["Chess", "Go", "Doom"],
      timezone: "America/New_York",
    });
  });

  it("the edit form's POST + _method=PATCH works the same", async () => {
    const { app, sessions, store } = harness();
    const res = await app.request(
      `/members/${ALICE.userId}`,
      {
        ...form(await cookieFor(sessions, ALICE), {
          _method: "PATCH",
          bio: "via form",
          games_text: "",
          timezone: "",
        }),
        method: "POST",
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(store.rows.get(ALICE.userId)).toMatchObject({
      bio: "via form",
      games: [],
      timezone: null,
    });
  });

  it("the _method=PATCH override accepts case-insensitive form media types", async () => {
    const { app, sessions, store } = harness();
    const cookie = await cookieFor(sessions, ALICE);
    for (const contentType of [
      "Application/X-Www-Form-Urlencoded",
      "APPLICATION/X-WWW-FORM-URLENCODED; charset=UTF-8",
    ]) {
      store.rows.get(ALICE.userId)!.games = ["Chess"];
      const res = await app.request(
        `/members/${ALICE.userId}`,
        {
          method: "POST",
          headers: { cookie, origin: APP_URL, "content-type": contentType },
          body: new URLSearchParams({ _method: "PATCH", bio: "via form", games_text: "" }),
        },
        env,
      );
      expect(res.status, contentType).toBe(303);
      expect(store.rows.get(ALICE.userId)?.games, contentType).toEqual([]);
    }
  });

  it("POST without an override is 405 with an Allow header", async () => {
    const { app, sessions, store } = harness();
    const cookie = await cookieFor(sessions, ALICE);
    const res = await app.request(
      `/members/${ALICE.userId}`,
      {
        method: "POST",
        headers: { cookie, origin: APP_URL, "content-type": "application/json" },
        body: JSON.stringify({ bio: "x", games: [] }),
      },
      env,
    );
    expect(res.status).toBe(405);
    const allow = res.headers.get("allow") ?? "";
    expect(allow).toMatch(/GET/);
    expect(allow).toMatch(/PATCH/);
    expect(allow).toMatch(/POST/);
    expect(store.rows.get(ALICE.userId)!.bio).toBe("Alice bio <b>x</b>");
  });

  it("a member cannot edit someone else's profile, and neither can a moderator", async () => {
    const { app, sessions, store } = harness();
    for (const who of [BOB, MOD]) {
      const res = await app.request(
        `/members/${ALICE.userId}`,
        form(await cookieFor(sessions, who), { bio: "pwned", games_text: "" }),
        env,
      );
      expect(res.status, who.username).toBe(403);
    }
    expect(store.rows.get(ALICE.userId)!.bio).toBe("Alice bio <b>x</b>");
  });

  it("wrong origin is refused before anything else", async () => {
    const { app, sessions, store } = harness();
    const mounted = new Hono<{ Bindings: Env }>().use("*", sameOrigin).route("/", app.writes);
    const res = await mounted.request(
      `/members/${ALICE.userId}`,
      form(
        await cookieFor(sessions, ALICE),
        { bio: "x", games_text: "" },
        { origin: "https://evil.example" },
      ),
      env,
    );
    expect(res.status).toBe(403);
    expect(store.rows.get(ALICE.userId)!.bio).not.toBe("x");
  });

  it("validation failures are 422, re-render the form with errors, and change nothing", async () => {
    const { app, sessions, store } = harness();
    const cookie = await cookieFor(sessions, ALICE);
    const bad: Record<string, string>[] = [
      { bio: "x".repeat(1001), games_text: "" },
      { bio: "", games_text: "g".repeat(81) },
      { bio: "", games_text: Array.from({ length: 21 }, (_, i) => `game${i}`).join("\n") },
      { bio: "", games_text: "", timezone: "Mars/Olympus" },
    ];
    for (const fields of bad) {
      const res = await app.request(`/members/${ALICE.userId}`, form(cookie, fields), env);
      expect(res.status).toBe(422);
      const html = await res.text();
      expect(html).toContain('<div role="alert" tabindex="-1" data-testid="profile-error"><ul>');
      expect(html).not.toContain('<ul role="alert"');
    }
    expect(store.rows.get(ALICE.userId)!.bio).toBe("Alice bio <b>x</b>");
  });

  it.each([false, true])(
    "upload read failures return 400 without saving (partial: %s)",
    async (partial) => {
      const { app, sessions, store } = harness();
      const escaped = vi.fn((_err: Error, c: Context) => c.text("Internal Server Error", 500));
      app.writes.onError(escaped);
      const save = vi.spyOn(store, "save");
      let reads = 0;
      const body = new ReadableStream(
        {
          pull(controller) {
            if (partial && reads++ === 0) controller.enqueue(new TextEncoder().encode('{"bio":'));
            else controller.error(new Error("fixture upload failure, do not expose"));
          },
        },
        { highWaterMark: 0 },
      );
      const response = await app.request(
        new Request(`http://localhost/members/${ALICE.userId}`, {
          method: "PATCH",
          body,
          duplex: "half",
          headers: { cookie: await cookieFor(sessions, ALICE), "content-type": "application/json" },
        } as RequestInit),
        undefined,
        env,
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toContain("text/html");
      const html = await response.text();
      expect(html).toContain("Check your request");
      expect(html).not.toContain("fixture upload failure");
      expect(escaped).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(store.rows.get(ALICE.userId)!.bio).toBe("Alice bio <b>x</b>");
    },
  );

  it("throttles at 30/min per member with the one 429 envelope", async () => {
    let n = 0;
    const { app, sessions } = harness({
      throttle: async () =>
        ++n > PROFILE_WRITE_THROTTLE_PER_MINUTE
          ? { limited: true, retryAfter: 17 }
          : { limited: false },
    });
    const cookie = await cookieFor(sessions, ALICE);
    let last!: Response;
    for (let i = 0; i < PROFILE_WRITE_THROTTLE_PER_MINUTE + 1; i++) {
      last = await app.request(
        `/members/${ALICE.userId}`,
        form(cookie, { bio: `b${i}`, games_text: "" }, { accept: "application/json" }),
        env,
      );
    }
    expect(last.status).toBe(429);
    expect(last.headers.get("retry-after")).toBe("17");
    expect(await last.json()).toMatchObject({ reason: "rate_limited", retry_after: 17 });
  });
});

describe("validateProfile", () => {
  it("accepts the array shape and the legacy limits", () => {
    expect(validateProfile({ bio: "  ", games: [" a ", "a", "b"], timezone: "" })).toEqual({
      ok: true,
      attrs: { bio: null, games: ["a", "b"], timezone: null },
    });
    expect(validateProfile({ bio: "x".repeat(1000), games: [], timezone: "UTC" }).ok).toBe(true);
  });
  it("rejects non-string games and non-list games", () => {
    expect(validateProfile({ games: [1] }).ok).toBe(false);
    expect(validateProfile({ games: "nope" }).ok).toBe(false);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("member journeys, live rows (agent-testdb)", () => {
  let fixture: MemberDataFixture;
  let db: Db;
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    db = fixture.db;
  });
  afterEach(() => fixture?.reset());
  afterAll(() => fixture?.dispose());
  const wipe = () => fixture.reset();
  const setup = async () => {
    await wipe();
    await db.insert(users).values([
      { id: ALICE.userId, username: "alice", member: true },
      { id: BOB.userId, username: "bob", member: true },
    ]);
    await db
      .insert(profiles)
      .values({ userId: ALICE.userId, bio: "live bio", games: ["Chess"], timezone: "UTC" });
    const sessions = createMemorySessionStore();
    const app = profilePages({
      sessionStore: sessions,
      store: createDbProfileStore(db),
      accessLog: (e) => recordAccess(db, e),
      throttle: async () => ({ limited: false }),
    });
    return { app, sessions };
  };

  it("every member-data read writes an access-log row; self-reads and 404s write none", async () => {
    const { app, sessions } = await setup();
    const bob = { cookie: await cookieFor(sessions, BOB) };
    expect((await app.request(`/members/${ALICE.userId}`, { headers: bob }, env)).status).toBe(200);
    expect((await app.request(`/members/${ALICE.userId}`, { headers: bob }, env)).status).toBe(200);
    expect((await app.request(`/members/999999999999999999`, { headers: bob }, env)).status).toBe(
      404,
    );
    expect((await app.request(`/profile`, { headers: bob }, env)).status).toBe(200);
    const rows = await db.select().from(memberDataAccessLogs);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({
        viewerDiscordId: BOB.userId,
        resource: "profile",
        action: "view",
        subjectUserIds: [ALICE.userId],
        subjectCount: 1,
        route: "profiles.show",
      });
    }
  });

  it("guest and non-member reads write no row and expose no data", async () => {
    const { app, sessions } = await setup();
    expect((await app.request(`/members/${ALICE.userId}`, {}, env)).status).toBe(302);
    const out = { cookie: await cookieFor(sessions, OUTSIDER) };
    expect((await app.request(`/members/${ALICE.userId}`, { headers: out }, env)).status).toBe(403);
    expect(await db.select().from(memberDataAccessLogs)).toHaveLength(0);
  });

  it("PATCH persists through Postgres, survives a roster refresh, and is visible on the next read", async () => {
    const { app, sessions } = await setup();
    const cookie = await cookieFor(sessions, BOB);
    const res = await app.request(
      `/members/${BOB.userId}`,
      {
        method: "PATCH",
        headers: { cookie, origin: APP_URL, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          bio: "bob writes",
          games_text: "Doom\nQuake",
          timezone: "Europe/Paris",
        }),
      },
      env,
    );
    expect(res.status).toBe(303);
    const again = await app.request(`/members/${BOB.userId}`, { headers: { cookie } }, env);
    const html = await again.text();
    expect(html).toContain("bob writes");
    expect(html).toContain("Quake");
    await app.request(
      `/members/${BOB.userId}`,
      {
        method: "PATCH",
        headers: { cookie, origin: APP_URL, "content-type": "application/json" },
        body: JSON.stringify({ bio: "v2", games: [], timezone: null }),
      },
      env,
    );
    expect((await db.select().from(profiles)).filter((p) => p.userId === BOB.userId)).toHaveLength(
      1,
    );
  });

  it("retries the pending receipt before sending a newer leaderboard preference", async ({
    onTestFinished,
  }) => {
    const { sessions } = await setup();
    const bindings = {
      ...env,
      ADMIN_DB: db,
      SESSION_STORE: sessions,
      BOT_ENDPOINT_URL: "https://bot.example.test",
      BOT_KEY_ID: "profile-fixture",
      BOT_SHARED_SECRET: "fixture-only-profile-bot-signing-key",
      LEADERBOARD_SYNC_ENABLED: "1",
    };
    let botHides = false;
    const send = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_, init) => {
        // Discord's side saves the hide and the reply never arrives.
        botHides = JSON.parse(String(init?.body)).opted_out;
        throw new Error("upstream transport failed");
      })
      .mockResolvedValueOnce(Response.json({ ok: true, result: { opted_out: true } }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { opted_out: false } }));
    vi.stubGlobal("fetch", send);
    onTestFinished(() => void vi.unstubAllGlobals());
    const headers = {
      cookie: await cookieFor(sessions, ALICE),
      origin: APP_URL,
      accept: "application/json",
    };
    const kit = (body: unknown, config = bindings) => {
      const form = body instanceof URLSearchParams;
      return writeKitProfile(
        new Request(`${APP_URL}/members/${ALICE.userId}`, {
          method: form ? "POST" : "PATCH",
          headers: form ? headers : { ...headers, "content-type": "application/json" },
          body: form ? body : JSON.stringify(body),
        }),
        config,
        undefined,
        { throttle: async () => ({ limited: false }) },
      );
    };
    await db.execute(sql`alter table profiles drop column leaderboard_sync`);
    try {
      const disabled = { ...bindings, LEADERBOARD_SYNC_ENABLED: "" };
      for (const choice of [true, false]) {
        const result = await kit({ games: [], leaderboard_opt_out: choice }, disabled);
        expect(result).toMatchObject({ status: 200 });
      }
    } finally {
      await db.execute(sql`alter table profiles add column leaderboard_sync jsonb`);
    }
    expect(send).not.toHaveBeenCalled();
    const hide = { games: [], leaderboard_opt_out: true };
    const expectSyncStatus = async (message: string) => {
      const result = await kit(hide);
      expect(result).toMatchObject({ status: 503 });
      expect(await (result as Response).json()).toMatchObject({
        error: "leaderboard_sync_pending",
        message,
      });
    };
    await expectSyncStatus(LEADERBOARD_SYNC_PENDING);
    expect(botHides).toBe(true);
    expect((await createDbProfileStore(db).find(ALICE.userId))?.leaderboardOptOut).toBe(true);
    const show = new URLSearchParams({
      _method: "PATCH",
      games_text: "",
      leaderboard_opt_out: "0",
    });
    expect(await kit(show)).toMatchObject({ status: 200 });
    expect((await createDbProfileStore(db).find(ALICE.userId))?.leaderboardOptOut).toBe(false);
    const requests = send.mock.calls.map(([url, init], index) => {
      expect(url).toBe("https://bot.example.test/internal/actions");
      const body = String(init?.body);
      expect(JSON.parse(body)).toEqual({
        action: "leaderboard_opt_out",
        guild_id: bindings.DISCORD_GUILD_ID,
        discord_id: ALICE.userId,
        opted_out: index < 2,
      });
      const signed = new Headers(init?.headers);
      return { body, nonce: signed.get("X-TWO-Nonce"), key: signed.get("Idempotency-Key") };
    });
    expect(requests[0]?.key).toMatch(/^[\da-f-]{36}$/);
    expect(requests[1]).toMatchObject({ body: requests[0]?.body, key: requests[0]?.key });
    expect(requests[1]?.nonce).not.toBe(requests[0]?.nonce);
    expect(requests[2]?.key).not.toBe(requests[1]?.key);

    // Never applied this time, and the member reads the same words.
    send.mockResolvedValueOnce(
      Response.json(
        { ok: false, error: { code: "action_not_allowed", message: "Disabled", retryable: false } },
        { status: 403 },
      ),
    );
    await expectSyncStatus(LEADERBOARD_SYNC_PENDING);
    await expectSyncStatus(LEADERBOARD_SYNC_PENDING);
    await db.update(profiles).set({
      leaderboardSync: { optedOut: false, key: crypto.randomUUID(), expiresAt: 0 },
    });
    expect(await kit(hide)).toMatchObject({ status: 200 });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("stops vouching for Discord's list the moment a choice is saved, until a list holds it", async ({
    onTestFinished,
  }) => {
    const { sessions } = await setup();
    const bot = await createWebV1Fixture(process.env.DATABASE_URL!);
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error("bot unreachable"));
    vi.stubGlobal("fetch", send);
    onTestFinished(async () => {
      vi.unstubAllGlobals();
      await bot.dispose();
    });
    await bot.sql`create table web_v1.leaderboard_visibility (guild_id text, web_list text, web_hides_digest text)`;
    const list = "2026-12-20T00:00:00.000000Z";
    const discordHolds = async (...ids: string[]) => {
      await bot.sql`delete from web_v1.leaderboard_visibility`;
      await bot.sql`insert into web_v1.leaderboard_visibility
        values (${env.DISCORD_GUILD_ID}, ${list}, encode(sha256(convert_to(${ids.join()}, 'UTF8')), 'hex'))`;
    };
    const read = { begin: (run: (tx: unknown) => unknown) => run(bot.sql) } as unknown as Sql;
    const confirmed = (guild = env.DISCORD_GUILD_ID) =>
      confirmedDiscordList(fixture.client, read, guild);
    const save = async (hide: boolean, direct: string) => {
      const result = await writeKitProfile(
        new Request(`${APP_URL}/members/${ALICE.userId}`, {
          method: "PATCH",
          headers: {
            cookie: await cookieFor(sessions, ALICE),
            origin: APP_URL,
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ games: [], leaderboard_opt_out: hide }),
        }),
        {
          ...env,
          ADMIN_DB: db,
          SESSION_STORE: sessions,
          BOT_ENDPOINT_URL: "https://bot.example.test",
          BOT_KEY_ID: "profile-fixture",
          BOT_SHARED_SECRET: "fixture-only-profile-bot-signing-key",
          LEADERBOARD_SYNC_ENABLED: direct,
        } as Env,
        undefined,
        { throttle: async () => ({ limited: false }) },
      );
      return (result as { status: number }).status;
    };

    for (const [direct, status] of [
      ["", 200],
      ["1", 503],
    ] as const) {
      await discordHolds();
      expect(await confirmed()).toBe(list);
      expect(await save(true, direct)).toBe(status);
      expect(await confirmed()).toBeNull();
      await discordHolds(ALICE.userId);
      expect(await confirmed()).toBe(list);
      await expect(confirmed("999999999999999999")).rejects.toThrow("not belong to this server");
      expect(await save(false, "")).toBe(200);
      expect(await confirmed()).toBeNull();
    }
    expect(send).toHaveBeenCalledTimes(1);

    // route-inventory: GET /leaderboards/discord-sync
    const unread = await mountedApp.request(KIT_DISCORD_SYNC_ROUTE.path, {}, env);
    expect(unread.status).toBe(503);
    expect(unread.headers.get("cache-control")).toBe("no-store");
    expect(await unread.json()).toEqual({ list: null });
  });

  it("a throwing sink with real profile rows refuses the read (503)", async () => {
    await setup();
    const sessions = createMemorySessionStore();
    const app = profilePages({
      sessionStore: sessions,
      store: createDbProfileStore(db),
      accessLog: async () => {
        throw new Error("insert failed");
      },
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app.request(
      `/members/${ALICE.userId}`,
      { headers: { cookie: await cookieFor(sessions, BOB) } },
      env,
    );
    expect(res.status).toBe(503);
    spy.mockRestore();
  });
});
