import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { withEnv } from "cloudflare:workers";
import {
  observeHttpError,
  observeHttpRequest,
  requestReference,
} from "../../src/http/request-observation.ts";
import { protectKitWorkerResponse } from "../../src/kit-worker-response.ts";
import { signedCookieHeader } from "../../src/http/signed-cookie.ts";
import { STAGING_APP_URL } from "../../src/qa.ts";
import { SESSION_COOKIE } from "../../src/session-cookie.ts";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  SESSION_ROLE_RECHECK_SECONDS,
} from "../../src/sessions.ts";
import { PLANNER_PATH } from "../../src/timezone-planner.ts";
import { withPlannerEdgeRequest } from "../../src/timezone-planner-edge.ts";
import { WEB_MIGRATIONS } from "../../src/up.ts";
import { withThrottleTx } from "../../test/helpers/throttle-tx-double.ts";
import { healthSql } from "../../test/helpers/up.ts";

const csp = "/csp-reports";
const alert = "/__probe/alert";
const move = "/__probe/voice-move";
const session = `${move}/session`;
const requestId = "0123456789abcdef-IAD";
const probeId = "12345678-1234-4234-8234-123456789abc";
const expectedProbe = { kind: "alert-probe", probeId, requestId };
const token = "ops-fixture-only-".repeat(2);
const report = JSON.stringify({ "csp-report": { "script-sample": "synthetic" } });

const wireHeaders = [
  "allow",
  "cache-control",
  "content-type",
  "content-security-policy",
  "cross-origin-embedder-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "location",
  "permissions-policy",
  "referrer-policy",
  "reporting-endpoints",
  "retry-after",
  "vary",
  "x-content-type-options",
  "x-frame-options",
  "x-robots-tag",
  "x-two-origin",
];

async function verifyOps(inner, env, ctx) {
  const counts = { violations: 0, malformed: 0, oversized: 0, failed: 0, alerts: 0, outbound: 0 };
  const original = {
    warn: console.warn,
    error: console.error,
    log: console.log,
    fetch,
    random: Math.random,
  };
  let draw = 0.5;
  let queued = 0;
  let rejected = 0;
  let queueErrors = 0;
  let probeCompletions = 0;
  let completions = 0;
  let lastStatus;
  let hits = 0;
  let reads = 0;
  let cspCompletions = 0;
  const ip = "192.0.2.68";
  const sql = withThrottleTx(async (strings, bucket) => {
    const query = strings.join("?");
    if (query.includes("SELECT count(*)")) {
      assert.ok(bucket === `alert-probe:${ip}`, "unexpected throttle bucket");
      reads++;
      return [{ n: hits, wait: 30 }];
    }
    if (query.includes("INSERT INTO web_throttle_hits")) hits++;
    return [];
  });
  const queue = {
    async send(envelope) {
      assert.ok(isDeepStrictEqual(envelope, expectedProbe), "probe envelope");
      queued++;
    },
  };
  const rejectingQueue = {
    async send(envelope) {
      assert.ok(isDeepStrictEqual(envelope, expectedProbe), "probe envelope");
      rejected++;
      throw new SyntaxError("synthetic queue rejection");
    },
  };
  const bindings = {
    ...env,
    APP_URL: STAGING_APP_URL,
    DATABASE_URL: undefined,
    QA_AUTH_TOKEN: token,
    INTERNAL_ACTION_QUEUE: queue,
    THROTTLE_STORE: async () => sql,
  };

  const send = async (path, method, flag, status, kit, options = {}) => {
    const base = options.bindings?.APP_URL ?? STAGING_APP_URL;
    const url = new URL(path, base);
    const headers = new Headers({
      "cf-ray": requestId,
      "cf-connecting-ip": ip,
      host: url.host,
      accept: "application/json",
      origin: base,
      ...options.headers,
    });
    if (options.omitOrigin) headers.delete("origin");
    const request = new Request(url, {
      method,
      headers,
      body: options.body?.(),
      duplex: "half",
    });
    const active = { ...bindings, KIT_ROUTE_OPS: flag, ...options.bindings };
    const previousCompletions = cspCompletions;
    const previousHttpCompletions = completions;
    const previousProbeCompletions = probeCompletions;
    const response = await withEnv(active, () => inner.fetch(request, active, ctx));
    const label = `${method} ${path} (${options.label ?? flag ?? "unset"})`;
    assert.equal(response.status, status, label);
    if (url.pathname.endsWith("/__data.json") && !kit) {
      assert.equal(lastStatus, status, "Hono data completion reports the restored response");
      assert.equal(completions, previousHttpCompletions + 1, "one Hono data completion");
    }
    assert.equal(response.headers.get("x-two-renderer"), kit ? "kit" : null, label);
    assert.equal(response.headers.get("x-request-id") === requestId, true, label);
    assert.equal(response.headers.has("set-cookie"), false, label);
    const readiness = url.pathname === "/up" && (status === 200 || status === 503);
    if (readiness || (status === 200 && url.pathname === "/version")) {
      assert.equal(response.headers.get("cache-control"), "no-store", label);
      assert.equal(response.headers.get("content-type"), "application/json", label);
    }
    if (readiness) assert.equal(response.headers.get("x-two-origin"), "two-web-next", label);
    if (url.pathname === csp && status === 204) {
      assert.equal(response.headers.get("cache-control"), "no-store", label);
      assert.equal(cspCompletions, previousCompletions + 1, label);
    }
    if (url.pathname === alert && status === 500) {
      assert.equal(response.headers.get("cache-control"), "no-store, private", label);
      assert.equal(probeCompletions, previousProbeCompletions + 1, label);
    }
    const body = await response.text();
    if (method === "HEAD" || status === 204) assert.equal(body.length, 0, label);
    return { body, headers: wireHeaders.map((name) => [name, response.headers.get(name)]) };
  };

  const pair = async (path, method, status, kit, options = {}, [onFlag, offFlag] = ["true"]) => {
    // Kit runs first so a missing alert cannot be hidden by Hono's isolate mute.
    const enabled = await send(path, method, onFlag, status, kit, options);
    const off = await send(path, method, offFlag, status, false, options);
    for (const [index, [header, value]] of enabled.headers.entries()) {
      assert.ok(value === off.headers[index][1], `${method} ${path} ${header} parity`);
    }
    assert.ok(enabled.body === off.body, `${method} ${path} body parity`);
    return enabled.body;
  };

  // Never forward fixture diagnostics or perform outbound requests. Capture only
  // counts, and assert on payload shape in memory without printing actual fields.
  Math.random = () => draw;
  globalThis.fetch = async () => {
    counts.outbound++;
    throw new Error("Unexpected outbound ops fixture request");
  };
  console.log = (line) => {
    if (typeof line !== "string" || !line.startsWith('{"event":"http.request",')) return;
    const entry = JSON.parse(line);
    if (entry.request_id === requestId) {
      lastStatus = entry.status;
      completions++;
    }
    if (
      entry.route === alert &&
      entry.method === "POST" &&
      entry.status === 500 &&
      entry.request_id === requestId
    )
      probeCompletions++;
    if (
      entry.route === csp &&
      entry.method === "POST" &&
      entry.status === 204 &&
      entry.request_id === requestId
    )
      cspCompletions++;
  };
  console.warn = (event, fields) => {
    if (event === "csp.report.violation") {
      assert.ok(
        isDeepStrictEqual(fields, {
          blocked_uri: null,
          violated_directive: null,
          document_uri: null,
          source_file: null,
          line_number: null,
        }),
        "CSP report shape",
      );
      counts.violations++;
    } else if (event === "csp.report.malformed") {
      assert.ok(isDeepStrictEqual(fields, { bytes: 1 }), "malformed report diagnostics");
      counts.malformed++;
    } else if (event === "csp.report.dropped_oversize") {
      assert.ok(isDeepStrictEqual(fields, { bytes: 8193 }), "oversized report diagnostics");
      counts.oversized++;
    } else if (event === "csp.report.sink_failed") {
      counts.failed++;
    }
  };
  console.error = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      assert.fail("Expected structured alert diagnostics");
    }
    assert.ok(
      event.event === "error.alert" &&
        event.route === alert &&
        event.request_id === requestId &&
        event.method === "POST" &&
        !("message" in event) &&
        !("stack" in event),
      "redacted request alert has registered correlation",
    );
    if (event.fingerprint === `SyntaxError@${alert}`) {
      assert.ok(!("probeId" in event) && rejected === 1 && queued === 0, "ordinary queue error");
      queueErrors++;
      return;
    }
    assert.ok(
      event.fingerprint === `AlertProbeError@${alert}` && event.probeId === probeId && queued === 1,
      "synthetic request alert follows queue acceptance",
    );
    counts.alerts++;
  };

  try {
    const queueDepth = {
      pending: 3,
      delayed: 1,
      reserved: 0,
      total: 4,
      failed: 2,
      oldest_pending_age_seconds: 42,
      oldest_ready_wait_age_seconds: 12.5,
    };
    const sha = "a".repeat(40);
    const timestamp = "2026-01-02T03:04:05.000Z";
    const id = "bafcfaba-e9a0-4230-a02a-a5273b07706b";
    const tagged = { bindings: { CF_VERSION_METADATA: { id, tag: `${sha}-123-1`, timestamp } } };
    const ledger = WEB_MIGRATIONS.map(({ when }) => when).sort((a, b) => a - b);
    const stagingFlags = [undefined, "false"];
    let closeCalls = 0;
    for (const [status, pending, applied] of [
      [200, 0, ledger],
      [503, 1, ledger.slice(1)],
    ]) {
      const store = healthSql({
        queue: [queueDepth],
        migrations: applied.map((when) => ({ created_at: String(when) })),
      });
      store.end = async () => {
        closeCalls++;
      };
      const options = { bindings: { ...tagged.bindings, QUEUE_DEPTH_STORE: store } };
      const health = JSON.parse(
        await pair("/up?fixture=1", "GET", status, true, options, stagingFlags),
      );
      assert.equal(health.db, "ok");
      assert.equal(health.status, status === 200 ? "healthy" : "degraded");
      assert.equal(health.pending_migrations, pending);
      assert.deepEqual(health.migration_ledger, applied);
      assert.deepEqual(health.revision, { version_id: id, commit: sha });
      assert.equal(health.queue.status, "healthy");
      for (const [field, value] of Object.entries(queueDepth))
        assert.equal(health.queue[field], value, field);
      await pair("/up", "HEAD", status, true, options, stagingFlags);
    }
    assert.equal(closeCalls, 0, "both owners leave injected clients open");
    const unavailable = JSON.parse(await pair("/up", "GET", 503, true, tagged, stagingFlags));
    assert.equal(unavailable.db, "error");
    assert.equal(unavailable.status, "degraded");
    assert.equal(unavailable.pending_migrations, null);
    assert.equal(unavailable.migration_ledger, null);
    assert.equal(unavailable.queue.status, "unknown");
    assert.deepEqual(unavailable.revision, { version_id: id, commit: sha });
    await pair("/up", "HEAD", 503, true, tagged, stagingFlags);
    const versionCases = [
      [tagged.bindings.CF_VERSION_METADATA, { sha, deployedAt: timestamp }],
      [undefined, { sha: null, deployedAt: null }],
      [
        { id, tag: "invalid", timestamp: "invalid" },
        { sha: null, deployedAt: null },
      ],
    ];
    for (const [metadata, expected] of versionCases) {
      const options = { bindings: { CF_VERSION_METADATA: metadata } };
      const version = await pair("/version?fixture=1", "GET", 200, true, options, stagingFlags);
      assert.deepEqual(JSON.parse(version), expected);
      await pair("/version", "HEAD", 200, true, options, stagingFlags);
    }
    await send("/version", "GET", "TRUE", 200, false, tagged);
    await pair(`${csp}?fixture=1`, "POST", 204, true, { omitOrigin: true }, stagingFlags);
    await send(csp, "POST", "TRUE", 204, false, { omitOrigin: true });
    for (const APP_URL of [
      "https://togetherweown.com",
      "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev",
    ]) {
      const off = await send(csp, "POST", "true", 204, false, {
        bindings: { APP_URL, KIT_ROUTE_EMBER_PAGES: "false" },
        omitOrigin: true,
        label: "Ember off, ops on",
      });
      const on = await send(csp, "POST", undefined, 204, true, {
        bindings: { APP_URL, KIT_ROUTE_EMBER_PAGES: "true" },
        omitOrigin: true,
        label: "Ember on, ops unset",
      });
      assert.deepEqual(on, off, "POST /csp-reports Ember cutover parity");
      for (const method of ["GET", "HEAD"]) {
        for (const [path, status] of [
          ["/version", 200],
          ["/up", 503],
        ]) {
          const bindings = { ...tagged.bindings, APP_URL };
          const off = await send(path, method, "true", status, false, {
            bindings: { ...bindings, KIT_ROUTE_EMBER_PAGES: "false" },
            label: "Ember off, ops on",
          });
          const on = await send(path, method, undefined, status, true, {
            bindings: { ...bindings, KIT_ROUTE_EMBER_PAGES: "true" },
            label: "Ember on, ops unset",
          });
          assert.deepEqual(on, off, `${method} ${path} Ember cutover parity`);
        }
      }
    }

    for (const [path, method, alias, encoded, aliasStatus] of [
      [csp, "POST", "/csp-reports/", "/%63sp-reports", 204],
      [alert, "POST", "/__probe/alert/", "/__probe/%61lert", 404],
      ["/up", "GET", "/up/", "/%75p", 503],
      ["/version", "GET", "/version/", "/%76ersion", 200],
    ]) {
      await pair(alias, method, 404, false);
      await pair(encoded, method, aliasStatus, false);
      await pair(`${path}/__data.json`, "GET", 404, false);
      await pair(path, method === "GET" ? "POST" : "HEAD", 404, false);
      await pair(path, method, 404, false, { headers: { host: "foreign.example.test" } });
    }
    await pair("/admin/ops-overrides", "POST", 405, false);

    let pulls = 0;
    const unread = () =>
      new ReadableStream(
        {
          pull(controller) {
            pulls++;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
    const cspCase = (label, body, rate, headers = {}) =>
      pair(
        csp,
        "POST",
        204,
        true,
        {
          label,
          body,
          bindings: { CSP_REPORT_SAMPLE_RATE: rate },
          headers: {
            origin: "https://foreign.example.test",
            "content-type": "application/csp-report",
            ...headers,
          },
        },
        stagingFlags,
      );
    await cspCase("sample at boundary", () => report, "0.5");
    assert.equal(counts.violations, 2);
    draw = 0.51;
    await cspCase("sample above boundary", () => report, "0.5");
    await cspCase("disabled sampling", () => report, "0");
    assert.equal(counts.violations, 2);
    await cspCase("malformed", () => "{", "1");
    await cspCase("declared oversize", unread, "0", { "content-length": "8193" });
    assert.equal(pulls, 0, "declared oversize reports leave the upload unread");
    let cancelled = 0;
    const stream = (chunk, close) =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(chunk));
          if (close) controller.close();
        },
        cancel() {
          cancelled++;
        },
      });
    await cspCase("streamed oversize", () => stream("x".repeat(8193), true), "1");
    await cspCase("body deadline", () => stream(report, false), "1");
    assert.equal(cancelled, 2, "each owner cancels the stalled body");

    const qa = { "x-two-qa-auth": token, "x-two-alert-probe": probeId };
    const over = () => stream("x".repeat(4097), true);
    const probe = (status, options = {}) =>
      pair(alert, "POST", status, true, options, stagingFlags);
    const absent = await probe(404, {
      label: "absent token",
      body: unread,
      omitOrigin: true,
      headers: { "sec-fetch-site": "same-origin" },
    });
    const wrong = await probe(404, {
      headers: { "x-two-qa-auth": "synthetic-wrong", "content-length": "4097" },
      body: unread,
    });
    assert.ok(absent === wrong, "QA refusal gives no token oracle");
    await probe(404, { headers: qa, bindings: { QA_AUTH_TOKEN: undefined }, body: unread });
    await send(alert, "POST", "TRUE", 404, false, { body: unread });
    for (const APP_URL of [
      "https://togetherweown.com",
      "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev",
    ]) {
      const options = { headers: qa, body: unread };
      const off = await send(alert, "POST", "true", 404, false, {
        ...options,
        bindings: { APP_URL, KIT_ROUTE_EMBER_PAGES: "false" },
      });
      const on = await send(alert, "POST", undefined, 404, true, {
        ...options,
        bindings: { APP_URL, KIT_ROUTE_EMBER_PAGES: "true" },
      });
      assert.deepEqual(on, off, "non-staging rejection with a valid fixture token");
    }
    await pair(
      alert,
      "POST",
      404,
      false,
      { headers: { ...qa, host: "foreign.example.test" }, body: unread },
      stagingFlags,
    );
    for (const accept of ["application/json", "text/html"])
      await probe(403, {
        headers: { ...qa, accept, origin: "https://foreign.example.test" },
        body: unread,
      });
    hits = 10;
    await probe(413, { headers: { ...qa, "content-length": "4097" }, body: unread });
    await probe(413, { headers: { ...qa, "content-length": "1" }, body: over });
    assert.equal(
      pulls,
      0,
      "host, origin, QA and declared-overflow refusals leave the upload unread",
    );
    assert.equal(reads, 0, "origin, QA and cap refusals precede the throttle");
    await probe(429, { headers: qa });
    assert.equal(reads, 2);
    hits = 0;
    await probe(400, { headers: { ...qa, "x-two-alert-probe": "invalid" } });
    await probe(503, { headers: qa, bindings: { INTERNAL_ACTION_QUEUE: undefined } });
    assert.equal(hits, 4, "only cap-admitted probes spend throttle budget");
    assert.equal(queued, 0, "all refusals precede queue sends");
    await probe(500, { headers: qa, bindings: { INTERNAL_ACTION_QUEUE: rejectingQueue } });
    assert.equal(rejected, 2, "each owner attempts exactly one queue send");
    assert.equal(queueErrors, 1, "the ordinary queue error uses the shared isolate mute");
    assert.equal(counts.alerts, 0, "a rejected send never emits a synthetic request alert");
    await probe(500, { headers: qa, body: () => stream("x".repeat(4096), true) });
    assert.equal(hits, 8);
    assert.equal(queued, 2, "each accepted probe sends one synthetic job");
    assert.deepEqual(counts, {
      violations: 2,
      malformed: 2,
      oversized: 4,
      failed: 0,
      alerts: 1,
      outbound: 0,
    });
    const voice = await verifyVoice({ send, pair, stream, unread, ip });
    assert.equal(pulls, 0, "voice admission refusals leave the upload unread");
    const fatal = new Request(`${STAGING_APP_URL}/__fixture/fatal-reference`);
    const error = new Error("synthetic fatal error");
    Object.defineProperty(error, "constructor", { value: { name: "synthetic-private-class" } });
    const metadata = { id: "12345678-1234-1234-1234-123456789abc" };
    const fatalId = requestReference(fatal);
    await assert.rejects(
      observeHttpRequest(fatal, metadata, async () => {
        throw error;
      }),
      error,
    );
    let alertId;
    observeHttpError(
      error,
      "synthetic-private-class",
      (result, label) => {
        assert.equal(result.worker_version_id, metadata.id);
        assert.equal(result.error_class, "Error");
        assert.equal(label, "Error");
        alertId = result.request_id;
      },
      fatal,
    );
    assert.equal(alertId, fatalId, "late error handler reuses the completion reference");
    const protectedFatal = await protectKitWorkerResponse(
      fatal,
      Response.json({ error: "synthetic_internal_error" }, { status: 500 }),
      bindings,
    );
    assert.equal(
      protectedFatal.headers.get("x-request-id"),
      fatalId,
      "fatal response reuses the reference",
    );
    assert.equal(
      (await protectedFatal.json()).request_id,
      fatalId,
      "JSON error carries the reference",
    );
    return { ...counts, queued, voice };
  } finally {
    console.warn = original.warn;
    console.error = original.error;
    console.log = original.log;
    globalThis.fetch = original.fetch;
    Math.random = original.random;
  }
}

async function verifyVoice({ send, pair, stream, unread, ip }) {
  const stagingFlags = [undefined, "false"];
  const memberId = "100000000000000121";
  const target = "100000000000000122";
  const source = "100000000000000123";
  const botOrigin = "https://two-bot-next-staging.5150.workers.dev";
  const sessionSecret = "fixture-only-staging-voice-session-key";
  const id = "12345678-1234-4321-8123-123456789abc";
  const sha = "a".repeat(40);
  let now = Date.now();
  let throttleReads = 0;
  let sessionReads = 0;
  let outbound = 0;
  let hits = 0;
  const store = createMemorySessionStore(() => now);
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: memberId,
    username: "synthetic-voice-fixture",
    avatar: null,
    member: true,
    moderator: false,
    expiresAt: new Date(now + 3600_000),
  });
  const cookie = (await signedCookieHeader(SESSION_COOKIE, token, sessionSecret)).split(";")[0];
  const sql = withThrottleTx(async (strings, bucket) => {
    if (strings.join("?").includes("SELECT count(*)")) {
      assert.equal(bucket, `staging-voice-move:${ip}`);
      throttleReads++;
      return [{ n: hits, wait: 30 }];
    }
    return [];
  });
  const bindings = {
    STAGING_VOICE_MOVE_ENABLED: "true",
    STAGING_VOICE_MOVE_MEMBER_ID: memberId,
    STAGING_VOICE_MOVE_CHANNEL_IDS: `${target},${source}`,
    BOT_ENDPOINT_URL: botOrigin,
    BOT_KEY_ID: "synthetic-key-id",
    BOT_SHARED_SECRET: "fixture-only-staging-voice-bot-key",
    CF_VERSION_METADATA: { id, tag: sha },
    SESSION_SECRET: sessionSecret,
    SESSION_STORE: {
      ...store,
      get: (hash) => {
        sessionReads++;
        return store.get(hash);
      },
    },
    THROTTLE_STORE: async () => sql,
  };
  const headers = { cookie, "content-type": "application/json" };
  const moveInput = { channel_id: target };
  const sessionInput = { discord_id: memberId, channel_ids: [target, source] };
  const receipt = {
    ok: true,
    request_id: "00000000000000000000000002",
    result: { outcome: "moved", from_channel_id: source },
  };
  let validReceipt = true;
  globalThis.fetch = async (url, init) => {
    outbound++;
    assert.equal(url, `${botOrigin}/internal/actions`);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    const botHeaders = new Headers(init.headers);
    assert.equal(botHeaders.has("cookie"), false);
    assert.equal(botHeaders.has("idempotency-key"), false);
    assert.deepEqual(JSON.parse(init.body), {
      action: "voice.move_member",
      discord_id: memberId,
      channel_id: target,
    });
    return Response.json(validReceipt ? receipt : { ...receipt, request_id: "invalid" });
  };

  const post = (path, status, options = {}, kit = true) =>
    pair(path, "POST", status, kit, options, stagingFlags);
  const notFound = { error: "not_found", request_id: requestId };
  for (const path of [move, session]) {
    await post(`${path}/`, 404, {}, false);
    await post(path.replace("voice", "%76oice"), 404, {}, false);
    await pair(`${path}/__data.json`, "GET", 404, false, {}, stagingFlags);
    await pair(path, "HEAD", 404, false, {}, stagingFlags);
    await post(path, 404, { body: unread, headers: { host: "foreign.example.test" } }, false);
    const dark = await post(path, 404, {
      body: unread,
      bindings: { ...bindings, STAGING_VOICE_MOVE_ENABLED: "false" },
    });
    assert.deepEqual(JSON.parse(dark), notFound);
    for (const APP_URL of [
      "https://togetherweown.com",
      "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev",
    ]) {
      const options = { body: unread, headers };
      const on = await send(path, "POST", "false", 404, true, {
        ...options,
        bindings: { ...bindings, APP_URL, KIT_ROUTE_EMBER_PAGES: "true" },
      });
      const off = await send(path, "POST", "true", 404, false, {
        ...options,
        bindings: { ...bindings, APP_URL, KIT_ROUTE_EMBER_PAGES: "false" },
      });
      assert.deepEqual(on, off);
      assert.deepEqual(JSON.parse(on.body), notFound);
    }
    for (const accept of ["application/json", "text/html", "text/html;q=0, */*;q=1"]) {
      const requestHeaders = { accept, "x-request-id": "untrusted-client-id" };
      const refused = await post(path, 403, {
        body: unread,
        headers: { ...requestHeaders, origin: "https://foreign.example.test" },
        bindings,
      });
      const missing = await post(path, 403, {
        body: unread,
        omitOrigin: true,
        headers: { ...requestHeaders, "sec-fetch-site": "same-origin" },
        bindings,
      });
      assert.equal(refused, missing, "explicit origin and missing origin negotiate alike");
      if (accept === "text/html") {
        assert.ok(refused.includes(requestId), "branded refusal carries the support reference");
      } else {
        assert.deepEqual(JSON.parse(refused), { error: "cross_origin", request_id: requestId });
      }
      assert.ok(!refused.includes("untrusted-client-id"));
    }
    await post(path, 413, {
      body: unread,
      headers: { ...headers, "content-length": "4097" },
      bindings,
    });
    for (const accept of ["application/json", "text/html"]) {
      await post(path, 413, {
        body: () => stream("x".repeat(4097), true),
        headers: { ...headers, "content-length": "1", accept },
        bindings,
      });
    }
  }
  const invalidRevision = await post(session, 404, {
    body: () => JSON.stringify(sessionInput),
    headers,
    bindings: { ...bindings, CF_VERSION_METADATA: { id: "invalid", tag: sha } },
  });
  assert.deepEqual(JSON.parse(invalidRevision), notFound);
  assert.deepEqual(
    { throttleReads, sessionReads, outbound },
    { throttleReads: 0, sessionReads: 0, outbound: 0 },
  );

  const attempt = (path, status, input, overrides = {}) =>
    post(path, status, {
      bindings,
      body: () => JSON.stringify(input),
      headers: { ...headers, ...overrides },
    });
  await attempt(move, 403, moveInput, { cookie: "" });
  await attempt(move, 400, { ...moveInput, discord_id: memberId });
  hits = 10;
  await attempt(move, 429, moveInput);
  hits = 0;
  await attempt(session, 403, { ...sessionInput, channel_ids: [source, target] });
  assert.deepEqual(
    { throttleReads, sessionReads, outbound },
    { throttleReads: 6, sessionReads: 0, outbound: 0 },
  );

  for (const flag of stagingFlags) {
    const response = await send(session, "POST", flag, 200, flag !== "false", {
      bindings,
      headers,
      body: () => JSON.stringify(sessionInput),
    });
    const { observed_at, ...proof } = JSON.parse(response.body);
    assert.equal(new Date(observed_at).toISOString(), observed_at);
    assert.deepEqual(proof, { matched: true, revision: { version_id: id, commit: sha } });
    assert.equal(
      response.headers.find(([name]) => name === "cache-control")[1],
      "no-store, private",
    );
  }
  assert.deepEqual(
    { throttleReads, sessionReads, outbound },
    { throttleReads: 6, sessionReads: 2, outbound: 0 },
  );
  const moved = await attempt(move, 200, moveInput);
  assert.deepEqual(JSON.parse(moved), receipt);
  validReceipt = false;
  const unconfirmed = await attempt(move, 502, moveInput);
  assert.deepEqual(JSON.parse(unconfirmed), { error: "bot_unavailable", request_id: requestId });
  now += SESSION_ROLE_RECHECK_SECONDS * 1000;
  await attempt(session, 403, sessionInput);
  assert.deepEqual(
    { throttleReads, sessionReads, outbound },
    { throttleReads: 10, sessionReads: 8, outbound: 4 },
  );
  return { throttleReads, sessionReads, outbound };
}

async function verifyPlannerEdge(inner, env, ctx) {
  const origin = "https://togetherweown.com";
  const id = "741254ea-5f71-4f20-9ee1-2682b847f2ab";
  const nextId = "49689f28-6db3-42b4-9ed8-f962ea79a571";
  let ray = 0;
  const send = async (kit, version, path = PLANNER_PATH, extraHeaders = {}) => {
    const active = {
      ...env,
      APP_URL: origin,
      CF_VERSION_METADATA: { id: version },
      KIT_ROUTE_STATIC: String(kit),
    };
    const requestId = `${(++ray).toString(16).padStart(16, "0")}-IAD`;
    const request = new Request(new URL(path, origin), {
      headers: { accept: "text/html", "cf-ray": requestId, ...extraHeaders },
    });
    const response = await withPlannerEdgeRequest(request, () =>
      withEnv(active, () => inner.fetch(request, active, ctx)),
    );
    const csp = response.headers.get("content-security-policy");
    const robots = response.headers.get("x-robots-tag");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-two-renderer"), kit ? "kit" : null);
    assert.equal(response.headers.get("x-request-id"), requestId);
    assert.equal(response.headers.get("set-cookie"), null);
    const cache = response.headers.get("x-two-planner-cache");
    const cacheControl = response.headers.get("cache-control");
    if (cache === "bypass") {
      assert.equal(cacheControl, "private, no-store");
    } else {
      assert.match(cacheControl ?? "", /^private, (no-store|max-age=300)$/);
    }
    assert.match(csp ?? "", /script-src 'self'/);
    const html = await response.text();
    assert.ok(html.includes(`rel="canonical" href="${origin}${PLANNER_PATH}"`));
    assert.ok(html.includes(`<form action="${PLANNER_PATH}" method="get"`));
    return { html, csp, robots, cache };
  };

  for (const kit of [false, true]) {
    const cold = await send(kit, id);
    assert.equal(cold.cache, "miss");
    let warm = await send(kit, id);
    // The Cache API write runs in waitUntil and can complete after the response body.
    for (let attempt = 0; warm.cache === "miss" && attempt < 4; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      warm = await send(kit, id);
    }
    assert.deepEqual(warm, { ...cold, cache: "hit" });
    for (const headers of [{ cookie: "fixture=value" }, { "sec-gpc": "1" }]) {
      assert.equal((await send(kit, id, PLANNER_PATH, headers)).cache, "bypass");
    }
    const dated = await send(kit, id, `${PLANNER_PATH}?date=2027-07-10&region=uk`);
    assert.equal(dated.cache, "bypass");
    assert.ok(dated.html.includes('value="2027-07-10"'));
    assert.equal((await send(kit, nextId)).cache, "miss");
  }
}

export function opsFixtureWorker(inner, probePath) {
  return {
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === probePath) {
        const ops = await verifyOps(inner, env, ctx);
        await verifyPlannerEdge(inner, env, ctx);
        return Response.json({ ...ops, plannerEdge: true });
      }
      return inner.fetch(request, env, ctx);
    },
  };
}
