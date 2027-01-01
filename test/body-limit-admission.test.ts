import { requestContext } from "../src/http/context";
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it, vi } from "vitest";
import { fetchKitAffiliatePrograms } from "../src/admin/kit-affiliate-programs";
import app from "./app";
import { withThrottleTx } from "./helpers/throttle-tx-double";
import type { Env } from "../src/env";
import { BODY_LIMIT_BYTES, requestBodyLimit } from "../src/body-limit";
import { sharedWriteCaps } from "./helpers/write-caps";
import {
  AUTH_THROTTLE_PER_MINUTE,
  WRITE_THROTTLE_PER_MINUTE,
  type EnvWithThrottle,
} from "../src/throttle";
import { QA_HEADER, STAGING_APP_URL } from "../src/qa";
import { createMemorySessionStore, hashToken, newSessionToken, type Sql } from "../src/sessions";

const ERROR = {
  reason: "payload_too_large",
  message: "Reduce the size of your request and try again.",
};
const sharedRoutes = Object.keys(sharedWriteCaps);
function routeInfo(key: string) {
  const [method, pattern] = key.split(" ");
  const kind = sharedWriteCaps[key]!;
  const path = pattern!
    .replace(":identity", "qa-member")
    .replace(":key", "test-event")
    .replace(":id", "1")
    .replace(":store", "humble-bundle");
  const jsonBody = pattern === "/admin/affiliate-programs/:store" ? '{"enabled":true}' : undefined;
  const budget =
    path.startsWith("/auth/qa/") || path === "/__probe/alert" || path === "/__probe/voice-move"
      ? AUTH_THROTTLE_PER_MINUTE
      : WRITE_THROTTLE_PER_MINUTE;
  return { method: method!, path, max: BODY_LIMIT_BYTES[kind], budget, jsonBody };
}

function throttleFixture(initial: number) {
  let hits = initial;
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (query.includes("SELECT count(*)")) return [{ n: hits, wait: 30 }];
    if (query.includes("INSERT INTO web_throttle_hits")) hits++;
    return [];
  });
  return { sql, count: () => hits };
}

async function sessionEnv(sql: Sql) {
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
    APP_URL: STAGING_APP_URL,
    QA_AUTH_TOKEN: "test-only-qa-token-with-32-plus-chars",
    STAGING_VOICE_MOVE_ENABLED: "true",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    SESSION_STORE: store,
    THROTTLE_STORE: async () => withThrottleTx(sql),
    QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
    QUEUE_RECONCILE_OPERATOR_ID: "111111111111111111",
  } as unknown as EnvWithThrottle;
  const cookie = (
    await serializeSigned("__Host-two_session", token, env.SESSION_SECRET, {
      path: "/",
      secure: true,
    })
  ).split(";")[0]!;
  return { env, cookie };
}

function upload(
  path: string,
  method: string,
  cookie: string,
  max: number,
  advertised: boolean,
  appUrl: string = STAGING_APP_URL,
) {
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
    controller.enqueue(new Uint8Array(1024)),
  );
  const body = new ReadableStream({ pull }, { highWaterMark: 0 });
  const headers: Record<string, string> = { cookie, origin: appUrl, accept: "application/json" };
  if (path === "/__probe/alert") headers[QA_HEADER] = "test-only-qa-token-with-32-plus-chars";
  if (path.startsWith("/auth/qa/")) headers[QA_HEADER] = "test-only-qa-token-with-32-plus-chars";
  if (advertised) headers["content-length"] = String(max + 1);
  const request = new Request(new URL(path, appUrl), {
    method,
    body,
    headers,
    duplex: "half",
  } as RequestInit);
  return { request, pull };
}

describe("body limits run before shared throttles", () => {
  it("rejects oversized MCP requests before accessing the shared read budget", async () => {
    const { sql } = throttleFixture(999);
    const { env } = await sessionEnv(sql as unknown as Sql);
    const send = (size: number) =>
      app.request(
        "/mcp",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: " ".repeat(size),
        },
        env,
      );
    const overflow = await send(BODY_LIMIT_BYTES.mcp + 1);
    expect(overflow.status).toBe(413);
    expect(sql).not.toHaveBeenCalled();
    const admitted = await send(BODY_LIMIT_BYTES.mcp);
    expect(admitted.status).toBe(429);
    expect(admitted.headers.get("retry-after")).toBe("30");
    expect(sql).toHaveBeenCalled();
  });

  it("applies the same action cap before Kit affiliate PATCH throttling", async () => {
    const { sql } = throttleFixture(WRITE_THROTTLE_PER_MINUTE);
    const { env, cookie } = await sessionEnv(sql as unknown as Sql);
    const { request } = upload("/admin/affiliate-programs/2game", "PATCH", cookie, 4096, true);
    expect((await fetchKitAffiliatePrograms(request, env, "fixture")).status).toBe(413);
    expect(sql).not.toHaveBeenCalled();
    const headers = { cookie, "content-type": "application/json" };
    const valid = new Request(request.url, { method: "PATCH", headers, body: '{"enabled":true}' });
    expect((await fetchKitAffiliatePrograms(valid, env, "fixture")).status).toBe(429);
  });

  it.each(sharedRoutes)("%s checks the cap even with an exhausted bucket", async (key) => {
    const { method, path, max, budget, jsonBody } = routeInfo(key);
    const { sql, count } = throttleFixture(budget);
    const { env, cookie } = await sessionEnv(sql as unknown as Sql);
    const admitted = await app.request(
      path,
      {
        method,
        body: jsonBody,
        headers: {
          cookie,
          origin: env.APP_URL,
          accept: "application/json",
          ...(jsonBody ? { "content-type": "application/json" } : {}),
          ...(path === "/__probe/alert" ? { [QA_HEADER]: env.QA_AUTH_TOKEN! } : {}),
          ...(path.startsWith("/auth/qa/") ? { [QA_HEADER]: env.QA_AUTH_TOKEN! } : {}),
        },
      },
      env,
    );
    expect(admitted.status).toBe(429);
    for (const advertised of [false, true]) {
      const { request, pull } = upload(path, method, cookie, max, advertised);
      const response = await app.request(request, undefined, env);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject(ERROR);
      if (advertised) expect(pull).not.toHaveBeenCalled();
      else expect(pull.mock.calls.length).toBeLessThanOrEqual(max / 1024 + 2);
      await request.body?.cancel().catch(() => {});
    }
    expect(sql).toHaveBeenCalledTimes(2);
    expect(count()).toBe(budget);
  });

  it.each(sharedRoutes)(
    "%s refuses advertised and chunked overflow without spending a hit",
    async (key) => {
      const { method, path, max, budget } = routeInfo(key);
      for (const advertised of [false, true]) {
        const { sql, count } = throttleFixture(budget - 1);
        const { env, cookie } = await sessionEnv(sql as unknown as Sql);
        const first = upload(path, method, cookie, max, advertised);
        const response = await app.request(first.request, undefined, env);
        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject(ERROR);
        expect(count()).toBe(budget - 1);
        expect(sql).not.toHaveBeenCalled();
        if (advertised) expect(first.pull).not.toHaveBeenCalled();
        else expect(first.pull.mock.calls.length).toBeLessThanOrEqual(max / 1024 + 2);
        const second = upload(path, method, cookie, max, false);
        const retry = await app.request(second.request, undefined, env);
        expect(retry.status).toBe(413);
        expect(await retry.json()).toMatchObject(ERROR);
        expect(second.pull.mock.calls.length).toBeLessThanOrEqual(max / 1024 + 2);
        expect(count()).toBe(budget - 1);
        expect(sql).not.toHaveBeenCalled();
        await first.request.body?.cancel().catch(() => {});
        await second.request.body?.cancel().catch(() => {});
      }
    },
  );
});

describe("global gates reject before admission or buffering", () => {
  it.each(sharedRoutes)("%s never pulls an upload rejected by host or origin", async (key) => {
    const { method, path, max } = routeInfo(key);
    const { sql } = throttleFixture(0);
    const { env, cookie } = await sessionEnv(sql as unknown as Sql);
    for (const gate of ["host", "origin", "missing-origin"] as const) {
      for (const advertised of [false, true]) {
        const { request, pull } = upload(
          path,
          method,
          cookie,
          max,
          advertised,
          gate === "host" ? "https://untrusted.example.test" : env.APP_URL,
        );
        if (gate === "origin") request.headers.set("origin", "https://untrusted.example.test");
        if (gate === "missing-origin") request.headers.delete("origin");
        const response = await app.request(request, undefined, env);
        expect(response.status).toBe(gate === "host" ? 404 : 403);
        if (gate !== "host")
          expect(await response.json()).toEqual({
            error: "cross_origin",
            request_id: expect.any(String),
          });
        expect(pull).not.toHaveBeenCalled();
        expect(sql).not.toHaveBeenCalled();
        await request.body?.cancel().catch(() => {});
      }
    }
  });
});

describe.each(["/auth/qa/qa-member", "/__probe/alert"])(
  "%s disabled QA seam rejects before admission or buffering",
  (path) => {
    it.each([
      {
        APP_URL: "https://next.example.test",
        QA_AUTH_TOKEN: "test-only-qa-token-with-32-plus-chars",
      },
      { APP_URL: STAGING_APP_URL, QA_AUTH_TOKEN: undefined },
    ])("returns 404 for advertised and chunked overflow with %j", async (config) => {
      const store = vi.fn(async () => null);
      const env = { ...config, THROTTLE_STORE: store } as unknown as EnvWithThrottle;
      for (const advertised of [false, true]) {
        const { request, pull } = upload(
          path,
          "POST",
          "",
          BODY_LIMIT_BYTES.action,
          advertised,
          config.APP_URL,
        );
        const response = await app.request(request, undefined, env);
        expect(response.status).toBe(404);
        expect(pull).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
        await request.body?.cancel().catch(() => {});
      }
    });
  },
);

describe("alert probe authentication rejects before admission or buffering", () => {
  it.each(["", "wrong"])(
    "returns 404 for token %j without upload pulls or side effects",
    async (token) => {
      const { sql } = throttleFixture(0);
      const { env } = await sessionEnv(sql as unknown as Sql);
      const send = vi.fn();
      for (const advertised of [false, true]) {
        const { request, pull } = upload(
          "/__probe/alert",
          "POST",
          "",
          BODY_LIMIT_BYTES.action,
          advertised,
        );
        if (token) request.headers.set(QA_HEADER, token);
        else request.headers.delete(QA_HEADER);
        const response = await app.request(request, undefined, {
          ...env,
          INTERNAL_ACTION_QUEUE: { send } as unknown as Queue,
        });
        expect(response.status).toBe(404);
        expect(pull).not.toHaveBeenCalled();
        expect(sql).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        await request.body?.cancel().catch(() => {});
      }
    },
  );
});

describe("qa seam authentication rejects before admission or buffering", () => {
  it.each(["", "wrong"])(
    "returns 404 for token %j without upload pulls or throttle writes",
    async (token) => {
      const { sql } = throttleFixture(0);
      const { env } = await sessionEnv(sql as unknown as Sql);
      for (const advertised of [false, true]) {
        const { request, pull } = upload(
          "/auth/qa/qa-member",
          "POST",
          "",
          BODY_LIMIT_BYTES.action,
          advertised,
        );
        if (token) request.headers.set(QA_HEADER, token);
        else request.headers.delete(QA_HEADER);
        const response = await app.request(request, undefined, env);
        expect(response.status).toBe(404);
        expect(pull).not.toHaveBeenCalled();
        expect(sql).not.toHaveBeenCalled();
        await request.body?.cancel().catch(() => {});
      }
    },
  );
});

describe("bounded-reader error scope", () => {
  it("does not translate downstream exceptions into upload errors", async () => {
    const c = requestContext(new Request("https://two.test/x", { method: "POST", body: "{}" }), {
      env: {} as Env,
    });
    const error = new Error("fixture downstream failure");
    await expect(
      requestBodyLimit("json")(c, async () => {
        expect(await c.req.raw.text()).toBe("{}");
        throw error;
      }),
    ).rejects.toBe(error);
  });
});
