// route-inventory: GET /events.json
// route-inventory: GET /events/:key
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createMemorySessionStore } from "../src/sessions";
import { fetchApp } from "./helpers/fetch-app";

const KEY = "01J00000000000000000000002";
const COLLECTION = "/events.json";
const DETAIL = `/events/${KEY}`;

const loginFor = (path: string) => `/auth/discord?next=${encodeURIComponent(path)}`;

function env(): Env {
  return {
    APP_URL: "https://next.example.test",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    SESSION_STORE: createMemorySessionStore(),
  } as unknown as Env;
}

afterEach(() => vi.unstubAllGlobals());

async function get(path: string, accept: string): Promise<Response> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("fetch must not be called on the negotiation paths");
    }),
  );
  const bindings = env();
  return fetchApp(new Request(new URL(path, bindings.APP_URL), { headers: { accept } }), bindings, {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext);
}

function expectNegotiationHeaders(res: Response) {
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("vary")).toBe("Cookie, Accept");
}

describe("event JSON negotiation (DB-free)", () => {
  it("302s a cookieless text/html visitor on the collection route to login", async () => {
    const res = await get(COLLECTION, "text/html");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(loginFor(COLLECTION));
    expectNegotiationHeaders(res);
  });

  it("302s a cookieless text/html visitor on the detail route to login", async () => {
    const res = await get(DETAIL, "text/html");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(loginFor(DETAIL));
    expectNegotiationHeaders(res);
  });

  it("keeps the collection query string in the login return target", async () => {
    const path = `${COLLECTION}?page=2`;
    const res = await get(path, "text/html");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(loginFor(path));
    expectNegotiationHeaders(res);
  });

  it("stays 401 JSON on the collection route for a mixed html+json Accept", async () => {
    const res = await get(COLLECTION, "text/html, application/json");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      request_id: res.headers.get("x-request-id"),
    });
    expectNegotiationHeaders(res);
  });

  it("stays 401 JSON on the detail route for a mixed html+json Accept", async () => {
    const res = await get(DETAIL, "text/html, application/json");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      request_id: res.headers.get("x-request-id"),
    });
    expectNegotiationHeaders(res);
  });

  it("stays 401 JSON on the collection route when text/html is q=0-excluded", async () => {
    const res = await get(COLLECTION, "text/html; q=0");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      request_id: res.headers.get("x-request-id"),
    });
    expectNegotiationHeaders(res);
  });

  it("stays 401 JSON on the detail route when text/html is q=0-excluded", async () => {
    const res = await get(DETAIL, "text/html; q=0");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      request_id: res.headers.get("x-request-id"),
    });
    expectNegotiationHeaders(res);
  });
});
