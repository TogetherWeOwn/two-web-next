// route-inventory: GET /admin
// route-inventory: POST /logout
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serializeSigned } from "hono/utils/cookie";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import { forbidden, gone, payloadTooLarge, rateLimitExceeded } from "../src/error-responses";
import type { Env } from "../src/env";
import { env as baseEnv } from "./helpers/member-data";
import { requestLog } from "../src/request-log";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string): string => readFileSync(join(root, p), "utf8");

const RAY = "0123456789abcdef-LHR";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const APP_URL = "https://next.example.test";
const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";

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

function harness(logged: boolean) {
  const inner = new Hono<{ Bindings: Env }>();
  inner.get("/deny", (c) => forbidden(c));
  inner.get("/deny.rss", (c) => forbidden(c));
  inner.get("/retired", (c) => gone(c));
  inner.get("/retired.rss", (c) => gone(c));
  inner.post("/upload", (c) => payloadTooLarge(c));
  inner.get("/throttled", (c) => rateLimitExceeded(c));
  if (!logged) return inner;
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  router.route("/", inner);
  return router;
}

const harnessEnv = { APP_URL } as Env;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("refusal envelopes carry request_id", () => {
  it("403 JSON envelope adds request_id, additively", async () => {
    const res = await harness(true).request(
      "/deny",
      { headers: { accept: "application/json", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: "forbidden" });
    expect(Object.keys(body).sort()).toEqual(["error", "message", "request_id"]);
    expect(body.request_id).toBe(RAY);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("410 JSON envelope adds request_id, additively", async () => {
    const res = await harness(true).request(
      "/retired",
      { headers: { accept: "application/json", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(410);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ reason: "gone" });
    expect(Object.keys(body).sort()).toEqual(["message", "reason", "request_id"]);
    expect(body.request_id).toBe(RAY);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("413 JSON envelope adds request_id, additively", async () => {
    const res = await harness(true).request(
      "/upload",
      { method: "POST", headers: { accept: "application/json", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ reason: "payload_too_large" });
    expect(Object.keys(body).sort()).toEqual(["message", "reason", "request_id"]);
    expect(body.request_id).toBe(RAY);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("403 envelope uses the generated id when no Ray id is sent", async () => {
    const res = await harness(true).request(
      "/deny",
      { headers: { accept: "application/json" } },
      harnessEnv,
    );
    expect(res.status).toBe(403);
    const generated = res.headers.get("x-request-id");
    expect(generated).toMatch(ULID);
    expect(((await res.json()) as { request_id?: string }).request_id).toBe(generated);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(generated);
  });

  it("403 envelope omits request_id without requestLog context (control)", async () => {
    const res = await harness(false).request(
      "/deny",
      { headers: { accept: "application/json", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("x-request-id")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: "forbidden",
      message: "You do not have access to this.",
    });
    expect("request_id" in body).toBe(false);
  });

  it("429 envelope keeps its correlated shape (control)", async () => {
    const res = await harness(true).request(
      "/throttled",
      { headers: { accept: "application/json", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      code: "rate_limited",
      reason: "rate_limited",
      message: "Too many requests. Try again in 60 seconds.",
      retry_after: 60,
      next: "Wait for Retry-After, then retry.",
      request_id: RAY,
    });
  });

  it("feed 403 stays bare text with no correlation field (control)", async () => {
    const res = await harness(true).request(
      "/deny.rss",
      { headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Forbidden");
  });

  it("feed 410 stays bare text with no correlation field (control)", async () => {
    const res = await harness(true).request(
      "/retired.rss",
      { headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(410);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Gone");
  });
});

describe("refusal pages render the Support reference", () => {
  it("403 page renders the Support reference", async () => {
    const res = await harness(true).request(
      "/deny",
      { headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("You do not have access to this");
    expect(html).toContain('data-testid="error-support-reference"');
    expect(html).toContain(RAY);
  });

  it("410 page renders the Support reference", async () => {
    const res = await harness(true).request(
      "/retired",
      { headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(410);
    const html = await res.text();
    expect(html).toContain('data-testid="error-support-reference"');
    expect(html).toContain(RAY);
  });

  it("413 page renders the Support reference", async () => {
    const res = await harness(true).request(
      "/upload",
      { method: "POST", headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(413);
    const html = await res.text();
    expect(html).toContain("That request is too large");
    expect(html).toContain('data-testid="error-support-reference"');
    expect(html).toContain(RAY);
  });

  it("429 page keeps its Support reference (control)", async () => {
    const res = await harness(true).request(
      "/throttled",
      { headers: { accept: "text/html", "cf-ray": RAY } },
      harnessEnv,
    );
    expect(res.status).toBe(429);
    const html = await res.text();
    expect(html).toContain('data-testid="error-support-reference"');
    expect(html).toContain(RAY);
  });
});

describe("refusals on product routes", () => {
  async function nonModeratorCookie(
    store: ReturnType<typeof createMemorySessionStore>,
  ): Promise<string> {
    const token = newSessionToken();
    await store.create({
      tokenHash: await hashToken(token),
      userId: "100000000000000333",
      username: "pleb",
      avatar: null,
      member: true,
      moderator: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return (
      await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
  }

  it("non-moderator admin JSON refusal correlates end to end: header, envelope and log share one id", async () => {
    const store = createMemorySessionStore();
    const res = await app.request(
      "/admin",
      {
        headers: {
          cookie: await nonModeratorCookie(store),
          accept: "application/json",
          "cf-ray": RAY,
        },
      },
      { ...baseEnv, SESSION_STORE: store },
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body).toMatchObject({ error: "forbidden" });
    expect(body.request_id).toBe(RAY);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });

  it("oversized logout body answers 413 JSON with request_id", async () => {
    const res = await app.request(
      "/logout",
      {
        method: "POST",
        headers: {
          origin: APP_URL,
          accept: "application/json",
          "cf-ray": RAY,
        },
        body: "x".repeat(4096 + 1),
      },
      { ...baseEnv, SESSION_STORE: createMemorySessionStore() },
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-request-id")).toBe(RAY);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ reason: "payload_too_large" });
    expect(body.request_id).toBe(RAY);
    expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
  });
});

describe("negotiated logout 503", () => {
  const refused = () =>
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });

  async function logoutFixture() {
    const store = createMemorySessionStore();
    const token = newSessionToken();
    await store.create({
      tokenHash: await hashToken(token),
      userId: "100000000000000444",
      username: "signer",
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
    return { store, cookie, token, bindings: { ...baseEnv, SESSION_STORE: store } };
  }

  const post = (cookie: string, accept: string, bindings: Env) =>
    app.request(
      "/logout",
      { method: "POST", headers: { cookie, origin: APP_URL, accept, "cf-ray": RAY } },
      bindings,
    );

  it.each([
    refused(),
    Object.assign(new Error("permission denied"), { code: "42501" }),
    new TypeError("private revocation bug"),
  ])(
    "fetch caller gets a correlated JSON 503 with no cookie clear and no driver detail: %s",
    async (error) => {
      const { store, cookie, token, bindings } = await logoutFixture();
      vi.spyOn(store, "revoke").mockRejectedValue(error);
      const res = await post(cookie, "application/json", bindings);
      expect(store.revoke).toHaveBeenCalledOnce();
      expect(res.status).toBe(503);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("x-request-id")).toBe(RAY);
      const text = await res.text();
      const body = JSON.parse(text) as Record<string, unknown>;
      expect(body.request_id).toBe(RAY);
      expect(text).not.toMatch(/ECONNREFUSED|private revocation bug/i);
      expect(text).not.toContain(token);
      expect(text).not.toContain(SESSION_SECRET);
      expect(loggedRequestIds(vi.mocked(console.log))).toContain(RAY);
    },
  );

  it("navigation gets the branded 503 page with the Support reference", async () => {
    const { store, cookie, token, bindings } = await logoutFixture();
    vi.spyOn(store, "revoke").mockRejectedValue(refused());
    const res = await post(cookie, "text/html", bindings);
    expect(res.status).toBe(503);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('data-testid="error-support-reference"');
    expect(html).toContain(RAY);
    expect(html).not.toMatch(/ECONNREFUSED/);
    expect(html).not.toContain(token);
  });

  it("the sign-out island keeps its generic failure copy for a refused logout (control)", async () => {
    const island = read("public/islands/auth-status.js");
    expect(island).toContain("logout-error");
    expect(island).toContain("Could not sign out. Please try again.");
  });
});

describe("moderator guide: copy the reference", () => {
  const incidents = (() => {
    const guide = read("docs/moderator-admin-guide.md");
    const start = guide.indexOf("## Moderator boundaries and incidents");
    const end = guide.indexOf("\n## ", start + 1);
    return guide.slice(start, end === -1 ? undefined : end);
  })();

  const row = (marker: string): string =>
    incidents.split("\n").find((line) => line.includes(marker)) ?? "";

  it("500 row tells moderators to copy the Support reference", () => {
    expect(row("(500)")).toMatch(/Support reference|request_id/);
  });

  it("503 row tells moderators to copy the Support reference", () => {
    expect(row("(503)")).toMatch(/Support reference|request_id/);
  });

  it("429 row tells moderators to copy the Support reference", () => {
    expect(row("(429)")).toMatch(/Support reference|request_id/);
  });

  it("member-incident checklist tells moderators to copy the reference", () => {
    const checklist = incidents.slice(incidents.indexOf("For a member incident"));
    expect(checklist.slice(0, 600)).toMatch(/Support reference|request_id/);
  });
});
