import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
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
const cookieOptions = {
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
  it("emits session then auth-status cookies with the signed wire format", async () => {
    const store = createMemorySessionStore();
    const { lines, status, token } = await issue(store, rowFor("1001"));
    const statusKey = await store.statusHash(await hashToken(token));
    expect(status).toBe(true);
    expect(statusKey).toBeTruthy();
    expect(lines).toEqual([
      await serializeSigned(SESSION_COOKIE, token, SECRET, cookieOptions),
      await serializeSigned(AUTH_STATUS_COOKIE, statusKey as string, SECRET, cookieOptions),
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

  it("honours a quoted first pair", async () => {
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

  it("appends only the session cookie when the status lookup throws", async () => {
    const store: SessionStore = {
      ...createMemorySessionStore(),
      statusHash: async () => {
        throw new Error("status lookup failed");
      },
    };
    const cookies: string[] = [];
    await expect(
      issueLoginSession(
        { request: requestWith(), env, appendCookie: (line) => cookies.push(line) },
        store,
        rowFor("6101"),
      ),
    ).rejects.toThrow("status lookup failed");
    expect(cookies.map((line) => line.split("=")[0])).toEqual([SESSION_COOKIE]);
  });
});
