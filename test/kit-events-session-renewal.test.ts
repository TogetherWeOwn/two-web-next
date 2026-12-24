import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSigned, serializeSigned } from "hono/utils/cookie";
import type { Env } from "../src/env";
import { dispatchEventsRequest } from "../src/kit-events";
import { kitEventsRenewalFor, kitEventsSessionFor } from "../src/kit-session";
import { dispatchHookRequest, type HookEventLike } from "../src/route-ownership";
import { SESSION_COOKIE } from "../src/session-cookie";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
} from "../src/sessions";
import { env as baseEnv } from "./helpers/member-data";

const APP_URL = "https://next.example.test";
const SECRET = "events-renewal-test-secret-32-bytes";
const MEMBER = { userId: "100000000000000001", username: "Sample member", avatar: null };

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
  const cookie = signed.split(";")[0]!;
  const get = (path: string, init: { headers?: Record<string, string>; method?: string } = {}) => {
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
      honoFetch: async () => new Response("hono"),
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
  return { get, cookie, token, store, reads, rotate, renewed };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the events page keeps a member signed in", () => {
  it.each([false, true])("renews the session (moderator=%s)", async (moderator) => {
    const { get, cookie, token, store, reads, rotate, renewed } = await site({ moderator });
    const response = await get("/events?view=calendar", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(MEMBER.username);
    expect(reads, "one session read serves the page and the renewal").toHaveBeenCalledTimes(1);
    expect(await renewed(response)).toMatchObject({
      userId: MEMBER.userId,
      member: true,
      moderator,
    });
    const minutesLeft = (rotate.mock.calls[0]![1].expiresAt.getTime() - Date.now()) / 60_000;
    expect(Math.round(minutesLeft)).toBe(120);
    expect(await store.statusHash(await hashToken(token))).toBeNull();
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
