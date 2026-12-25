import { formFields, requestContext, type Context } from "../src/http/context";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { BODY_LIMIT_BYTES, requestBodyLimit, type BodyClass } from "../src/body-limit";
import { siteRouteInventory } from "./helpers/route-inventory";
import { sharedWriteCaps } from "./helpers/write-caps";
import app from "./app";
import { MAX_CSP_REPORT_BYTES } from "../src/csp-reports";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { QA_HEADER } from "../src/qa";

const ERROR = {
  reason: "payload_too_large",
  message: "Reduce the size of your request and try again.",
};
const encoder = new TextEncoder();

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const writeRoutes = new Map<string, BodyClass>([
  ...Object.entries(sharedWriteCaps),
  ["POST /__probe/voice-move/session", "action"],
  ["POST /api/agent-events", "agent"],
  ["POST /mcp", "mcp"],
  ["PATCH /members/:user", "form"],
  ["POST /members/:user", "form"],
  ["POST /e/:key/rsvp", "action"],
  ["PUT /events/:key/rsvp", "action"],
  ["DELETE /events/:key/rsvp", "action"],
]);
for (const method of MUTATING) {
  writeRoutes.set(`${method} /admin/ops-overrides`, "action");
  writeRoutes.set(`${method} /admin/queue/source-evidence/:id`, "action");
}

describe("every registered write route is body-limited", () => {
  it("exercises every write cap including the separate CSP sink", () => {
    const writes = siteRouteInventory()
      .filter((r) => MUTATING.has(r.method))
      .map((r) => `${r.method} ${r.path}`);
    expect(writes.sort()).toEqual([...writeRoutes.keys(), "POST /csp-reports"].sort());
    expect(MAX_CSP_REPORT_BYTES).toBe(8192);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "%s operator override refusal uses the action cap before its 405",
    async (method) => {
      const remote = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      try {
        for (const bytes of [BODY_LIMIT_BYTES.action, BODY_LIMIT_BYTES.action + 1]) {
          const response = await app.request(
            "/admin/ops-overrides",
            {
              method,
              body: "x".repeat(bytes),
              headers: { origin: "https://next.example.test", accept: "application/json" },
            },
            { APP_URL: "https://next.example.test" } as Env,
          );
          expect(response.status).toBe(bytes === BODY_LIMIT_BYTES.action ? 405 : 413);
          if (bytes === BODY_LIMIT_BYTES.action) {
            expect(response.headers.get("allow")).toBe("GET, HEAD");
          } else expect(await response.json()).toMatchObject(ERROR);
        }
        expect(remote).not.toHaveBeenCalled();
      } finally {
        remote.mockRestore();
      }
    },
  );

  it.each([...writeRoutes].filter(([key]) => key !== "POST /api/agent-events"))(
    "%s accepts its cap and refuses cap+1 before parsing or writing",
    async (key, kind) => {
      const [method, pattern] = key.split(" ");
      const path = pattern!
        .replace(":identity", "qa-member")
        .replace(":key", "test-event")
        .replace(":user", "111111111111111111")
        .replace(":store", "humble-bundle")
        .replace(":id", "1");
      const max = BODY_LIMIT_BYTES[kind];
      for (const bytes of [max, max + 1]) {
        const store = createMemorySessionStore();
        const token = newSessionToken();
        await store.create({
          tokenHash: await hashToken(token),
          userId: "111111111111111111",
          username: "mod",
          avatar: null,
          member: true,
          moderator: true,
          expiresAt: new Date(Date.now() + 3600_000),
        });
        const env = {
          APP_URL: "https://next.togetherweown.com",
          QA_AUTH_TOKEN: "test-only-qa-token-with-32-plus-chars",
          STAGING_VOICE_MOVE_ENABLED: "true",
          SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
          SESSION_STORE: store,
          ...(key === "POST /admin/queue/failed/:id/redispatch"
            ? {
                QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
                QUEUE_RECONCILE_OPERATOR_ID: "111111111111111111",
              }
            : {}),
        } as unknown as Env;
        const cookie = (
          await serializeSigned("__Host-two_session", token, env.SESSION_SECRET, {
            path: "/",
            secure: true,
          })
        ).split(";")[0]!;
        const response = await app.request(
          path,
          {
            method,
            body: "x".repeat(bytes),
            headers: {
              cookie,
              origin: env.APP_URL,
              accept: "application/json",
              "content-type": "application/json",
              ...(path === "/__probe/alert" ? { [QA_HEADER]: env.QA_AUTH_TOKEN! } : {}),
              ...(path.startsWith("/auth/qa/") ? { [QA_HEADER]: env.QA_AUTH_TOKEN! } : {}),
            },
          },
          env,
        );
        if (bytes === max) expect(response.status).not.toBe(413);
        else if (key === "POST /mcp") {
          expect(response.status).toBe(413);
          expect(await response.json()).toEqual({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: ERROR.message,
              data: { next: expect.any(String), request_id: expect.any(String) },
            },
          });
        } else {
          expect(response.status).toBe(413);
          expect(await response.json()).toMatchObject(ERROR);
        }
      }
    },
  );
});

describe("parser and error compatibility", () => {
  it("preserves raw JSON bytes and advertised length after counting", async () => {
    const api = fixture("agent", async (c) =>
      c.json({ text: await c.req.raw.text(), length: c.req.header("content-length") }),
    );
    const body = '{ "description": "Unicode 😀", "op": "create" }';
    const length = String(encoder.encode(body).byteLength);
    const response = await api.request("/x", {
      method: "POST",
      body,
      headers: { "content-length": length },
    });
    expect(await response.json()).toEqual({ text: body, length });
  });

  it.each([false, true])(
    "keeps form parsing and duplicate trap values intact (multipart: %s)",
    async (multipart) => {
      const form = fixture("form", async (c) => c.json(await formFields(c.req.raw, true)));
      const body = multipart ? new FormData() : new URLSearchParams();
      body.append("bio", "😀 bio");
      body.append("website", "");
      body.append("website", "filled");
      const response = await form.request("/x", { method: "POST", body });
      expect(await response.json()).toEqual({ bio: "😀 bio", website: ["", "filled"] });
    },
  );

  it("uses the static branded error for browsers and JSON for API paths", async () => {
    const api = fixture("action");
    const body = "private-request-marker".repeat(300);
    const json = await api.request("/api/x", { method: "POST", body });
    expect(json.status).toBe(413);
    expect(await json.json()).toMatchObject(ERROR);
    const html = await fixture("action").request("/x", {
      method: "POST",
      body,
      headers: { accept: "text/html" },
    });
    expect(html.status).toBe(413);
    const page = await html.text();
    expect(page).toContain("That request is too large");
    expect(page).not.toMatch(/private-request-marker|stack|PayloadTooLargeError|4096/);
  });

  it("refuses an advertised overflow without reading the upload", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const response = await fixture("action").request(
      new Request("http://localhost/x", {
        method: "POST",
        body,
        duplex: "half",
        headers: { "content-length": String(BODY_LIMIT_BYTES.action + 1) },
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

function fixture(
  kind: BodyClass,
  handle = async (c: Context) => c.json({ bytes: (await c.req.raw.arrayBuffer()).byteLength }),
) {
  return {
    async request(input: string | Request, init?: RequestInit) {
      const req =
        typeof input === "string" ? new Request(new URL(input, "https://two.test"), init) : input;
      const c = requestContext(req, { env: {} as Env });
      return (await requestBodyLimit(kind)(c, async () => {})) ?? handle(c);
    },
  };
}

for (const kind of Object.keys(BODY_LIMIT_BYTES) as (keyof typeof BODY_LIMIT_BYTES)[]) {
  describe(`${kind} body boundary`, () => {
    const max = BODY_LIMIT_BYTES[kind];
    const app = fixture(kind);

    it.each([false, true])("accepts exactly the cap (content-length: %s)", async (advertise) => {
      const headers: Record<string, string> = { accept: "application/json" };
      if (advertise) headers["content-length"] = String(max);
      const response = await app.request("/x", { method: "POST", headers, body: "x".repeat(max) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ bytes: max });
    });

    it.each([undefined, "1", String(max + 1), "not-a-number"])(
      "rejects cap+1 with content-length %s",
      async (length) => {
        const headers: Record<string, string> = { accept: "application/json" };
        if (length !== undefined) headers["content-length"] = length;
        const response = await app.request("/x", {
          method: "POST",
          headers,
          body: "x".repeat(max + 1),
        });
        expect(response.status).toBe(413);
        expect(response.headers.get("cache-control")).toBe("no-store, private");
        expect(await response.json()).toMatchObject(ERROR);
      },
    );

    it("counts UTF-8 bytes, not characters", async () => {
      const body = "é".repeat(max / 2) + "x";
      expect(encoder.encode(body).byteLength).toBe(max + 1);
      expect((await app.request("/x", { method: "POST", body })).status).toBe(413);
    });

    it("stops an unbounded chunked body at the first overflow chunk", async () => {
      let pulls = 0;
      const cancel = vi.fn();
      const body = new ReadableStream(
        {
          cancel,
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      );
      const response = await app.request(
        new Request("http://localhost/x", {
          method: "POST",
          body,
          duplex: "half",
          headers: { "content-length": "1", accept: "application/json" },
        } as RequestInit),
      );
      expect(response.status).toBe(413);
      expect(pulls).toBeLessThanOrEqual(max / 1024 + 2);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await response.json()).toMatchObject(ERROR);
    });
  });
}
