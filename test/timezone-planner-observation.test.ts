import assert from "node:assert/strict";
import { test } from "vitest";
import gateway from "../edge/timezone-planner-worker";
import { observeHttpRequest, requestReference } from "../src/http/request-observation";
import { renderPlannerWithEdgeCache } from "../src/timezone-planner-edge";
import { PLANNER_PATH, PLANNER_VARY } from "../src/timezone-planner";

test("planner cache hits, misses and bypasses each log one structured request", async () => {
  const appUrl = "https://example.test";
  const version = {
    id: "11111111-2222-4333-8444-555555555555",
    tag: "0123456789abcdef0123456789abcdef01234567",
  };
  const entries = new Map<string, Response>();
  const cache: Pick<Cache, "match" | "put"> = {
    match: async (key) => entries.get(new Request(key).url)?.clone(),
    put: async (key, response) => void entries.set(new Request(key).url, response),
  };
  const origin = (request: Request) =>
    observeHttpRequest(
      request,
      version,
      async () =>
        new Response("planner", {
          headers: {
            "cache-control": "private, max-age=300",
            "content-security-policy": "script-src 'self'",
            "content-type": "text/html",
            "x-request-id": requestReference(request),
            vary: PLANNER_VARY,
          },
        }),
      PLANNER_PATH,
    );
  const env = {
    APP_URL: appUrl,
    ORIGIN: { fetch: origin },
    PLANNER: {
      fetch: (request: Request) =>
        renderPlannerWithEdgeCache(
          request,
          version,
          () => {},
          () => origin(request),
          async () => cache,
          () => Date.UTC(2027, 0, 9, 20),
        ),
    },
  } as Parameters<typeof gateway.fetch>[1];

  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    for (const outcome of ["miss", "bypass", "hit"]) {
      const request = new Request(
        `${appUrl}${PLANNER_PATH}${outcome === "bypass" ? "?region=fixture-query" : ""}`,
        {
          headers: {
            "cf-ray": outcome === "hit" ? "invalid-ray" : "0123456789abcdef-LHR",
            "x-request-id": "client-supplied-id",
            ...(outcome === "bypass" ? { cookie: "fixture-cookie" } : {}),
          },
        },
      );
      Object.defineProperty(request, "cf", { value: { colo: "LHR", city: "fixture-city" } });
      const response = await gateway.fetch(request as Parameters<typeof gateway.fetch>[0], env);
      assert.equal(response.headers.get("x-two-planner-cache"), outcome);
      assert.equal(await response.text(), "planner");
      const requestId = response.headers.get("x-request-id") ?? "";
      if (outcome === "hit") assert.match(requestId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      else assert.equal(requestId, "0123456789abcdef-LHR");

      const records = lines.splice(0).map((line) => JSON.parse(line));
      assert.equal(records.length, 1, `${outcome} must emit one http.request record`);
      const { duration_ms: duration, ...record } = records[0];
      assert.ok(Number.isFinite(duration) && duration >= 0);
      assert.deepEqual(record, {
        event: "http.request",
        request_id: requestId,
        method: "GET",
        route: PLANNER_PATH,
        status: 200,
        colo: "LHR",
        error_class: null,
        build_sha: version.tag,
        release: version.tag,
        worker_version_id: version.id,
        ...(outcome === "hit" ? { planner_cache: "hit" } : {}),
      });
    }
  } finally {
    console.log = log;
  }
});
