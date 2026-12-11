import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  JSON_SMOKE_CHECKS,
  JSON_SMOKE_EXPOSURE_GUARDS,
  PREDECESSOR_GRACE_MS,
  clearedCookieProblems,
  jsonSmoke,
  parseSetCookie,
  reportLedger,
  sessionCookieProblems,
  maskCloudflareRay,
  maskNotFoundSuggestions,
  skippedExposureGuards,
  skippedLedgerEntries,
} from "../bin/json-smoke.mjs";

// Loopback implementation of the event JSON contract plus the staging QA
// seam: same-origin POST login issuing the session and status cookies, guest
// 401 refusals, paging envelope, show shape, the cancelled 410 envelope, page
// view rotation, /auth/status and logout revocation. Never touches a Worker,
// database or external network. Secret-bearing values carry a marker
// so every test can prove they never reach the output.
//
// `missingShowRoute` mode verifies the show-route probes fail rather than
// skipping when the JSON endpoint is unexpectedly absent.
const TOKEN = "qa-token-never-log-this";
const SESSION = "session-never-log-this";
const ROTATED = "rotated-session-never-log-this";
const STATUS_VALUE = "status-probe-never-log-this";
const COOKIE_FLAGS = "Path=/; Max-Age=7200; Secure; HttpOnly; SameSite=Lax";
const sessionSetCookie = (value) => `__Host-two_session=${value}; ${COOKIE_FLAGS}`;
const statusSetCookie = `__Host-two_session_status=${STATUS_VALUE}; ${COOKIE_FLAGS}`;
const clearedSetCookies = [
  "__Host-two_session=; Max-Age=0; Path=/; Secure",
  "__Host-two_session_status=; Max-Age=0; Path=/; Secure",
];
// Cloudflare appends a challenge snippet carrying a per-request ray id, so two
// otherwise identical 404 bodies differ by exactly that id and its timestamp.
// The wrapper has changed shape once: staging currently serves the guarded
// `a.contentWindow&&a.contentWindow.document` form, older captures the bare one.
const LIVE_FRAME_DOCUMENT = "(a.contentWindow&&a.contentWindow.document)";
const LEGACY_FRAME_DOCUMENT = "a.contentWindow.document";
const notFoundPage = (ray, frameDocument = LIVE_FRAME_DOCUMENT) =>
  "<html><body><h1>We cannot find that page</h1><script>(function(){function c(){" +
  `var b=a.contentDocument||${frameDocument};if(b){var d=b.createElement('script');` +
  `d.innerHTML="window.__CF$cv$params={r:'${ray.padStart(16, "0")}',t:'${Buffer.from(ray).toString("base64")}'};` +
  "var a=document.createElement('script');a.src='/cdn-cgi/challenge-platform/scripts/jsd/main.js';" +
  "document.getElementsByTagName('head')[0].appendChild(a);\";b.getElementsByTagName('head')[0].appendChild(d)}}" +
  "if(document.body){var a=document.createElement('iframe');a.height=1;a.width=1;" +
  "a.style.position='absolute';a.style.top=0;a.style.left=0;a.style.border='none';a.style.visibility='hidden';" +
  "document.body.appendChild(a);if('loading'!==document.readyState)c();" +
  "else if(window.addEventListener)document.addEventListener('DOMContentLoaded',c);" +
  "else{var e=document.onreadystatechange||function(){};document.onreadystatechange=function(b){e(b);" +
  "'loading'!==document.readyState&&(document.onreadystatechange=e,c())}}}})();</script></body></html>";
const PUB_KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GONE_KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const RAY_REFERENCE = "0123456789abcdef-IAD";
const ULID_REFERENCE = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

const pub = {
  event_key: PUB_KEY,
  title: "Game night",
  game: "Chess",
  description: "Bring a board.",
  starts_at: "2099-01-01T20:00:00.000Z",
  ends_at: "2099-01-01T22:00:00.000Z",
  timezone: "Europe/London",
  location: "Voice",
  capacity: 2,
  status: "published",
  rsvp_open: true,
  going_count: 2,
  waitlist_position: null,
};
const goneRow = { event_key: GONE_KEY, status: "cancelled" };
const goneBody = {
  reason: "event_cancelled",
  message: "This event was cancelled.",
  event_key: GONE_KEY,
  status: "cancelled",
};
const collection = {
  data: [pub, goneRow],
  page: 1,
  limit: 20,
  meta: { current_page: 1, per_page: 20, total: 2, last_page: 1 },
};

function route(request, origin, state, options) {
  const url = new URL(request.url, origin);
  const presented = (request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("__Host-two_session="))
    ?.slice("__Host-two_session=".length);
  const graceLive =
    presented !== undefined &&
    state.grace.has(presented) &&
    state.grace.get(presented) > Date.now() &&
    state.live.has(ROTATED);
  const authed = presented !== undefined && (state.live.has(presented) || graceLive);
  const html = (status, body, headers = {}) => ({
    status,
    headers: { "content-type": "text/html; charset=UTF-8", ...headers },
    body,
  });
  const notFound = () => html(404, notFoundPage((++state.rays).toString(16)));
  if (request.method === "POST" && url.pathname === "/auth/qa/qa-member") {
    const ok = request.headers.origin === origin && request.headers["x-two-qa-auth"] === TOKEN;
    if (!ok) return ["qa-404", notFound()];
    state.live.add(SESSION);
    return [
      "login",
      {
        status: 204,
        headers: { "set-cookie": [sessionSetCookie(SESSION), statusSetCookie] },
        body: "",
      },
    ];
  }
  if (request.method === "POST" && url.pathname === "/logout") {
    if (request.headers.origin !== origin)
      return [
        "logout",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: '{"error":"cross_origin"}',
        },
      ];
    if (options.revoke && presented !== undefined) state.live.delete(presented);
    return [
      "logout",
      { status: 303, headers: { location: "/", "set-cookie": clearedSetCookies }, body: "" },
    ];
  }
  if (request.method === "POST") return ["missing-404", notFound()];
  if (request.method !== "GET") return ["other", { status: 405, headers: {}, body: "" }];
  const json = (status, body) => ({
    status,
    headers: { "content-type": "application/json; charset=UTF-8" },
    body,
  });
  if (url.pathname === "/auth/status")
    return ["status", json(200, JSON.stringify({ authenticated: authed }))];
  if (url.pathname === "/") {
    if (authed && options.rotate) {
      // Every authenticated page view rotates. With grace, the predecessor
      // keeps authenticating until the test-scaled deadline (like the
      // product's fixed window, never extended by reads); without it the
      // old row is gone for replays immediately.
      state.live.delete(presented);
      state.live.add(ROTATED);
      if (options.graceMs > 0) state.grace.set(presented, Date.now() + options.graceMs);
      return [
        "home",
        html(200, "<html>home</html>", {
          "set-cookie": [sessionSetCookie(ROTATED), statusSetCookie],
        }),
      ];
    }
    return ["home", html(200, "<html>home</html>")];
  }
  if (options.missingShowRoute && /^\/events\/(?!\.json$)/.test(url.pathname))
    return ["missing-show", notFound()];
  if (!authed) {
    if (url.pathname === "/events.json")
      return ["guest-collection", json(401, '{"error":"unauthenticated"}')];
    if (url.pathname === `/events/${"0".repeat(26)}`)
      return ["guest-show", json(401, '{"error":"unauthenticated"}')];
    return ["other", { status: 500, headers: {}, body: "Unexpected request" }];
  }
  if (url.pathname === "/events.json" && url.search === "")
    return ["collection", json(200, JSON.stringify(collection))];
  if (url.pathname === "/events.json" && url.search === "?event_key=not-a-key") {
    return ["filter", json(422, '{"error":"invalid_event_key"}')];
  }
  if (url.pathname === "/events.json" && url.search === "?per_page=100")
    return ["gone-scan", json(200, JSON.stringify(collection))];
  if (url.pathname === `/events/${PUB_KEY}`)
    return ["show", json(200, JSON.stringify({ data: pub }))];
  if (url.pathname === `/events/${GONE_KEY}`)
    return ["gone-show", { ...json(410, JSON.stringify(goneBody)), status: 410 }];
  if (url.pathname === "/events/bad-key") return ["bad-key", json(404, '{"error":"not_found"}')];
  return ["other", { status: 500, headers: {}, body: "Unexpected request" }];
}

async function stub(
  t,
  change = () => {},
  { missingShowRoute = false, rotate = true, revoke = true, graceMs = 0 } = {},
) {
  const requests = [];
  const state = { live: new Set(), grace: new Map(), rays: 0 };
  const timers = new Set();
  const later = (fn, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      requests.push({
        method: request.method,
        path: request.url,
        origin: request.headers.origin,
        qa: request.headers["x-two-qa-auth"],
        cookie: request.headers.cookie,
      });
      const [id, result] = route(request, origin, state, {
        rotate,
        revoke,
        missingShowRoute,
        graceMs,
      });
      change(id, result, {
        originHeader: request.headers.origin,
        qaHeader: request.headers["x-two-qa-auth"],
        cookieHeader: request.headers.cookie,
        body,
      });
      const sendBody = () => {
        if (response.destroyed) return;
        if (result.body === null) response.flushHeaders();
        else response.end(result.body);
      };
      const send = () => {
        if (response.destroyed) return;
        response.writeHead(result.status, result.headers);
        if (result.bodyDelayMs) {
          response.flushHeaders();
          later(sendBody, result.bodyDelayMs);
        } else sendBody();
      };
      if (result.delayMs) later(send, result.delayMs);
      else send();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        for (const timer of timers) clearTimeout(timer);
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}`, requests, state };
}

async function run(url, options = {}) {
  const output = [];
  // Test-scaled grace bounds: the product window is 10s, but these keep the
  // loopback suite fast while still exercising the poll. Individual tests
  // override both to pin the bounded-window behavior either way.
  const ok = await jsonSmoke(url, {
    token: TOKEN,
    log: (line) => output.push(line),
    predecessorGraceMs: 300,
    replayPollMs: 25,
    ...options,
  });
  return { ok, output: output.join("\n") };
}

async function cli(args, env = {}) {
  const child = spawn(process.execPath, ["bin/json-smoke.mjs", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, QA_AUTH_TOKEN: TOKEN, ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const [code] = await once(child, "exit");
  return { code, output };
}

test("passes the full contract without leaking secrets", async (t) => {
  const { url, requests } = await stub(t);
  const result = await run(url);
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /json-smoke: 14 checks, 0 failed, 0 skipped/);
  for (const label of [
    "guest collection refusal",
    "guest show refusal",
    "QA login",
    "collection paging envelope",
    "malformed event_key filter",
    "JSON show",
    "cancelled show",
    "malformed show key",
    "session cookie flags",
    "status cookie flags",
    "session rotation replay",
    "logout revokes session",
    "logout clears cookies",
    "QA bad-token 404 matches missing route",
  ]) {
    assert.ok(result.output.includes(`PASS ${label}`), `${label}: ${result.output}`);
  }
  const login = requests.find((r) => r.path === "/auth/qa/qa-member");
  assert.equal(login?.method, "POST");
  assert.equal(login?.origin, url);
  assert.equal(login?.qa, TOKEN);
  assert.deepEqual(
    requests.filter((r) => r.method === "GET").map((r) => r.path),
    [
      "/events.json",
      `/events/${"0".repeat(26)}`,
      "/events.json",
      "/events.json?event_key=not-a-key",
      `/events/${PUB_KEY}`,
      "/events.json?per_page=100",
      `/events/${GONE_KEY}`,
      "/events/bad-key",
      "/",
      "/auth/status",
      "/auth/status",
      "/auth/status",
    ],
  );
  assert.deepEqual(
    requests.filter((r) => r.method === "POST").map((r) => r.path),
    ["/auth/qa/qa-member", "/logout", "/auth/qa/qa-member", "/auth/json-smoke-missing-route"],
  );
  // Replays prove the old token, not the live session: the session cookie goes
  // alone (never with the probe cookie, whose key survives rotation).
  const replays = requests.filter((r) => r.path === "/auth/status").map((r) => r.cookie);
  assert.deepEqual(replays, [
    `__Host-two_session=${SESSION}`,
    `__Host-two_session=${ROTATED}`,
    `__Host-two_session=${ROTATED}`,
  ]);
  const logout = requests.find((r) => r.path === "/logout");
  assert.equal(logout?.origin, url);
  assert.equal(logout?.cookie, `__Host-two_session=${ROTATED}`);
  const bad = requests.filter((r) => r.path === "/auth/qa/qa-member")[1];
  assert.notEqual(bad?.qa, TOKEN);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("CLI passes against loopback and rejects bad input before requesting", async (t) => {
  const { url } = await stub(t);
  const ok = await cli([url]);
  assert.equal(ok.code, 0, ok.output);
  assert.match(ok.output, /json-smoke: 14 checks, 0 failed, 0 skipped/);
  assert.ok(!ok.output.includes("never-log-this"), ok.output);
  assert.equal((await cli([])).code, 2);
  assert.equal((await cli([url], { QA_AUTH_TOKEN: "" })).code, 2);
  for (const target of [
    "https://togetherweown.com",
    "https://example.invalid",
    "file:///etc/passwd",
  ]) {
    const refused = await cli([target]);
    assert.equal(refused.code, 2, target);
    assert.match(refused.output, /staging-only|base-url must be/);
  }
});

test("wrong token fails the login and skips every authenticated check", async (t) => {
  const { url } = await stub(t);
  const result = await run(url, { token: "wrong-token" });
  assert.equal(result.ok, false);
  assert.match(
    result.output,
    /FAIL QA login: expected HTTP 204 with a session cookie; actual HTTP 404 without session cookie/,
  );
  assert.match(result.output, /json-smoke: 14 checks, 1 failed, 10 skipped/);
  for (const label of [
    "collection paging envelope",
    "malformed event_key filter",
    "JSON show",
    "cancelled show",
    "malformed show key",
    "session cookie flags",
    "status cookie flags",
    "session rotation replay",
    "logout revokes session",
    "logout clears cookies",
  ]) {
    assert.ok(result.output.includes(`SKIP ${label}: no QA session`), result.output);
  }
  assert.ok(!result.output.includes("wrong-token"), result.output);
});

test("a transport failure on the QA login never prints the token or request headers", async (t) => {
  // TOG-13046: deploy.yml runs this probe on a public repo, so a dropped
  // connection must surface as an error name only.
  const server = createServer((request) => request.socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const result = await run(`http://127.0.0.1:${server.address().port}`);
  assert.equal(result.ok, false);
  assert.match(result.output, /FAIL QA login: expected HTTP response within timeout; actual \w+/);
  assert.ok(!result.output.includes(TOKEN), result.output);
  assert.ok(!/x-two-qa-auth|call log/i.test(result.output), result.output);
});

for (const [id, label] of [
  ["guest-collection", "guest collection refusal"],
  ["guest-show", "guest show refusal"],
  ["collection", "collection paging envelope"],
  ["filter", "malformed event_key filter"],
  ["show", "JSON show"],
  ["gone-show", "cancelled show"],
  ["bad-key", "malformed show key"],
  ["home", "session rotation replay"],
  ["logout", "logout revokes session"],
  ["qa-404", "QA bad-token 404 matches missing route"],
  ["missing-404", "QA bad-token 404 matches missing route"],
]) {
  test(`rejects HTTP 503 on ${label} and continues the remaining checks`, async (t) => {
    const { url, requests } = await stub(t, (routeId, result) => {
      if (routeId === id) {
        result.status = 503;
        result.body = "upstream fallback";
      }
    });
    const result = await run(url);
    assert.equal(result.ok, false);
    assert.ok(result.output.includes(`FAIL ${label}: expected`), result.output);
    assert.ok(!result.output.includes("upstream fallback"), result.output);
    assert.ok(requests.length >= 7, result.output);
  });
}

test("rejects a collection missing the meta paginator", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "collection" || id === "gone-scan")
      result.body = JSON.stringify({ data: [pub], page: 1, limit: 20 });
  });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.match(
    result.output,
    /FAIL collection paging envelope: expected HTTP 200 \{data, page, limit, meta/,
  );
});

test("rejects a show missing contract keys or leaking the autoincrement id", async (t) => {
  for (const data of [
    { ...pub, waitlist_position: undefined },
    { ...pub, id: 7 },
  ]) {
    const { url } = await stub(t, (id, result) => {
      if (id === "show") result.body = JSON.stringify({ data });
    });
    const result = await run(url);
    assert.equal(result.ok, false, JSON.stringify(data));
    assert.match(result.output, /FAIL JSON show: expected 200 show .* with the contract keys/);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  }
});

test("cancelled JSON accepts only the exact envelope with an optional correlated request ID", async (t) => {
  for (const [label, header, extra, ok] of [
    ["legacy envelope", undefined, {}, true],
    ["correlated reference", RAY_REFERENCE, { request_id: RAY_REFERENCE }, true],
    ["missing header", undefined, { request_id: RAY_REFERENCE }, false],
    ["invalid reference", "invalid-reference", { request_id: "invalid-reference" }, false],
    ["mismatched reference", ULID_REFERENCE, { request_id: RAY_REFERENCE }, false],
    ["extra field", RAY_REFERENCE, { request_id: RAY_REFERENCE, id: 7 }, false],
  ]) {
    await t.test(label, async (t) => {
      const { url } = await stub(t, (id, result) => {
        if (id !== "show" && id !== "gone-show") return;
        result.status = 410;
        if (header) result.headers["x-request-id"] = header;
        const key = id === "show" ? PUB_KEY : GONE_KEY;
        result.body = JSON.stringify({ ...goneBody, event_key: key, ...extra });
      });
      const result = await run(url);
      assert.equal(result.ok, ok, result.output);
      for (const check of ["JSON show", "cancelled show"]) {
        assert.ok(result.output.includes(`${ok ? "PASS" : "FAIL"} ${check}`), result.output);
      }
    });
  }
});

test("accepts an empty staging collection and skips fixture-dependent shows", async (t) => {
  const empty = {
    data: [],
    page: 1,
    limit: 20,
    meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
  };
  const { url } = await stub(t, (id, result) => {
    if (id === "collection" || id === "gone-scan") result.body = JSON.stringify(empty);
  });
  const result = await run(url);
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /json-smoke: 14 checks, 0 failed, 2 skipped/);
  assert.ok(result.output.includes("SKIP JSON show: staging has no events"), result.output);
  assert.ok(
    result.output.includes("SKIP cancelled show: no cancelled event on the first page"),
    result.output,
  );
});

test("accepts a staging page with no cancelled event", async (t) => {
  const published = { ...collection, data: [pub], meta: { ...collection.meta, total: 1 } };
  const { url } = await stub(t, (id, result) => {
    if (id === "gone-scan") result.body = JSON.stringify(published);
  });
  const result = await run(url);
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /PASS JSON show/);
  assert.ok(
    result.output.includes("SKIP cancelled show: no cancelled event on the first page"),
    result.output,
  );
});

test("fails every show probe when the show route is unexpectedly missing", async (t) => {
  const { url, requests } = await stub(t, () => {}, { missingShowRoute: true });
  const result = await run(url);
  assert.equal(result.ok, false, result.output);
  assert.match(result.output, /json-smoke: 14 checks, 4 failed, 0 skipped/);
  for (const label of ["guest show refusal", "JSON show", "cancelled show", "malformed show key"]) {
    assert.ok(result.output.includes(`FAIL ${label}`), `${label}: ${result.output}`);
  }
  for (const path of [
    `/events/${"0".repeat(26)}`,
    `/events/${PUB_KEY}`,
    `/events/${GONE_KEY}`,
    "/events/bad-key",
  ]) {
    assert.ok(
      requests.some((request) => request.path === path),
      `${path}: ${JSON.stringify(requests)}`,
    );
  }
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

for (const [failure, change] of [
  [
    "HTTP 503",
    (result) => {
      result.status = 503;
      result.body = "upstream fallback";
    },
  ],
  [
    "non-JSON response",
    (result) => {
      result.headers["content-type"] = "text/html";
      result.body = "upstream fallback";
    },
  ],
  [
    "missing data array",
    (result) => {
      result.body = JSON.stringify({ page: 1, limit: 100 });
    },
  ],
]) {
  test(`fails a cancelled-event scan with ${failure} instead of skipping`, async (t) => {
    const { url } = await stub(t, (id, result) => {
      if (id === "gone-scan") change(result);
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.ok(result.output.includes("FAIL cancelled show: expected"), result.output);
    assert.ok(!result.output.includes("SKIP cancelled show:"), result.output);
    assert.ok(!result.output.includes("upstream fallback"), result.output);
  });
}

test("fails a broken collection contract instead of skipping", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "collection") {
      result.status = 503;
      result.body = "upstream fallback";
    }
  });
  const result = await run(url);
  assert.equal(result.ok, false, result.output);
  assert.ok(
    result.output.includes(
      "FAIL collection paging envelope: expected HTTP 200 {data, page, limit, meta.current_page/per_page/total/last_page}",
    ),
    result.output,
  );
  assert.ok(!result.output.includes("upstream fallback"), result.output);
});

test("bounds stalled responses", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "guest-collection") result.body = null;
  });
  const result = await run(url, { timeoutMs: 150 });
  assert.equal(result.ok, false);
  assert.match(
    result.output,
    /FAIL guest collection refusal: expected HTTP response and body within timeout; actual (TimeoutError|AbortError)/,
  );
  assert.match(result.output, /PASS guest show refusal/);
});

const FLAG_EXPECTED =
  "__Host- prefix, Path=/, Secure, HttpOnly, SameSite=Lax, positive Max-Age, no Domain";

const FLAG_MUTATIONS = [
  ["Secure", (cookie) => cookie.replace("; Secure", "")],
  ["HttpOnly", (cookie) => cookie.replace("; HttpOnly", "")],
  ["SameSite=Lax", (cookie) => cookie.replace("SameSite=Lax", "SameSite=Strict")],
  ["positive Max-Age", (cookie) => cookie.replace("Max-Age=7200", "Max-Age=0")],
  ["positive Max-Age", (cookie) => cookie.replace("; Max-Age=7200", "")],
  ["Path=/", (cookie) => cookie.replace("Path=/;", "Path=/app;")],
  ["no Domain", (cookie) => `${cookie}; Domain=togetherweown.com`],
];

for (const [problem, mutate] of FLAG_MUTATIONS) {
  for (const [label, index] of [
    ["session cookie flags", 0],
    ["status cookie flags", 1],
  ]) {
    test(`fails ${label} when ${problem} is violated, naming the attribute only`, async (t) => {
      const { url } = await stub(t, (id, result) => {
        if (id === "login")
          result.headers["set-cookie"] = result.headers["set-cookie"].map((cookie, i) =>
            i === index ? mutate(cookie) : cookie,
          );
      });
      const result = await run(url);
      assert.equal(result.ok, false);
      assert.ok(
        result.output.includes(
          `FAIL ${label}: expected ${FLAG_EXPECTED}; actual violated ${problem}`,
        ),
        result.output,
      );
      const other =
        label === "session cookie flags" ? "status cookie flags" : "session cookie flags";
      assert.ok(result.output.includes(`PASS ${other}`), result.output);
      assert.ok(!result.output.includes("never-log-this"), result.output);
    });
  }
}

test("fails the status cookie flags when the login never issues the probe cookie", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "login") result.headers["set-cookie"] = [sessionSetCookie(SESSION)];
  });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(
    result.output.includes(
      "FAIL status cookie flags: expected login Set-Cookie __Host-two_session_status; actual cookie not issued",
    ),
    result.output,
  );
  assert.ok(result.output.includes("PASS session cookie flags"), result.output);
});

test("fails rotation when the page view leaves the old cookie authenticating", async (t) => {
  const { url } = await stub(t, () => {}, { rotate: false });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(
    result.output.includes(
      "FAIL session rotation replay: expected old cookie unauthenticated after predecessor grace and replacement authenticated on /auth/status; actual no replacement session cookie; no replacement status cookie; old cookie still authenticates",
    ),
    result.output,
  );
  // The unrotated cookie is still the live one, so logout is judged on its own.
  assert.ok(result.output.includes("PASS logout revokes session"), result.output);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("pins the production predecessor grace default to the product window", () => {
  // The deploy CLI is the only caller that uses this default (tests override
  // it with a scaled window), so pin it to src/sessions.ts
  // SESSION_PREDECESSOR_GRACE_SECONDS = 10: drift to 0 would reintroduce
  // instant-death false-red deploys, and a large value would tolerate replay.
  // This .mjs suite runs under plain `node --test` without the TypeScript
  // resolve hook, so it cannot import the product constant; read it from
  // source instead so changing either side alone turns this test red.
  assert.equal(PREDECESSOR_GRACE_MS, 10_000);
  const product = readFileSync("src/sessions.ts", "utf8").match(
    /SESSION_PREDECESSOR_GRACE_SECONDS\s*=\s*(\d+)/,
  );
  assert.ok(product, "product grace constant not found in src/sessions.ts");
  assert.equal(PREDECESSOR_GRACE_MS, Number(product[1]) * 1_000);
});

test("passes rotation when the old cookie dies once predecessor grace ends", async (t) => {
  // Server grace (150ms) shorter than the probe's window (300ms): the old
  // cookie authenticates on the first replays, then stops, and the check
  // passes only by polling past the window.
  const { url, requests } = await stub(t, () => {}, { graceMs: 150 });
  const result = await run(url);
  assert.equal(result.ok, true, result.output);
  assert.ok(result.output.includes("PASS session rotation replay"), result.output);
  const homeAt = requests.findIndex((request) => request.path === "/");
  const statuses = requests.slice(homeAt + 1).filter((request) => request.path === "/auth/status");
  const oldProbes = statuses.filter(
    (request) => request.cookie === `__Host-two_session=${SESSION}`,
  ).length;
  assert.ok(oldProbes >= 2, `expected the probe to poll the old cookie, saw ${oldProbes}`);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("passes rotation when a probe routed inside grace answers after the window", async (t) => {
  // Straddle: route() computes the status body at receipt, so the first
  // old-cookie probe after rotation is routed inside the server grace
  // (150ms, verdict true) but delivered 400ms later — after the probe's
  // 300ms window has ended. Judging that stale verdict would false-red a
  // predecessor that is dead post-grace; the check must take one fresh
  // post-deadline probe (routed after grace, verdict false) and pass.
  let rotated = false;
  let delayed = false;
  const { url, requests } = await stub(
    t,
    (id, result, { cookieHeader }) => {
      if (id === "home" && result.headers["set-cookie"]) rotated = true;
      else if (
        rotated &&
        !delayed &&
        id === "status" &&
        cookieHeader === `__Host-two_session=${SESSION}`
      ) {
        delayed = true;
        result.delayMs = 400;
      }
    },
    { graceMs: 150 },
  );
  const result = await run(url);
  assert.equal(delayed, true, "straddling probe was never constructed");
  assert.equal(result.ok, true, result.output);
  assert.ok(result.output.includes("PASS session rotation replay"), result.output);
  const homeAt = requests.findIndex((request) => request.path === "/");
  const statuses = requests.slice(homeAt + 1).filter((request) => request.path === "/auth/status");
  const oldProbes = statuses.filter(
    (request) => request.cookie === `__Host-two_session=${SESSION}`,
  ).length;
  assert.ok(
    oldProbes >= 2,
    `expected a fresh post-deadline probe of the old cookie, saw ${oldProbes}`,
  );
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("fails rotation when the old cookie outlives predecessor grace", async (t) => {
  // Server keeps the predecessor valid far past the probe's bounded window:
  // grace tolerance must not become unbounded replay tolerance.
  const { url } = await stub(t, () => {}, { graceMs: 60_000 });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(
    result.output.includes("FAIL session rotation replay") &&
      result.output.includes("old cookie still authenticates"),
    result.output,
  );
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("fails rotation when the replacement cookie repeats the old value or lacks flags", async (t) => {
  for (const [change, problem] of [
    [
      (result) => {
        result.headers["set-cookie"] = [sessionSetCookie(SESSION), statusSetCookie];
      },
      "replacement cookie unchanged",
    ],
    [
      (result) => {
        result.headers["set-cookie"] = [
          sessionSetCookie(ROTATED).replace("; HttpOnly", ""),
          statusSetCookie,
        ];
      },
      "replacement cookie violated HttpOnly",
    ],
  ]) {
    const { url } = await stub(t, (id, result) => {
      if (id === "home" && result.headers["set-cookie"]) change(result);
    });
    const result = await run(url);
    assert.equal(result.ok, false, problem);
    assert.ok(result.output.includes(`FAIL session rotation replay: expected`), result.output);
    assert.ok(result.output.includes(problem), result.output);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  }
});

test("a status-probe outage is never read as a revoked or rotated session", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "status") {
      result.status = 503;
      result.body = '{"authenticated":false}';
    }
  });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(
    result.output.includes("FAIL session rotation replay") &&
      result.output.includes("old cookie status probe HTTP 503"),
    result.output,
  );
  assert.ok(
    result.output.includes("FAIL logout revokes session") &&
      result.output.includes("pre-logout cookie status probe HTTP 503"),
    result.output,
  );
});

test("fails logout when the server keeps the pre-logout session alive", async (t) => {
  const { url } = await stub(t, () => {}, { revoke: false });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(
    result.output.includes(
      "FAIL logout revokes session: expected HTTP 303 and the pre-logout cookie unauthenticated on /auth/status; actual pre-logout cookie still authenticates",
    ),
    result.output,
  );
  assert.ok(result.output.includes("PASS logout clears cookies"), result.output);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("fails logout when it does not clear both cookies with Max-Age=0", async (t) => {
  for (const [cookies, problem] of [
    [[clearedSetCookies[0]], "status cookie not cleared"],
    [[clearedSetCookies[1]], "session cookie not cleared"],
    [
      ["__Host-two_session=leftover-never-log-this; Path=/; Secure", clearedSetCookies[1]],
      "session cookie violated empty value, Max-Age=0",
    ],
    [
      [clearedSetCookies[0], "__Host-two_session_status=; Path=/; Secure; Max-Age=60"],
      "status cookie violated Max-Age=0",
    ],
    [
      [clearedSetCookies[0], "__Host-two_session_status=; Max-Age=0; Secure"],
      "status cookie violated Path=/",
    ],
  ]) {
    const { url } = await stub(t, (id, result) => {
      if (id === "logout") result.headers["set-cookie"] = cookies;
    });
    const result = await run(url);
    assert.equal(result.ok, false, problem);
    assert.ok(result.output.includes(`FAIL logout clears cookies: expected`), result.output);
    assert.ok(result.output.includes(`actual ${problem}`), `${problem}: ${result.output}`);
    assert.ok(result.output.includes("PASS logout revokes session"), result.output);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  }
});

test("fails logout that is refused for a cross-origin request", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "logout") {
      result.status = 403;
      result.headers = { "content-type": "application/json" };
      result.body = '{"error":"cross_origin"}';
    }
  });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("FAIL logout revokes session"), result.output);
  assert.ok(result.output.includes("logout HTTP 403"), result.output);
});

test("fails when the QA bad-token 404 differs from a missing-route 404", async (t) => {
  for (const [change, actual] of [
    [
      (result) => {
        result.headers = { "content-type": "application/json" };
        result.body = '{"error":"not_found"}';
      },
      "bodies differ (",
    ],
    [
      (result) => {
        result.status = 401;
      },
      "HTTP 401 vs HTTP 404",
    ],
    [
      (result) => {
        result.body = result.body.replace("We cannot find that page", "No such seam");
      },
      "bodies differ (",
    ],
  ]) {
    const { url } = await stub(t, (id, result) => {
      if (id === "qa-404") change(result);
    });
    const result = await run(url);
    assert.equal(result.ok, false, actual);
    assert.ok(
      result.output.includes(
        "FAIL QA bad-token 404 matches missing route: expected identical HTTP 404 status, content type and body (Cloudflare ray id, timestamp, staging event suggestions and matched support reference masked)",
      ),
      result.output,
    );
    assert.ok(result.output.includes(actual), `${actual}: ${result.output}`);
    assert.ok(!result.output.includes("No such seam"), result.output);
  }
});

test("a throttled bad-token probe fails the 404 parity check instead of skipping", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "qa-404") {
      result.status = 429;
      result.headers = { "content-type": "application/json", "retry-after": "60" };
      result.body = '{"error":"too_many_requests"}';
    }
  });
  const result = await run(url);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("actual HTTP 429 vs HTTP 404"), result.output);
});

for (const script of [
  "<script>window.qaSeamVisible=true;/* /cdn-cgi/ */</script>",
  "<script>window.__CF$cv$params={application:true};</script>",
  '<script src="/cdn-cgi/scripts/x.js"></script>',
]) {
  test(`404 parity preserves unrelated application script: ${script}`, async (t) => {
    const { url } = await stub(t, (id, result) => {
      if (id === "qa-404") result.body = result.body.replace("</body>", `${script}</body>`);
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL QA bad-token 404 matches missing route/);
    assert.match(result.output, /bodies differ/);
    assert.ok(!result.output.includes("qaSeamVisible"), result.output);
  });
}

for (const [id, index, label] of [
  ["login", 0, "session cookie flags"],
  ["login", 1, "status cookie flags"],
  ["home", 0, "session rotation replay"],
  ["logout", 0, "logout clears cookies"],
  ["logout", 1, "logout clears cookies"],
]) {
  test(`rejects duplicate target cookie ${index} on ${id}`, async (t) => {
    const { url } = await stub(t, (routeId, result) => {
      if (routeId === id) {
        const cookies = result.headers["set-cookie"];
        const duplicate =
          id === "logout"
            ? cookies[index].replace("=;", "=leftover-never-log-this;")
            : cookies[index].replace("; HttpOnly", "");
        result.headers["set-cookie"] = [...cookies, duplicate];
      }
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.ok(result.output.includes(`FAIL ${label}:`), result.output);
    assert.match(result.output, /duplicate Set-Cookie/);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

test("logout headers with a stalled body fail both logout checks", async (t) => {
  const { url, state } = await stub(t, (id, result) => {
    if (id === "logout") result.body = null;
  });
  const result = await run(url, { timeoutMs: 500 });
  assert.equal(result.ok, false, result.output);
  for (const label of ["logout revokes session", "logout clears cookies"]) {
    assert.ok(
      result.output.includes(`FAIL ${label}: expected HTTP 303 within timeout`),
      result.output,
    );
    assert.ok(!result.output.includes(`PASS ${label}`), result.output);
  }
  assert.match(result.output, /actual (TimeoutError|AbortError)/);
  assert.equal(state.live.has(ROTATED), false);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

for (const [label, target, occurrence, stalled] of [
  ["page body timeout", "home", 1, true],
  ["old status 503", "status", 1, false],
  ["replacement status 503", "status", 2, false],
  ["old status body timeout", "status", 1, true],
  ["replacement status body timeout", "status", 2, true],
]) {
  test(`logout cleans up the issued replacement after ${label}`, async (t) => {
    let count = 0;
    const { url, requests, state } = await stub(t, (id, result) => {
      if (id === target && ++count === occurrence) {
        if (stalled) result.body = null;
        else {
          result.status = 503;
          result.body = '{"authenticated":false}';
        }
      }
    });
    const result = await run(url, { timeoutMs: 500 });
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL session rotation replay/);
    assert.match(result.output, /PASS logout revokes session/);
    assert.equal(
      requests.find((request) => request.path === "/logout")?.cookie,
      `__Host-two_session=${ROTATED}`,
    );
    assert.equal(state.live.has(ROTATED), false);
    assert.equal(state.live.size, 0);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

for (const contentType of [
  "text/html; charset=iso-8859-1",
  'text/html; charset=UTF-8; profile="qa-only"',
]) {
  test(`404 parity retains content-type parameters: ${contentType}`, async (t) => {
    const { url } = await stub(t, (id, result) => {
      if (id === "qa-404") result.headers["content-type"] = contentType;
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL QA bad-token 404 matches missing route/);
    assert.match(result.output, /content types differ/);
    assert.ok(!result.output.includes("qa-only"), result.output);
  });
}

test("Cloudflare mask touches only a well-formed ray id and timestamp", () => {
  // Not a ray/timestamp pair: nothing is rewritten.
  for (const page of [
    notFoundPage("abc123").replace("r:'0000000000abc123'", "r:'not-a-ray'"),
    notFoundPage("abc123").replace(/,t:'[^']*'/, ",t:'not base64!'"),
    notFoundPage("abc123").replace("r:'0000000000abc123'", "r:'00000000000abc123'"),
  ]) {
    assert.equal(maskCloudflareRay(page), page);
  }
  // Everything around the pair survives, so a real difference still shows.
  for (const frameDocument of [LIVE_FRAME_DOCUMENT, LEGACY_FRAME_DOCUMENT]) {
    const plain = maskCloudflareRay(notFoundPage("abc123", frameDocument));
    for (const change of [
      (page) => page.replace("appendChild(a);", "appendChild(a);window.extra=true;"),
      (page) => page.replace("a.style.top=0", "a.style.top=1"),
      (page) => page.replace("We cannot find that page", "No such seam"),
    ]) {
      assert.notEqual(maskCloudflareRay(change(notFoundPage("abc123", frameDocument))), plain);
    }
  }
});

for (const [problem, mutate] of FLAG_MUTATIONS) {
  test(`rotation validates reissued status cookie: ${problem}`, async (t) => {
    const { url } = await stub(t, (id, response) => {
      if (id === "home") response.headers["set-cookie"][1] = mutate(statusSetCookie);
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL session rotation replay/);
    assert.ok(
      result.output.includes(`replacement status cookie violated ${problem}`),
      result.output,
    );
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

for (const [cookies, problem] of [
  [[sessionSetCookie(ROTATED)], "no replacement status cookie"],
  [
    [sessionSetCookie(ROTATED), statusSetCookie.replace("__Host-", "")],
    "no replacement status cookie",
  ],
  [
    [sessionSetCookie(ROTATED), statusSetCookie.replace(STATUS_VALUE, "")],
    "empty replacement status cookie",
  ],
  [[sessionSetCookie(ROTATED), statusSetCookie, statusSetCookie], "duplicate Set-Cookie"],
]) {
  test(`rotation validates reissued status cookie: ${problem}`, async (t) => {
    const { url } = await stub(t, (id, response) => {
      if (id === "home") response.headers["set-cookie"] = cookies;
    });
    const result = await run(url);
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL session rotation replay/);
    assert.ok(result.output.includes(problem), result.output);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

for (const occurrence of [1, 2, 3]) {
  for (const kind of ["session", "status"]) {
    test(`readonly status probe rejects ${kind} issuance on reply ${occurrence} and cleans up`, async (t) => {
      const next = "unexpected-session-never-log-this";
      let count = 0;
      const fixture = await stub(t, (id, response, { cookieHeader }) => {
        if (id === "status" && ++count === occurrence) {
          if (kind === "session") {
            fixture.state.live.delete(cookieHeader?.slice("__Host-two_session=".length));
            fixture.state.live.add(next);
          }
          response.headers["set-cookie"] = [
            kind === "session" ? sessionSetCookie(next) : statusSetCookie,
          ];
        }
      });
      const result = await run(fixture.url);
      assert.equal(result.ok, false, result.output);
      assert.match(
        result.output,
        /status probe (issued auth cookies|mutated authentication state)/,
      );
      assert.ok(!result.output.includes("PASS logout revokes session"), result.output);
      assert.equal(fixture.state.live.size, 0);
      for (const request of fixture.requests.filter((request) => request.path === "/auth/status")) {
        assert.ok(!request.cookie.includes("__Host-two_session_status"));
      }
      assert.ok(!result.output.includes("never-log-this"), result.output);
    });
  }
}

for (const revoke of [false, true]) {
  test(`status observer rotation cannot mask logout with revoke=${revoke}`, async (t) => {
    let rotations = 0;
    const fixture = await stub(
      t,
      (id, response, { cookieHeader }) => {
        if (id === "status" && JSON.parse(response.body).authenticated) {
          const next = `unexpected-${++rotations}-never-log-this`;
          fixture.state.live.delete(cookieHeader.slice("__Host-two_session=".length));
          fixture.state.live.add(next);
          response.headers["set-cookie"] = [sessionSetCookie(next)];
        }
      },
      { revoke },
    );
    const result = await run(fixture.url);
    assert.equal(result.ok, false, result.output);
    assert.match(result.output, /FAIL session rotation replay/);
    assert.match(result.output, /FAIL logout revokes session/);
    assert.ok(!result.output.includes("PASS logout revokes session"), result.output);
    assert.equal(fixture.state.live.size === 0, revoke);
    assert.ok(
      fixture.requests
        .filter((request) => request.path === "/logout")
        .some((request) => request.cookie === "__Host-two_session=unexpected-1-never-log-this"),
    );
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

for (const occurrence of [1, 2, 3]) {
  test(`status observer body timeout on reply ${occurrence} still cleans up issued bearers`, async (t) => {
    const next = "timeout-session-never-log-this";
    let count = 0;
    const fixture = await stub(t, (id, response) => {
      if (id === "status" && ++count === occurrence) {
        fixture.state.live.add(next);
        response.headers["set-cookie"] = [sessionSetCookie(next)];
        response.body = null;
      }
    });
    const result = await run(fixture.url, { timeoutMs: 500 });
    assert.equal(result.ok, false, result.output);
    assert.equal(fixture.state.live.size, 0);
    assert.ok(
      fixture.requests
        .filter((request) => request.path === "/logout")
        .some((request) => request.cookie === `__Host-two_session=${next}`),
    );
    assert.ok(!result.output.includes("PASS logout revokes session"), result.output);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

test("status observer duplicate issuance retains every observed bearer for cleanup", async (t) => {
  const issued = ["duplicate-one-never-log-this", "duplicate-two-never-log-this"];
  let count = 0;
  const fixture = await stub(t, (id, response) => {
    if (id === "status" && ++count === 2) {
      for (const value of issued) fixture.state.live.add(value);
      response.headers["set-cookie"] = issued.map(sessionSetCookie);
    }
  });
  const result = await run(fixture.url);
  assert.equal(result.ok, false, result.output);
  assert.equal(fixture.state.live.size, 0);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("status observer cleanup is bounded when many unexpected bearers are issued", async (t) => {
  let count = 0;
  const fixture = await stub(t, (id, response) => {
    if (id === "status" && ++count === 2) {
      const issued = Array.from({ length: 10 }, (_, i) => `overflow-${i}-never-log-this`);
      for (const value of issued) fixture.state.live.add(value);
      response.headers["set-cookie"] = issued.map(sessionSetCookie);
    }
  });
  const result = await run(fixture.url);
  assert.equal(result.ok, false, result.output);
  assert.match(result.output, /cleanup limit exceeded/);
  assert.ok(fixture.requests.filter((request) => request.path === "/logout").length <= 9);
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

for (const bodyDelayMs of [0, 50]) {
  test(`404 deadlines cover each fetch and body independently (body delay ${bodyDelayMs})`, async (t) => {
    const fixture = await stub(t, (id, response) => {
      if (id === "qa-404" || id === "missing-404") {
        response.delayMs = 300;
        response.bodyDelayMs = bodyDelayMs;
      }
    });
    for (const path of ["/auth/qa/qa-member", "/auth/json-smoke-missing-route"]) {
      const response = await fetch(new URL(path, fixture.url), {
        method: "POST",
        headers: { origin: fixture.url },
        signal: AbortSignal.timeout(500),
      });
      assert.equal(response.status, 404);
      await response.text();
    }
    const result = await run(fixture.url, { timeoutMs: 500 });
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /PASS QA bad-token 404 matches missing route/);
    assert.ok(!result.output.includes("never-log-this"), result.output);
  });
}

test("404 deadlines still reject a genuinely slow response body", async (t) => {
  const { url } = await stub(t, (id, response) => {
    if (id === "qa-404") response.bodyDelayMs = 750;
  });
  const result = await run(url, { timeoutMs: 500 });
  assert.equal(result.ok, false, result.output);
  assert.match(
    result.output,
    /FAIL QA bad-token 404 matches missing route.*(TimeoutError|AbortError)/,
  );
  assert.ok(!result.output.includes("never-log-this"), result.output);
});

test("cookie and snippet helpers handle real header and edge shapes", () => {
  const good = parseSetCookie(`${sessionSetCookie("value%3D%2Bx")}`);
  assert.equal(good?.name, "__Host-two_session");
  assert.equal(good?.value, "value%3D%2Bx");
  assert.deepEqual(sessionCookieProblems(good), []);
  // Attribute names are case-insensitive; the value may itself hold `=`.
  const shouty = parseSetCookie(
    "__Host-two_session=a=b; PATH=/; SECURE; HTTPONLY; SAMESITE=lax; MAX-AGE=7200",
  );
  assert.equal(shouty?.value, "a=b");
  assert.deepEqual(sessionCookieProblems(shouty), []);
  assert.deepEqual(sessionCookieProblems(parseSetCookie("two_session=a; Path=/; Secure")), [
    "__Host- prefix",
    "HttpOnly",
    "SameSite=Lax",
    "positive Max-Age",
  ]);
  assert.equal(parseSetCookie("garbage"), null);
  assert.deepEqual(clearedCookieProblems(parseSetCookie(clearedSetCookies[0])), []);

  const page = "<html><script>var keep=1;</script>" + notFoundPage("abc123") + "</html>";
  const masked = maskCloudflareRay(page);
  assert.ok(masked.includes("var keep=1"), masked);
  assert.ok(!masked.includes("abc123") && !masked.includes("YWJjMTIz"), masked);
  for (const frameDocument of [LIVE_FRAME_DOCUMENT, LEGACY_FRAME_DOCUMENT]) {
    assert.equal(
      maskCloudflareRay(notFoundPage("a".repeat(16), frameDocument)),
      maskCloudflareRay(notFoundPage("b".repeat(16), frameDocument)),
    );
  }
  assert.notEqual(
    maskCloudflareRay(notFoundPage("a", LIVE_FRAME_DOCUMENT)),
    maskCloudflareRay(notFoundPage("a", LEGACY_FRAME_DOCUMENT)),
  );
  const external = '<script src="/cdn-cgi/scripts/x.js"></script><p>kept</p>';
  assert.equal(maskCloudflareRay(external), external);
});

test("404 parity normalizes staging-data event suggestions, nothing else", () => {
  const block = (inner) =>
    `<section class="recovery-events" data-testid="error-event-suggestions"><h2>Happening soon</h2>${inner}</section>`;
  const withRows = block(
    '<ul class="facts"><li class="card"><a href="/e/ABC">Seed 01</a></li></ul>',
  );
  const emptyRows = block("<p>Nothing is on the calendar right now.</p>");
  // Different suggestion rows on the two probes compare equal.
  assert.equal(maskNotFoundSuggestions(withRows), maskNotFoundSuggestions(emptyRows));
  // The section shell survives: a page that drops the block still differs.
  assert.notEqual(maskNotFoundSuggestions(withRows), maskNotFoundSuggestions("<p>gone</p>"));
  // Content outside the block is untouched: a real seam change still fails.
  assert.notEqual(
    maskNotFoundSuggestions(`<h1>No such seam</h1>${withRows}`),
    maskNotFoundSuggestions(`<h1>We cannot find that page</h1>${emptyRows}`),
  );
  // Only the rows vary between isolates: the same shell with different rows
  // still compares equal.
  assert.equal(
    maskNotFoundSuggestions(block("<p>x</p>")),
    maskNotFoundSuggestions(block("<p>y</p>")),
  );
});

const withSuggestions = (page, inner) =>
  page.replace(
    "</body>",
    `<section class="recovery-events" data-testid="error-event-suggestions"><h2>Happening soon</h2>${inner}</section></body>`,
  );

test("the smoke tolerates different staging suggestions in the two 404 bodies", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "qa-404") {
      result.body = withSuggestions(result.body, '<ul><li><a href="/e/A">Seed 01</a></li></ul>');
    }
    if (id === "missing-404") {
      result.body = withSuggestions(result.body, "<p>Nothing is on the calendar right now.</p>");
    }
  });
  const result = await run(url);
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /PASS QA bad-token 404 matches missing route/);
});

test("the smoke still fails when only one 404 body carries the suggestions block", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "qa-404") result.body = withSuggestions(result.body, "<p>x</p>");
  });
  const result = await run(url);
  assert.equal(result.ok, false, result.output);
  assert.match(result.output, /FAIL QA bad-token 404 matches missing route/);
});

test("404 parity masks only one support reference matching its own validated header", async (t) => {
  const supportCode = (id) => `<code data-testid="error-support-reference">${id}</code>`;
  for (const [label, header, body, ok] of [
    ["different correlated references", RAY_REFERENCE, supportCode(RAY_REFERENCE), true],
    ["missing header", undefined, supportCode(RAY_REFERENCE), false],
    ["mismatched header", RAY_REFERENCE, supportCode(ULID_REFERENCE), false],
    ["invalid header", "invalid-reference", supportCode("invalid-reference"), false],
    ["missing code", RAY_REFERENCE, "", false],
    ["duplicate code", RAY_REFERENCE, supportCode(RAY_REFERENCE).repeat(2), false],
    [
      "same ID outside the code",
      RAY_REFERENCE,
      `${supportCode(RAY_REFERENCE)}${RAY_REFERENCE}`,
      false,
    ],
  ]) {
    await t.test(label, async (t) => {
      const { url } = await stub(t, (id, result) => {
        if (id !== "qa-404" && id !== "missing-404") return;
        const requestId = id === "qa-404" ? header : ULID_REFERENCE;
        if (requestId) result.headers["x-request-id"] = requestId;
        const code = id === "qa-404" ? body : supportCode(ULID_REFERENCE);
        result.body = result.body.replace("</body>", `<p>Reference: ${code}</p></body>`);
      });
      const result = await run(url);
      assert.equal(result.ok, ok, result.output);
      assert.ok(
        result.output.includes(`${ok ? "PASS" : "FAIL"} QA bad-token 404 matches missing route`),
      );
      assert.ok(!result.output.includes(RAY_REFERENCE) && !result.output.includes(ULID_REFERENCE));
    });
  }
});

function scratchDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "json-smoke-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the probe writes a per-check JSON ledger without secrets", async (t) => {
  const dir = scratchDir(t);
  const ledgerPath = join(dir, "ledger.json");
  const { url } = await stub(t);
  const output = [];
  const ok = await jsonSmoke(url, {
    token: TOKEN,
    ledgerPath,
    log: (line) => output.push(line),
  });
  assert.equal(ok, true, output.join("\n"));
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.ledger, "json-smoke/1");
  assert.equal(ledger.origin, new URL(url).origin);
  assert.deepEqual(
    ledger.checks.map((entry) => entry.check),
    JSON_SMOKE_CHECKS,
  );
  assert.ok(ledger.checks.every((entry) => entry.status === "pass"));
  assert.deepEqual(ledger.summary, { total: 14, passed: 14, failed: 0, skipped: 0 });
  assert.ok(!JSON.stringify(ledger).includes("never-log-this"), JSON.stringify(ledger));
});

test("the ledger records legitimate skipped exposure guards with their reason", async (t) => {
  const dir = scratchDir(t);
  const ledgerPath = join(dir, "ledger.json");
  const empty = {
    data: [],
    page: 1,
    limit: 20,
    meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
  };
  const { url } = await stub(t, (id, result) => {
    if (id === "collection" || id === "gone-scan") result.body = JSON.stringify(empty);
  });
  const output = [];
  const ok = await jsonSmoke(url, {
    token: TOKEN,
    ledgerPath,
    log: (line) => output.push(line),
  });
  assert.equal(ok, true, output.join("\n"));
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.deepEqual(ledger.summary, { total: 14, passed: 12, failed: 0, skipped: 2 });
  const guards = skippedExposureGuards(ledger.checks);
  assert.deepEqual(
    guards.map((entry) => entry.check),
    ["JSON show", "cancelled show"],
  );
  assert.deepEqual(
    guards.map((entry) => entry.reason),
    ["staging has no events", "no cancelled event on the first page"],
  );
  // Non-guard skips never surface as exposure guards.
  assert.deepEqual(
    skippedExposureGuards([
      { check: "malformed event_key filter", status: "skip", reason: "no QA session" },
      { check: "JSON show", status: "skip", reason: "no QA session" },
      { check: "JSON show", status: "pass" },
    ]).map((entry) => entry.check),
    ["JSON show"],
  );
});

test("CLI --skip-ledger replays every check as skipped without a token or network", async (t) => {
  const dir = scratchDir(t);
  const ledgerPath = join(dir, "ledger.json");
  // No stub server: skip mode must not fetch at all, so even an
  // unroutable base proves it. The token is empty on purpose.
  const skipped = await cli(
    ["--skip-ledger", "staging QA_AUTH_TOKEN is not configured", "--ledger", ledgerPath],
    { QA_AUTH_TOKEN: "" },
  );
  assert.equal(skipped.code, 0, skipped.output);
  for (const label of JSON_SMOKE_CHECKS) {
    assert.ok(
      skipped.output.includes(`SKIP ${label}: staging QA_AUTH_TOKEN is not configured`),
      `${label}: ${skipped.output}`,
    );
  }
  for (const label of JSON_SMOKE_EXPOSURE_GUARDS) {
    assert.ok(skipped.output.includes(`SKIP ${label}:`), `${label}: ${skipped.output}`);
  }
  assert.match(skipped.output, /json-smoke: 14 checks, 0 failed, 14 skipped/);
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.checks.length, 14);
  assert.ok(ledger.checks.every((entry) => entry.status === "skip"));
  assert.deepEqual(
    skippedExposureGuards(ledger.checks).map((entry) => entry.check),
    [...JSON_SMOKE_EXPOSURE_GUARDS],
  );
  assert.ok(!skipped.output.includes("never-log-this"), skipped.output);
});

test("CLI --ledger writes the probe ledger alongside the normal run", async (t) => {
  const dir = scratchDir(t);
  const ledgerPath = join(dir, "ledger.json");
  const { url } = await stub(t);
  const probed = await cli(["--ledger", ledgerPath, url]);
  assert.equal(probed.code, 0, probed.output);
  assert.match(probed.output, /json-smoke: 14 checks, 0 failed, 0 skipped/);
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.deepEqual(ledger.summary, { total: 14, passed: 14, failed: 0, skipped: 0 });
  assert.equal((await cli(["--ledger"])).code, 2);
  assert.equal((await cli(["--skip-ledger"])).code, 2);
  assert.equal((await cli(["--report-ledger", ledgerPath])).code, 2);
});

test("an unwritable ledger never fails a passing probe", async (t) => {
  const { url } = await stub(t);
  const lines = [];
  const warnings = [];
  const ok = await jsonSmoke(url, {
    token: TOKEN,
    ledgerPath: "/nonexistent-dir-json-smoke/ledger.json",
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
  });
  assert.equal(ok, true, lines.join("\n"));
  assert.ok(
    lines.some((line) => line.includes("ledger write failed")),
    lines.join("\n"),
  );
  assert.ok(
    warnings.some((line) => line.includes("::warning::json-smoke ledger unwritten")),
    warnings.join("\n"),
  );
  assert.ok(!lines.join("\n").includes("never-log-this"));
});

test("an unwritable ledger never masks a failing probe", async (t) => {
  const { url } = await stub(t, (id, result) => {
    if (id === "qa-404") result.body = withSuggestions(result.body, "<p>x</p>");
  });
  const lines = [];
  const warnings = [];
  const ok = await jsonSmoke(url, {
    token: TOKEN,
    ledgerPath: "/nonexistent-dir-json-smoke/ledger.json",
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
  });
  assert.equal(ok, false, lines.join("\n"));
  assert.ok(
    warnings.some((line) => line.includes("::warning::json-smoke ledger unwritten")),
    warnings.join("\n"),
  );
});

test("CLI --ledger with an unwritable path keeps the passing probe green", async (t) => {
  const { url } = await stub(t);
  const probed = await cli(["--ledger", "/nonexistent-dir-json-smoke/ledger.json", url]);
  assert.equal(probed.code, 0, probed.output);
  assert.match(probed.output, /json-smoke: 14 checks, 0 failed, 0 skipped/);
  assert.ok(probed.output.includes("ledger write failed"), probed.output);
  assert.ok(probed.output.includes("::warning::json-smoke ledger unwritten"), probed.output);
  assert.ok(probed.output.includes("Tracked follow-up: #531"), probed.output);
});

test("CLI --skip-ledger with an unwritable path still exits 0", async (t) => {
  const skipped = await cli(
    [
      "--skip-ledger",
      "staging QA_AUTH_TOKEN is not configured",
      "--ledger",
      "/nonexistent-dir-json-smoke/ledger.json",
    ],
    { QA_AUTH_TOKEN: "" },
  );
  assert.equal(skipped.code, 0, skipped.output);
  assert.ok(skipped.output.includes("SKIP JSON show:"), skipped.output);
  assert.ok(skipped.output.includes("ledger write failed"), skipped.output);
  assert.ok(skipped.output.includes("::warning::json-smoke ledger unwritten"), skipped.output);
});

test("CLI --report-ledger renders the summary section and warns on skipped guards", async (t) => {
  const dir = scratchDir(t);
  const skippedPath = join(dir, "skipped.json");
  writeLedgerForReport(skippedPath);
  const reported = await cli(
    [
      "--report-ledger",
      skippedPath,
      "Staging event-JSON smoke: skipped (no QA token)",
      "staging json-smoke skipped with unverified exposure guards",
    ],
    { QA_AUTH_TOKEN: "" },
  );
  assert.equal(reported.code, 0, reported.output);
  assert.ok(
    reported.output.includes("## Staging event-JSON smoke: skipped (no QA token)"),
    reported.output,
  );
  assert.ok(reported.output.includes("```json"), reported.output);
  assert.ok(reported.output.includes('"status":"skip"'), reported.output);
  assert.ok(
    reported.output.includes("- JSON show: staging QA_AUTH_TOKEN is not configured"),
    reported.output,
  );
  assert.ok(
    reported.output.includes(
      "::warning::staging json-smoke skipped with unverified exposure guards: " +
        "guest collection refusal (staging QA_AUTH_TOKEN is not configured); " +
        "guest show refusal (staging QA_AUTH_TOKEN is not configured); " +
        "collection paging envelope (staging QA_AUTH_TOKEN is not configured); " +
        "JSON show (staging QA_AUTH_TOKEN is not configured); " +
        "cancelled show (staging QA_AUTH_TOKEN is not configured); " +
        "malformed show key (staging QA_AUTH_TOKEN is not configured). Tracked follow-up: #531",
    ),
    reported.output,
  );
  assert.ok(!reported.output.includes("never-log-this"), reported.output);
});

test("reportLedger stays quiet when no exposure guard skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "json-smoke-ledger-"));
  const target = join(dir, "ledger.json");
  const list = [
    { check: "guest collection refusal", status: "pass" },
    { check: "malformed event_key filter", status: "skip", reason: "no QA session" },
    { check: "QA bad-token 404 matches missing route", status: "pass" },
  ];
  writeFileSync(target, JSON.stringify({ ledger: "json-smoke/1", origin: null, checks: list }));
  const lines = [];
  const warnings = [];
  reportLedger(target, "heading", "context", {
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
  });
  const body = lines.join("\n");
  assert.ok(body.includes("## heading"), body);
  // Only a non-guard check skipped, so no warning fires.
  assert.deepEqual(warnings, []);
  assert.ok(body.includes("Skipped exposure guards: none."), body);
  rmSync(dir, { recursive: true, force: true });
});

function writeLedgerForReport(path) {
  const list = skippedLedgerEntries("staging QA_AUTH_TOKEN is not configured");
  writeFileSync(
    path,
    JSON.stringify({
      ledger: "json-smoke/1",
      origin: null,
      checks: list,
      summary: {
        total: list.length,
        passed: 0,
        failed: 0,
        skipped: list.filter((entry) => entry.status === "skip").length,
      },
    }),
  );
}
