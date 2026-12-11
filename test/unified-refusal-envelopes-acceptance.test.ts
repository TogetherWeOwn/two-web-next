// route-inventory: PUT /events/:key/rsvp
// route-inventory: POST /events
// route-inventory: PATCH /events/:key
// route-inventory: PATCH /members/:user
// route-inventory: POST /members/:user
import type { Context } from "hono";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvWithAdminDb } from "../src/admin/db";
import type { Db } from "../src/db/index";
import type { Env, Session } from "../src/env";
import { registerRsvpRoutes } from "../src/events/routes-rsvp";
import { registerWriteRoutes } from "../src/events/routes-writes";
import { profilesApp } from "../src/profiles/routes";
import { createMemoryProfileStore } from "../src/profiles/store";
import { requestLog } from "../src/request-log";
import { sameOrigin } from "../src/same-origin";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import { expiredWriteBounce } from "../src/write-recovery";

const RAY = "0123456789abcdef-LHR";
const APP_URL = "https://next.example.test";
const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const ULID_KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TIMEZONE_ERROR = "Choose a valid IANA timezone, e.g. Europe/London.";
const NON_OWNER_MESSAGE = "You can only edit your own profile.";

function loggedRequestIds(log: { mock: { calls: unknown[][] } }): string[] {
  const ids: string[] = [];
  for (const [line] of log.mock.calls) {
    try {
      const parsed = JSON.parse(String(line)) as { event?: string; request_id?: string };
      if (parsed.event === "http.request" && typeof parsed.request_id === "string")
        ids.push(parsed.request_id);
    } catch {}
  }
  return ids;
}

function recoveryHarness(logged: boolean, jsonOnly: boolean) {
  const inner = new Hono<{ Bindings: Env }>();
  const handler = (c: Context) => expiredWriteBounce(c, jsonOnly);
  inner.post("/probe", handler);
  if (!logged) return inner;
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

const recoveryEnv = { APP_URL, SESSION_SECRET } as Env;

function rsvpHarness(logged: boolean, who: Session | null) {
  const inner = new Hono<{ Bindings: Env }>();
  registerRsvpRoutes(inner, async () => who);
  if (!logged) return inner;
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

const rsvpEnv = { APP_URL, SESSION_SECRET } as Env;

const member: Session = {
  id: "rsvp-member",
  username: "member",
  avatar: null,
  member: true,
  moderator: false,
};
const outsider: Session = { ...member, id: "rsvp-outsider", member: false };
const moderator: Session = {
  id: "event-moderator",
  username: "moderator",
  avatar: null,
  member: true,
  moderator: true,
};
const plainMember: Session = { ...moderator, id: "event-member", moderator: false };

const throwingDb = new Proxy({} as Db, {
  get: (_, key) => {
    if (key === "then") return undefined;
    throw new Error("fixture must not query a DB");
  },
});

function eventHarness(logged: boolean, who: Session | null) {
  const inner = new Hono<{ Bindings: Env }>();
  registerWriteRoutes(inner, async () => who);
  if (!logged) return inner;
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

const eventEnv: EnvWithAdminDb = {
  APP_URL,
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_GUILD_ID: "fixture",
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
  DISCORD_BOT_TOKEN: "fixture",
  SESSION_SECRET,
  ADMIN_DB: throwingDb,
};

const OWNER_ID = "100000000000000001";
const OTHER_ID = "100000000000000002";

async function profileHarness(logged: boolean) {
  const sessions = createMemorySessionStore();
  const token = newSessionToken();
  await sessions.create({
    tokenHash: await hashToken(token),
    userId: OWNER_ID,
    username: "alice",
    avatar: null,
    member: true,
    moderator: false,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const cookie = (
    await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    })
  ).split(";")[0]!;
  const store = createMemoryProfileStore([
    {
      id: OWNER_ID,
      username: "alice",
      avatar: null,
      bio: "Hi",
      games: ["Chess"],
      timezone: "UTC",
    },
  ]);
  const inner = profilesApp({
    sessionStore: sessions,
    store,
    accessLog: async () => true,
    throttle: async () => ({ limited: false }),
  });
  let client: { request: typeof inner.request } = inner;
  if (logged) {
    const router = new Hono<{ Bindings: Env }>();
    router.use("*", requestLog);
    router.route("/", inner);
    client = router;
  }
  const env = { APP_URL, SESSION_SECRET } as Env;
  return { client, env, cookie };
}

function originHarness(logged: boolean) {
  const inner = new Hono<{ Bindings: Env }>();
  inner.use("*", sameOrigin);
  inner.all("*", (c) => c.json({ ok: true }));
  if (!logged) return inner;
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

const originEnv = {
  APP_URL,
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
} as Env;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("expired-write recovery refusal", () => {
  it("logged JSON 401 uses unauthenticated with request_id and recovery", async () => {
    const res = await recoveryHarness(true, false).request(
      "/probe",
      { method: "POST", headers: { accept: "application/json", "cf-ray": RAY } },
      recoveryEnv,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
      request_id: RAY,
    });
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("bare JSON 401 uses unauthenticated without request_id", async () => {
    const res = await recoveryHarness(false, false).request(
      "/probe",
      { method: "POST", headers: { accept: "application/json", "cf-ray": RAY } },
      recoveryEnv,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "unauthenticated", recovery: "/auth/recover?next=%2Fevents" });
    expect("request_id" in body).toBe(false);
  });

  it("logged jsonOnly 401 without headers uses unauthenticated with request_id", async () => {
    const res = await recoveryHarness(true, true).request(
      "/probe",
      { method: "POST", headers: { "cf-ray": RAY } },
      recoveryEnv,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
      request_id: RAY,
    });
  });

  it("native form POST still 303s to recovery (control)", async () => {
    const res = await recoveryHarness(true, false).request(
      "/probe",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-ray": RAY },
      },
      recoveryEnv,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
  });
});

describe("RSVP refusals", () => {
  const put = (
    logged: boolean,
    who: Session | null,
    key: string,
    body: unknown,
    extra: Record<string, string> = {},
  ) =>
    rsvpHarness(logged, who).request(
      `/events/${key}/rsvp`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
          ...extra,
        },
        body: JSON.stringify(body),
      },
      rsvpEnv,
    );

  it("guest PUT 401 carries request_id when logged", async () => {
    const res = await put(true, null, ULID_KEY, { status: "going" });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(await res.json()).toEqual({ error: "unauthenticated", request_id: RAY });
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("guest PUT 401 omits request_id on a bare mount (control)", async () => {
    const res = await put(false, null, ULID_KEY, { status: "going" });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "unauthenticated" });
    expect("request_id" in body).toBe(false);
  });

  it("non-member PUT 403 carries request_id when logged", async () => {
    const res = await put(true, outsider, ULID_KEY, { status: "going" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", request_id: RAY });
  });

  it("non-member PUT 403 omits request_id on a bare mount (control)", async () => {
    const res = await put(false, outsider, ULID_KEY, { status: "going" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "forbidden" });
    expect("request_id" in body).toBe(false);
  });

  it("invalid status PUT 422 carries request_id when logged", async () => {
    const res = await put(true, member, ULID_KEY, { status: "definitely" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "invalid",
      fields: { status: ["status is invalid"] },
      request_id: RAY,
    });
  });

  it("invalid status PUT 422 omits request_id on a bare mount (control)", async () => {
    const res = await put(false, member, ULID_KEY, { status: "definitely" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "invalid", fields: { status: ["status is invalid"] } });
    expect("request_id" in body).toBe(false);
  });

  it("foreign user_id PUT 403 carries request_id when logged", async () => {
    const res = await put(true, member, ULID_KEY, { status: "going", user_id: "someone-else" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", request_id: RAY });
  });

  it("forged-key PUT 404 carries request_id when logged", async () => {
    const res = await put(true, member, "forged", { status: "going" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", request_id: RAY });
  });

  it("forged-key PUT 404 omits request_id on a bare mount (control)", async () => {
    const res = await put(false, member, "forged", { status: "going" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "not_found" });
    expect("request_id" in body).toBe(false);
  });

  it("RSVP refusals never use Unauthorized (control)", async () => {
    const bodies = [
      await (await put(true, null, ULID_KEY, { status: "going" })).text(),
      await (await put(true, outsider, ULID_KEY, { status: "going" })).text(),
      await (await put(true, member, ULID_KEY, { status: "definitely" })).text(),
    ];
    for (const text of bodies) expect(text).not.toContain("Unauthorized");
  });
});

describe("moderator event-write refusals", () => {
  it("guest POST 401 carries request_id when logged", async () => {
    const res = await eventHarness(true, null).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(await res.json()).toEqual({ error: "unauthenticated", request_id: RAY });
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("guest POST 401 omits request_id on a bare mount (control)", async () => {
    const res = await eventHarness(false, null).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "unauthenticated" });
    expect("request_id" in body).toBe(false);
  });

  it("non-moderator POST 403 carries request_id when logged", async () => {
    const res = await eventHarness(true, plainMember).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", request_id: RAY });
  });

  it("non-moderator POST 403 omits request_id on a bare mount (control)", async () => {
    const res = await eventHarness(false, plainMember).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "forbidden" });
    expect("request_id" in body).toBe(false);
  });

  it("POST 422 keeps error plus fields with request_id (control)", async () => {
    const res = await eventHarness(true, moderator).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({
          title: "JSON schedule proof",
          starts_at: "2026-11-04 20:00",
          timezone: "Europe/London",
        }),
      },
      eventEnv,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "invalid",
      fields: { ends_at: "When does it end?" },
      request_id: RAY,
    });
  });

  it("POST 422 omits request_id on a bare mount (control)", async () => {
    const res = await eventHarness(false, moderator).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({
          title: "JSON schedule proof",
          starts_at: "2026-11-04 20:00",
          timezone: "Europe/London",
        }),
      },
      eventEnv,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "invalid", fields: { ends_at: "When does it end?" } });
    expect("request_id" in body).toBe(false);
  });

  it("POST 415 carries request_id when logged", async () => {
    const res = await eventHarness(true, moderator).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "text/plain", accept: "application/json", "cf-ray": RAY },
        body: "not an event body",
      },
      eventEnv,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "unsupported_media_type", request_id: RAY });
  });

  it("POST 415 omits request_id on a bare mount (control)", async () => {
    const res = await eventHarness(false, moderator).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "text/plain", accept: "application/json", "cf-ray": RAY },
        body: "not an event body",
      },
      eventEnv,
    );
    expect(res.status).toBe(415);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "unsupported_media_type" });
    expect("request_id" in body).toBe(false);
  });

  it("PATCH forged-key 404 carries request_id when logged", async () => {
    const res = await eventHarness(true, moderator).request(
      "/events/forged",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({}),
      },
      eventEnv,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", request_id: RAY });
  });

  it("PATCH forged-key 404 omits request_id on a bare mount (control)", async () => {
    const res = await eventHarness(false, moderator).request(
      "/events/forged",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({}),
      },
      eventEnv,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "not_found" });
    expect("request_id" in body).toBe(false);
  });
});

describe("profile-save refusals", () => {
  const invalidProfile = { bio: "a", timezone: "Mars/Base", games: ["Go"] };

  it("PATCH 422 uses error plus fields with request_id when logged", async () => {
    const { client, env, cookie } = await profileHarness(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify(invalidProfile),
      },
      env,
    );
    expect(res.status).toBe(422);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(await res.json()).toEqual({
      error: "invalid",
      fields: { timezone: TIMEZONE_ERROR },
      request_id: RAY,
    });
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("PATCH 422 bare uses error plus fields without request_id", async () => {
    const { client, env, cookie } = await profileHarness(false);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify(invalidProfile),
      },
      env,
    );
    expect(res.status).toBe(422);
    expect(res.headers.get("x-request-id")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "invalid", fields: { timezone: TIMEZONE_ERROR } });
    expect("request_id" in body).toBe(false);
  });

  it("PATCH 415 answers JSON with request_id for JSON callers when logged", async () => {
    const { client, env, cookie } = await profileHarness(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "text/plain",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: "not a save body",
      },
      env,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.error).toBe("string");
    expect(body.request_id).toBe(RAY);
  });

  it("PATCH 415 bare answers JSON without request_id for JSON callers", async () => {
    const { client, env, cookie } = await profileHarness(false);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "text/plain",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: "not a save body",
      },
      env,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.error).toBe("string");
    expect("request_id" in body).toBe(false);
  });

  it("POST 405 answers JSON with request_id for JSON callers when logged", async () => {
    const { client, env, cookie } = await profileHarness(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.error).toBe("string");
    expect(body.request_id).toBe(RAY);
  });

  it("POST 405 bare answers JSON without request_id for JSON callers", async () => {
    const { client, env, cookie } = await profileHarness(false);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.error).toBe("string");
    expect("request_id" in body).toBe(false);
  });

  it("cross-member PATCH 403 carries request_id when logged", async () => {
    const { client, env, cookie } = await profileHarness(true);
    const res = await client.request(
      `/members/${OTHER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "forbidden",
      message: NON_OWNER_MESSAGE,
      request_id: RAY,
    });
  });

  it("cross-member PATCH 403 omits request_id on a bare mount (control)", async () => {
    const { client, env, cookie } = await profileHarness(false);
    const res = await client.request(
      `/members/${OTHER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "forbidden", message: NON_OWNER_MESSAGE });
    expect("request_id" in body).toBe(false);
  });

  it("cross-member HTML refusal is preserved for browsers (control)", async () => {
    const { client, env, cookie } = await profileHarness(true);
    const res = await client.request(
      `/members/${OTHER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "text/html",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Only your own profile");
    expect(html).toContain('data-testid="error-own-profile"');
  });
});

describe("same-origin guard refusal", () => {
  it("cross-origin JSON 403 carries request_id when logged", async () => {
    const res = await originHarness(true).request(
      "/events",
      {
        method: "POST",
        headers: { origin: "https://evil.test", accept: "application/json", "cf-ray": RAY },
      },
      originEnv,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "cross_origin", request_id: RAY });
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("cross-origin JSON 403 omits request_id on a bare mount (control)", async () => {
    const res = await originHarness(false).request(
      "/events",
      {
        method: "POST",
        headers: { origin: "https://evil.test", accept: "application/json", "cf-ray": RAY },
      },
      originEnv,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "cross_origin" });
    expect("request_id" in body).toBe(false);
  });

  it("cross-origin HTML negotiates to the forbidden page (control)", async () => {
    // A generic path: POST /events is a JSON-only contract that keeps JSON
    // even for browsers, so negotiation is proven off that contract.
    const res = await originHarness(true).request(
      "/probe",
      {
        method: "POST",
        headers: { origin: "https://evil.test", accept: "text/html", "cf-ray": RAY },
      },
      originEnv,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("same-origin POST passes through (control)", async () => {
    const res = await originHarness(true).request(
      "/events",
      {
        method: "POST",
        headers: { origin: APP_URL, accept: "application/json", "cf-ray": RAY },
      },
      originEnv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("refusal vocabulary", () => {
  it("no JSON refusal uses Unauthorized", async () => {
    const recovery = await recoveryHarness(true, false).request(
      "/probe",
      { method: "POST", headers: { accept: "application/json", "cf-ray": RAY } },
      recoveryEnv,
    );
    const rsvp = await rsvpHarness(true, null).request(
      `/events/${ULID_KEY}/rsvp`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ status: "going" }),
      },
      rsvpEnv,
    );
    const event = await eventHarness(true, null).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    for (const res of [recovery, rsvp, event]) {
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain("Unauthorized");
    }
  });

  it("RSVP and event-write 401s pin unauthenticated (control)", async () => {
    const rsvp = await rsvpHarness(true, null).request(
      `/events/${ULID_KEY}/rsvp`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ status: "going" }),
      },
      rsvpEnv,
    );
    const event = await eventHarness(true, null).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cf-ray": RAY },
        body: JSON.stringify({ title: "Seed swap" }),
      },
      eventEnv,
    );
    expect(((await rsvp.json()) as { error?: string }).error).toBe("unauthenticated");
    expect(((await event.json()) as { error?: string }).error).toBe("unauthenticated");
  });
});
