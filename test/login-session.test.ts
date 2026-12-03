import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import { describe, expect, it } from "vitest";
import { issueSession } from "../src/auth/session-hooks";
import type { Env } from "../src/env";
import { AUTH_STATUS_COOKIE } from "../src/http/auth-status";
import { issueLoginSession } from "../src/http/login-session";
import { readSignedSessionToken } from "../src/http/session";
import { SESSION_COOKIE } from "../src/session-cookie";
import {
  createMemorySessionStore,
  type DbSessionRow,
  hashToken,
  SESSION_TTL_SECONDS,
  type SessionStore,
} from "../src/sessions";

const SECRET = "login-session-test-secret";
const env = { SESSION_SECRET: SECRET } as Env;
const honoOptions = {
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "Lax",
  maxAge: SESSION_TTL_SECONDS,
} as const;

function rowFor(userId: string): DbSessionRow {
  return { userId, username: `user-${userId}`, avatar: null, member: true, moderator: false };
}

function requestWith(cookie?: string) {
  return new Request("https://example.test/auth/discord/callback", {
    headers: cookie ? { cookie } : {},
  });
}

async function issue(store: SessionStore, row: DbSessionRow, cookie?: string) {
  const lines: string[] = [];
  const status = await issueLoginSession(
    { request: requestWith(cookie), env, appendCookie: (line) => lines.push(line) },
    store,
    row,
  );
  const pair = lines[0]?.split(";")[0] ?? "";
  const token = await readSignedSessionToken(requestWith(pair), SECRET);
  if (typeof token !== "string") throw new Error("no signed session cookie");
  return { lines, status, pair, token };
}

describe("issueLoginSession", () => {
  it("emits session then auth-status cookies byte-equal to Hono's signed cookies", async () => {
    const store = createMemorySessionStore();
    const { lines, status, token } = await issue(store, rowFor("1001"));
    const statusKey = await store.statusHash(await hashToken(token));
    expect(status).toBe(true);
    expect(statusKey).toBeTruthy();
    expect(lines).toEqual([
      await generateSignedCookie(SESSION_COOKIE, token, SECRET, honoOptions),
      await generateSignedCookie(AUTH_STATUS_COOKIE, statusKey as string, SECRET, honoOptions),
    ]);
    expect(await store.get(await hashToken(token))).toMatchObject({ userId: "1001" });
  });

  it("revokes a validly signed prior bearer, even another user's", async () => {
    const store = createMemorySessionStore();
    const prior = await issue(store, rowFor("2001"));
    const next = await issue(store, rowFor("2002"), prior.pair);
    expect(await store.get(await hashToken(prior.token))).toBeNull();
    expect(await store.get(await hashToken(next.token))).toMatchObject({ userId: "2002" });
  });

  it("ignores a tampered prior bearer and keeps that session live", async () => {
    const store = createMemorySessionStore();
    const prior = await issue(store, rowFor("3001"));
    const forged = `${SESSION_COOKIE}=${encodeURIComponent(`${prior.token}.${"A".repeat(43)}=`)}`;
    const next = await issue(store, rowFor("3002"), forged);
    expect(await store.get(await hashToken(prior.token))).toMatchObject({ userId: "3001" });
    expect(await store.get(await hashToken(next.token))).toMatchObject({ userId: "3002" });
  });

  it("honours a quoted first pair, as Hono does", async () => {
    const store = createMemorySessionStore();
    const prior = await issue(store, rowFor("3101"));
    const [name, value] = prior.pair.split("=");
    await issue(store, rowFor("3102"), `${name}="${value}"`);
    expect(await store.get(await hashToken(prior.token))).toBeNull();
  });

  it("uses only the first wire-valid pair, so a forged first pair shields a later valid one", async () => {
    const store = createMemorySessionStore();
    const prior = await issue(store, rowFor("3201"));
    const forged = `${SESSION_COOKIE}=${encodeURIComponent(`${prior.token}.${"A".repeat(43)}=`)}`;
    await issue(store, rowFor("3202"), `${forged}; ${prior.pair}`);
    expect(await store.get(await hashToken(prior.token))).toMatchObject({ userId: "3201" });
  });

  it("rotates the same user's older sessions", async () => {
    const store = createMemorySessionStore();
    const first = await issue(store, rowFor("4001"));
    const second = await issue(store, rowFor("4001"));
    expect(await store.get(await hashToken(first.token))).toBeNull();
    expect(await store.get(await hashToken(second.token))).toMatchObject({ userId: "4001" });
  });

  it("emits only the session cookie when the store has no status key", async () => {
    const store: SessionStore = { ...createMemorySessionStore(), statusHash: async () => null };
    const { lines, status } = await issue(store, rowFor("5001"));
    expect(status).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
  });
});

describe("issueSession Hono adapter", () => {
  it("appends both cookies to the response and enables the status probe", async () => {
    const store = createMemorySessionStore();
    const app = new Hono<{ Bindings: Env }>();
    let enabled: unknown;
    app.get("/", async (c) => {
      await issueSession(c, store, rowFor("6001"));
      enabled = (c as unknown as { get(key: string): unknown }).get("authStatusEnabled");
      return c.body(null, 204);
    });
    const res = await app.request("/", {}, env);
    const cookies = res.headers.getSetCookie();
    expect(res.status).toBe(204);
    expect(enabled).toBe(true);
    expect(cookies.map((line) => line.split("=")[0])).toEqual([SESSION_COOKIE, AUTH_STATUS_COOKIE]);
    const token = await readSignedSessionToken(requestWith(cookies[0]?.split(";")[0]), SECRET);
    expect(await store.get(await hashToken(token as string))).toMatchObject({ userId: "6001" });
  });

  it("keeps the session cookie on the error response when the status lookup throws", async () => {
    const store: SessionStore = {
      ...createMemorySessionStore(),
      statusHash: async () => {
        throw new Error("status lookup failed");
      },
    };
    const app = new Hono<{ Bindings: Env }>();
    let enabled: unknown = "unset";
    app.get("/", async (c) => {
      try {
        await issueSession(c, store, rowFor("6101"));
      } finally {
        enabled = (c as unknown as { get(key: string): unknown }).get("authStatusEnabled");
      }
      return c.body(null, 204);
    });
    app.onError((_err, c) => c.body(null, 500));
    const res = await app.request("/", {}, env);
    expect(res.status).toBe(500);
    expect(enabled).toBeUndefined();
    expect(res.headers.getSetCookie().map((line) => line.split("=")[0])).toEqual([SESSION_COOKIE]);
  });
});
