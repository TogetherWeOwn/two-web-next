import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSigned, serializeSigned } from "./helpers/signed-cookie.mjs";
import type { Env } from "../src/env";
import { AUTH_STATUS_COOKIE } from "../src/http/auth-status";
import { fetchKitSignOut } from "../src/kit-sign-out";
import { dispatchEventsRequest } from "../src/kit-events";
import { kitEventsRenewalFor, kitEventsSessionFor } from "../src/kit-session";
import { dispatchHookRequest, type HookEventLike } from "../src/route-ownership";
import { SESSION_COOKIE } from "../src/session-cookie";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
  SESSION_PREDECESSOR_GRACE_SECONDS,
} from "../src/sessions";
import { env as baseEnv } from "./helpers/member-data";

const APP_URL = "https://next.example.test";
const SECRET = "events-renewal-test-secret-32-bytes";
const MEMBER = { userId: "100000000000000001", username: "Sample member", avatar: null };

function responseCookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function site({ moderator = false, status = 200 } = {}) {
  const store = createMemorySessionStore();
  const reads = vi.spyOn(store, "get");
  const rotate = vi.spyOn(store, "rotate");
  const env = { ...baseEnv, SESSION_SECRET: SECRET, SESSION_STORE: store } as Env;
  const token = newSessionToken();
  await store.create({
    ...MEMBER,
    tokenHash: await hashToken(token),
    member: true,
    moderator,
    expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  const signed = await serializeSigned(SESSION_COOKIE, token, SECRET, { path: "/", secure: true });
  const bearer = signed.split(";")[0]!;
  const probe = await serializeSigned(AUTH_STATUS_COOKIE, await hashToken(token), SECRET, {
    path: "/",
    secure: true,
  });
  const cookie = [bearer, probe.split(";")[0]].join("; ");
  const get = (path: string, init: RequestInit = {}) => {
    const request = new Request(`${APP_URL}${path}`, init);
    const event = {
      request,
      url: new URL(request.url),
      route: { id: "/events" },
      locals: {},
    } as HookEventLike;
    const page = async () => {
      const session = await kitEventsSessionFor(env)(request);
      return new Response(`<!doctype html><html><body>${session?.username ?? "guest"}</body>`, {
        status,
        headers: { "content-type": "text/html", "cache-control": "private, no-store" },
      });
    };
    return dispatchHookRequest(event, {
      appUrl: APP_URL,
      resolveUnmatched: async () => new Response("unmatched"),
      resolve: page,
      eventsPage: (incoming, render) => dispatchEventsRequest(incoming, env, render),
      eventsRenewalFor: kitEventsRenewalFor(env),
    });
  };
  const renewed = async (response: Response) => {
    const line = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (!line) return null;
    expect(line).toContain(`Max-Age=${SESSION_TTL_SECONDS}`);
    expect(line).toMatch(/; HttpOnly/);
    const value = (await parseSigned(line.split(";")[0]!, SECRET, SESSION_COOKIE))[SESSION_COOKIE];
    return store.get(await hashToken(String(value)));
  };
  return { env, get, bearer, cookie, token, store, reads, rotate, renewed };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the events page keeps a member signed in", () => {
  it.each([false, true])("renews the session (moderator=%s)", async (moderator) => {
    const { get, cookie, token, store, reads, rotate, renewed } = await site({ moderator });
    const response = await get("/events?view=calendar", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(MEMBER.username);
    expect(reads, "one session read serves the page and the renewal").toHaveBeenCalledTimes(1);
    const status = response.headers
      .getSetCookie()
      .find((line) => line.startsWith(`${AUTH_STATUS_COOKIE}=`));
    expect(status).toContain(
      `Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    const cookies = await parseSigned(responseCookies(response), SECRET);
    expect(cookies[AUTH_STATUS_COOKIE]).toBe(await hashToken(token));
    expect(await renewed(response)).toMatchObject({
      userId: MEMBER.userId,
      member: true,
      moderator,
    });
    const minutesLeft = (rotate.mock.calls[0]![1].expiresAt.getTime() - Date.now()) / 60_000;
    expect(Math.round(minutesLeft)).toBe(120);
    expect(await store.statusHash(await hashToken(token))).toBeNull();
  });

  it("signing out revokes a calendar renewal whose response has not yet arrived", async () => {
    const { env, get, cookie, renewed } = await site();
    const previous = await get("/events", { headers: { cookie } });
    const current = responseCookies(previous);
    const late = await get("/events", { headers: { cookie: current } });
    expect(await renewed(late)).toMatchObject({ userId: MEMBER.userId });
    const logout = await fetchKitSignOut(
      new Request(`${APP_URL}/logout`, {
        method: "POST",
        headers: { cookie: current, origin: APP_URL },
      }),
      env,
    );
    expect(logout?.status).toBe(303);
    expect(await renewed(late)).toBeNull();
  });

  it.each(["missing", "mismatched"])("repairs a %s status cookie before rotating", async (kind) => {
    const { get, bearer, rotate, renewed } = await site();
    const other = await serializeSigned(
      AUTH_STATUS_COOKIE,
      await hashToken(newSessionToken()),
      SECRET,
      {
        path: "/",
        secure: true,
      },
    );
    const cookie = kind === "missing" ? bearer : `${bearer}; ${other.split(";")[0]}`;
    const repair = await get("/events", { headers: { cookie } });
    expect(rotate).not.toHaveBeenCalled();
    expect(repair.headers.getSetCookie()).toHaveLength(1);
    expect(responseCookies(repair)).toContain(`${AUTH_STATUS_COOKIE}=`);
    const response = await get("/events", {
      headers: { cookie: `${bearer}; ${responseCookies(repair)}` },
    });
    expect(await renewed(response)).toMatchObject({ userId: MEMBER.userId });
  });

  it("does not retire the current session when navigation is already cancelled", async () => {
    const { get, cookie, rotate } = await site();
    const response = await get("/events", { headers: { cookie }, signal: AbortSignal.abort() });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(rotate).not.toHaveBeenCalled();
  });

  it("a lost response never lets a repeated read extend the predecessor grace period", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { get, cookie, rotate } = await site();
    const start = Date.now();
    const lost = await get("/events", { headers: { cookie } });
    expect(lost.headers.getSetCookie()).toHaveLength(2);
    vi.setSystemTime(start + SESSION_PREDECESSOR_GRACE_SECONDS * 1000 - 1);
    const retry = await get("/events", { headers: { cookie } });
    expect(await retry.text()).toContain(MEMBER.username);
    expect(retry.headers.getSetCookie()).toEqual([]);
    vi.setSystemTime(start + SESSION_PREDECESSOR_GRACE_SECONDS * 1000);
    const expired = await get("/events", { headers: { cookie } });
    expect(await expired.text()).toContain("guest");
    expect(expired.headers.getSetCookie()).toEqual([]);
    expect(rotate).toHaveBeenCalledOnce();
  });

  it("does not renew for a calendar fragment, which the browser can abort", async () => {
    const { get, cookie, rotate } = await site();
    const response = await get("/events", {
      headers: { cookie, "x-two-island": "events-calendar" },
    });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(rotate).not.toHaveBeenCalled();
  });

  it("does not renew for HEAD", async () => {
    const { get, cookie, rotate } = await site();
    expect((await get("/events", { method: "HEAD", headers: { cookie } })).status).toBe(200);
    expect(rotate).not.toHaveBeenCalled();
  });

  it("does not renew when the page is unavailable", async () => {
    const { get, cookie, rotate } = await site({ status: 503 });
    expect((await get("/events", { headers: { cookie } })).status).toBe(503);
    expect(rotate).not.toHaveBeenCalled();
  });

  it.each([
    ["no cookie", {}],
    ["an unsigned cookie", { cookie: `${SESSION_COOKIE}=forged` }],
  ])("gives a guest with %s no session", async (_, headers) => {
    const { get, rotate } = await site();
    const response = await get("/events", { headers });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(rotate).not.toHaveBeenCalled();
  });

  it("still serves the page when the renewal fails", async () => {
    const { get, cookie, token, store, rotate } = await site();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    rotate.mockRejectedValue(new TypeError("synthetic outage"));
    const response = await get("/events", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "kit document rotation unavailable; rendering without renewal.",
      { exception: "TypeError" },
    );
    expect(await store.get(await hashToken(token))).not.toBeNull();
  });
});
