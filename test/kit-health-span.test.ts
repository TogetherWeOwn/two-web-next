import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { observeHttpRequest } from "../src/http/request-observation";
import { kitReadinessResponse, readinessResponse } from "../src/up-response";
import { healthSql } from "./helpers/up";

const env: Env = {
  APP_URL: "https://example.test",
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_GUILD_ID: "fixture",
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_BOT_TOKEN: "fixture",
  SESSION_SECRET: "fixture".repeat(5),
};
const waitUntil = () => undefined;
const requestId = "0123456789abcdef-IAD";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["GET", 200, "ok"],
  ["HEAD", 200, "ok"],
  ["GET", 503, "unavailable"],
])("correlates a Kit %s readiness response (%i)", async (method, status, outcome) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const request = new Request(`${env.APP_URL}/up?token=fixture-query`, {
    method,
    headers: { "cf-ray": requestId, "x-request-id": "fixture-header" },
  });
  const fixture = {
    ...env,
    QUEUE_DEPTH_STORE: healthSql({
      ping: status === 503 ? new Error("fixture database credential") : undefined,
    }),
  };

  const response = await observeHttpRequest(
    request,
    undefined,
    () => kitReadinessResponse(request, fixture, waitUntil),
    "/up",
  );

  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(log.mock.calls).toHaveLength(2);
  const [span, http] = log.mock.calls.map(([message]) => JSON.parse(message));
  expect(span).toEqual({
    event: "health.span",
    route: "/up",
    request_id: requestId,
    duration_ms: expect.any(Number),
    outcome,
  });
  expect(span.duration_ms).toBeGreaterThanOrEqual(0);
  expect(http).toMatchObject({
    event: "http.request",
    route: "/up",
    method,
    status,
    request_id: requestId,
  });
});

it("records a thrown readiness failure and preserves the rejection", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const request = new Request(`${env.APP_URL}/up`, { headers: { "cf-ray": "fixture-header" } });
  const error = new Error("fixture credential");
  const fixture = {
    ...env,
    get QUEUE_DEPTH_STORE(): never {
      throw error;
    },
  };

  await expect(kitReadinessResponse(request, fixture, waitUntil)).rejects.toBe(error);
  expect(log).toHaveBeenCalledOnce();
  expect(JSON.parse(log.mock.calls[0]?.[0])).toEqual({
    event: "health.span",
    route: "/up",
    request_id: expect.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    duration_ms: expect.any(Number),
    outcome: "error",
  });
});

it("keeps shared readiness silent when called by Hono", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fixture = { ...env, QUEUE_DEPTH_STORE: healthSql() };
  expect((await readinessResponse(fixture, waitUntil)).status).toBe(200);
  expect(log).not.toHaveBeenCalled();
});
