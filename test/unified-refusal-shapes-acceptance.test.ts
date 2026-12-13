// route-inventory: PUT /events/:key/rsvp
// route-inventory: POST /events
// route-inventory: PATCH /members/:user
// route-inventory: POST /members/:user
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
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";

const RAY = "0123456789abcdef-LHR";
const APP_URL = "https://next.example.test";
const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const ULID_KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OWNER_ID = "100000000000000001";

const member: Session = {
  id: "shape-member",
  username: "member",
  avatar: null,
  member: true,
  moderator: false,
};
const moderator: Session = {
  id: "shape-moderator",
  username: "moderator",
  avatar: null,
  member: true,
  moderator: true,
};

const throwingDb = new Proxy({} as Db, {
  get: (_, key) => {
    if (key === "then") return undefined;
    throw new Error("fixture must not query a DB");
  },
});

function loggedMount(register: (app: Hono<{ Bindings: Env }>) => void) {
  const inner = new Hono<{ Bindings: Env }>();
  register(inner);
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

function bareMount(register: (app: Hono<{ Bindings: Env }>) => void) {
  const inner = new Hono<{ Bindings: Env }>();
  register(inner);
  return inner;
}

const rsvpEnv = { APP_URL, SESSION_SECRET } as Env;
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
const profileEnv = { APP_URL, SESSION_SECRET } as Env;

const rsvp422 = (logged: boolean) =>
  (logged
    ? loggedMount((app) => registerRsvpRoutes(app, async () => member))
    : bareMount((app) => registerRsvpRoutes(app, async () => member))
  ).request(
    `/events/${ULID_KEY}/rsvp`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "cf-ray": RAY,
      },
      body: JSON.stringify({ status: "definitely" }),
    },
    rsvpEnv,
  );

const event422 = (logged: boolean) =>
  (logged
    ? loggedMount((app) => registerWriteRoutes(app, async () => moderator))
    : bareMount((app) => registerWriteRoutes(app, async () => moderator))
  ).request(
    "/events",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "cf-ray": RAY,
      },
      body: JSON.stringify({
        title: "JSON schedule proof",
        starts_at: "2026-11-04 20:00",
        timezone: "Europe/London",
      }),
    },
    eventEnv,
  );

async function profileClient(logged: boolean) {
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
  if (!logged) return { client: inner, cookie };
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return { client: router, cookie };
}

const profile422 = async (logged: boolean) => {
  const { client, cookie } = await profileClient(logged);
  return client.request(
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
      body: JSON.stringify({ bio: "a", timezone: "Mars/Base", games: ["Go"] }),
    },
    profileEnv,
  );
};

const rsvp405 = (logged: boolean) =>
  (logged
    ? loggedMount((app) => registerRsvpRoutes(app, async () => member))
    : bareMount((app) => registerRsvpRoutes(app, async () => member))
  ).request(
    `/events/${ULID_KEY}/rsvp`,
    {
      method: "POST",
      headers: { accept: "application/json", "cf-ray": RAY },
    },
    rsvpEnv,
  );

const profile405 = async (logged: boolean) => {
  const { client, cookie } = await profileClient(logged);
  return client.request(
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
    profileEnv,
  );
};

const profile415 = async (logged: boolean) => {
  const { client, cookie } = await profileClient(logged);
  return client.request(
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
    profileEnv,
  );
};

const event415 = (logged: boolean) =>
  (logged
    ? loggedMount((app) => registerWriteRoutes(app, async () => moderator))
    : bareMount((app) => registerWriteRoutes(app, async () => moderator))
  ).request(
    "/events",
    {
      method: "POST",
      headers: { "content-type": "text/plain", accept: "application/json", "cf-ray": RAY },
      body: "not an event body",
    },
    eventEnv,
  );

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("one JSON 422 shape", () => {
  it("logged 422s share error plus fields plus request_id with error invalid", async () => {
    const responses = [await rsvp422(true), await event422(true), await profile422(true)];
    const bodies: Record<string, unknown>[] = [];
    for (const res of responses) {
      expect(res.status).toBe(422);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["error", "fields", "request_id"]);
      expect(body.error).toBe("invalid");
      expect(typeof body.fields).toBe("object");
      expect(body.request_id).toBe(RAY);
      bodies.push(body);
    }
    const shapes = bodies.map((body) => Object.keys(body).sort().join(","));
    expect(new Set(shapes).size).toBe(1);
  });

  it("bare 422s share error plus fields without request_id", async () => {
    const responses = [await rsvp422(false), await event422(false), await profile422(false)];
    for (const res of responses) {
      expect(res.status).toBe(422);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["error", "fields"]);
      expect(body.error).toBe("invalid");
      expect("request_id" in body).toBe(false);
    }
  });
});

describe("one JSON 405/415 shape", () => {
  it("logged JSON 405/415 share one envelope with request_id", async () => {
    const responses = [
      await rsvp405(true),
      await profile405(true),
      await profile415(true),
      await event415(true),
    ];
    const keySets: string[] = [];
    for (const res of responses) {
      expect([405, 415]).toContain(res.status);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(typeof body.error).toBe("string");
      expect(body.request_id).toBe(res.headers.get("x-request-id"));
      expect(body.request_id).toBe(RAY);
      keySets.push(Object.keys(body).sort().join(","));
    }
    expect(new Set(keySets).size).toBe(1);
  });

  it("bare JSON 405/415 share one envelope without request_id", async () => {
    const responses = [
      await rsvp405(false),
      await profile405(false),
      await profile415(false),
      await event415(false),
    ];
    const keySets: string[] = [];
    for (const res of responses) {
      expect([405, 415]).toContain(res.status);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(typeof body.error).toBe("string");
      expect("request_id" in body).toBe(false);
      keySets.push(Object.keys(body).sort().join(","));
    }
    expect(new Set(keySets).size).toBe(1);
  });

  it("405s share one error value and 415s share one error value", async () => {
    const errorOf = async (res: Response): Promise<unknown> => {
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      return ((await res.json()) as { error?: unknown }).error;
    };
    const rsvp = await errorOf(await rsvp405(true));
    const post = await errorOf(await profile405(true));
    const patch = await errorOf(await profile415(true));
    const event = await errorOf(await event415(true));
    expect(typeof rsvp).toBe("string");
    expect(typeof patch).toBe("string");
    expect(rsvp).toBe(post);
    expect(patch).toBe(event);
  });
});

describe("browser negotiation parity", () => {
  it("profile PATCH 415 renders HTML for browsers (control)", async () => {
    const { client, cookie } = await profileClient(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "text/plain",
          accept: "text/html",
          "cf-ray": RAY,
        },
        body: "not a save body",
      },
      profileEnv,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain('class="recovery-code" aria-hidden="true">415<');
  });

  it("profile PATCH 415 keeps text for text/plain callers (control)", async () => {
    const { client, cookie } = await profileClient(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "PATCH",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "text/plain",
          accept: "text/plain",
          "cf-ray": RAY,
        },
        body: "not a save body",
      },
      profileEnv,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Unsupported Media Type");
  });

  it("profile POST 405 keeps text for browsers (control)", async () => {
    const { client, cookie } = await profileClient(true);
    const res = await client.request(
      `/members/${OWNER_ID}`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: APP_URL,
          "content-type": "application/json",
          accept: "text/html",
          "cf-ray": RAY,
        },
        body: JSON.stringify({}),
      },
      profileEnv,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, PATCH, POST");
    expect(await res.text()).toBe("Method Not Allowed");
  });

  it("RSVP 405 keeps an empty body with Allow for browsers (control)", async () => {
    const res = await loggedMount((app) => registerRsvpRoutes(app, async () => member)).request(
      `/events/${ULID_KEY}/rsvp`,
      { method: "POST", headers: { accept: "text/html", "cf-ray": RAY } },
      rsvpEnv,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("PUT, DELETE");
    expect(await res.text()).toBe("");
  });

  it("event 415 stays JSON-only for browsers (control)", async () => {
    const res = await loggedMount((app) => registerWriteRoutes(app, async () => moderator)).request(
      "/events",
      {
        method: "POST",
        headers: { "content-type": "text/plain", accept: "text/html", "cf-ray": RAY },
        body: "not an event body",
      },
      eventEnv,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("405s keep their Allow headers (control)", async () => {
    const rsvp = await rsvp405(true);
    expect(rsvp.status).toBe(405);
    expect(rsvp.headers.get("Allow")).toBe("PUT, DELETE");
    const profile = await profile405(true);
    expect(profile.status).toBe(405);
    expect(profile.headers.get("Allow")).toBe("GET, PATCH, POST");
  });
});
