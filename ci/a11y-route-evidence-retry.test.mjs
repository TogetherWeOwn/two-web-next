import assert from "node:assert/strict";
import { test } from "node:test";
import { createRouteEvidenceRequest } from "./route-evidence-github.mjs";

const REFUSAL = "route evidence refused: GitHub metadata unavailable";
const PATH = "/actions/runs/12/attempts/2";
const URL = `https://api.github.com/repos/owner/repo${PATH}`;
const ok = (value = { id: 12 }) => new Response(JSON.stringify(value));

// Each step is a response, an Error to throw, or a function of the fetch options.
function client(steps) {
  const calls = [];
  const warnings = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const step = steps[calls.length - 1];
    assert.ok(step !== undefined, `unexpected extra attempt ${calls.length}`);
    if (typeof step === "function") return step(options);
    if (step instanceof Error) throw step;
    return step;
  };
  const request = createRouteEvidenceRequest("owner/repo", "test-token", fetchImpl, (line) =>
    warnings.push(line),
  );
  return { request, calls, warnings };
}

const stall = (options) =>
  new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const transportError = (cause = "other side closed") =>
  new TypeError("fetch failed", { cause: new Error(cause) });

test("a timer abort is retried once under a fresh 10 s timer and then succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { request, calls, warnings } = client([stall, () => ok({ id: 12, run_attempt: 2 })]);
  const result = request(PATH);
  await flush();
  t.mock.timers.tick(9_999);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(calls[0].options.signal.aborted, true);
  assert.deepEqual(await result, { id: 12, run_attempt: 2 });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1].options.signal, calls[0].options.signal);
  assert.equal(calls[1].options.signal.aborted, false);
  assert.equal(calls[1].url, URL);
  assert.deepEqual(calls[1].options.headers, calls[0].options.headers);
  assert.equal(calls[1].options.redirect, "error");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^::warning[ :].*timeout/);
  assert.match(warnings[0], /attempt 1 of 2/);
});

test("two timeouts fail closed with the unchanged message and exactly two attempts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { request, calls, warnings } = client([stall, stall]);
  const rejection = assert.rejects(request(PATH), { message: REFUSAL });
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.signal.aborted, false);
  t.mock.timers.tick(10_000);
  await rejection;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /timeout.*retrying once/);
  assert.match(warnings[1], /timeout/);
  assert.doesNotMatch(warnings[1], /retrying/);
});

test("a stalled body that times out is retried like a stalled header", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalledBody = (options) =>
    new Response(
      new ReadableStream({
        start(controller) {
          options.signal.addEventListener("abort", () => controller.error(new Error("aborted")), {
            once: true,
          });
        },
      }),
    );
  const { request, calls } = client([stalledBody, () => ok()]);
  const result = request(PATH);
  await flush();
  t.mock.timers.tick(10_000);
  assert.deepEqual(await result, { id: 12 });
  assert.equal(calls.length, 2);
});

for (const status of [500, 503, 429]) {
  test(`HTTP ${status} is retried once and then succeeds`, async () => {
    const { request, calls, warnings } = client([
      new Response("transient", { status }),
      ok({ id: 12 }),
    ]);
    assert.deepEqual(await request(PATH), { id: 12 });
    assert.equal(calls.length, 2);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`HTTP ${status}`));
    assert.ok(warnings[0].includes(PATH));
  });
}

test("a persistent 503 gives up after the second attempt", async () => {
  const { request, calls, warnings } = client([
    new Response("one", { status: 503 }),
    new Response("two", { status: 503 }),
  ]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(warnings.length, 2);
});

for (const status of [401, 403, 404, 302]) {
  test(`HTTP ${status} is never retried`, async () => {
    const { request, calls, warnings } = client([new Response("no", { status })]);
    await assert.rejects(request(PATH), { message: REFUSAL });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.signal.aborted, true);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`HTTP ${status}`));
    assert.doesNotMatch(warnings[0], /retrying/);
  });
}

test("a response without a numeric status is never retried", async () => {
  const { request, calls, warnings } = client([{ ok: false, body: { secret: "test-token" } }]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(calls.length, 1);
  assert.match(warnings[0], /HTTP error/);
  assert.doesNotMatch(warnings[0], /test-token/);
});

test("a network failure is retried once and then succeeds", async () => {
  const { request, calls, warnings } = client([transportError(), ok()]);
  assert.deepEqual(await request(PATH), { id: 12 });
  assert.equal(calls.length, 2);
  assert.match(warnings[0], /transport/);
});

test("two network failures fail closed after two attempts", async () => {
  const { request, calls } = client([transportError(), transportError()]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(calls.length, 2);
});

test("a mid-body network failure is retried once", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError("terminated", { cause: new Error("other side closed") }));
        },
      }),
    );
  const { request, calls } = client([broken, () => ok()]);
  assert.deepEqual(await request(PATH), { id: 12 });
  assert.equal(calls.length, 2);
});

test("a redirect refusal is never retried", async () => {
  const { request, calls, warnings } = client([transportError("unexpected redirect")]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(calls.length, 1);
  assert.match(warnings[0], /redirect/);
});

test("an unclassified thrown error is never retried and is not echoed", async () => {
  const { request, calls, warnings } = client([new Error("test-token untrusted detail")]);
  await assert.rejects(request(PATH), (error) => {
    assert.equal(error.message, REFUSAL);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /test-token|untrusted/);
});

for (const [name, response] of [
  ["malformed JSON", () => new Response("not json")],
  ["an empty body", () => new Response("")],
  ["an oversized body", () => new Response(JSON.stringify({ padding: "x".repeat(1024 * 1024) }))],
  ["invalid UTF-8", () => new Response(new Uint8Array([255]))],
  ["a missing body", () => ({ ok: true, status: 200, body: null })],
]) {
  test(`${name} is never retried`, async () => {
    const { request, calls, warnings } = client([response()]);
    await assert.rejects(request(PATH), { message: REFUSAL });
    assert.equal(calls.length, 1);
    assert.match(warnings[0], /invalid response/);
    assert.doesNotMatch(warnings[0], /retrying/);
  });
}

test("path allowlist and configuration failures never reach the network", async () => {
  const { request, calls } = client([ok()]);
  for (const path of ["https://example.com/", "/pulls/1?x=1", "/user", 7, undefined])
    await assert.rejects(request(path), /invalid GitHub metadata path/);
  assert.equal(calls.length, 0);
  assert.throws(
    () => createRouteEvidenceRequest("owner/repo/other", "token"),
    /invalid GitHub configuration/,
  );
});

test("warnings name the failure class only and never leak the token or response body", async () => {
  const { request, warnings } = client([
    new Response("test-token leaked", { status: 503 }),
    new Response("test-token leaked", { status: 403 }),
  ]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(warnings.length, 2);
  for (const line of warnings) {
    assert.doesNotMatch(line, /test-token|leaked|Bearer/);
    assert.match(line, /^::warning[ :]/);
    assert.doesNotMatch(line, /\n/);
  }
});

test("a failing diagnostics sink does not change the retry or the refusal", async () => {
  const calls = [];
  const request = createRouteEvidenceRequest(
    "owner/repo",
    "test-token",
    async () => {
      calls.push(1);
      return calls.length === 1 ? new Response("x", { status: 503 }) : ok();
    },
    () => {
      throw new Error("EPIPE");
    },
  );
  assert.deepEqual(await request(PATH), { id: 12 });
  assert.equal(calls.length, 2);
  const failing = createRouteEvidenceRequest(
    "owner/repo",
    "test-token",
    async () => new Response("x", { status: 403 }),
    () => {
      throw new Error("EPIPE");
    },
  );
  await assert.rejects(failing(PATH), { message: REFUSAL });
});

test("a fetch that resolves to a non-response keeps the fixed refusal and is not retried", async () => {
  for (const resolved of [undefined, null]) {
    const { request, calls, warnings } = client([
      resolved === undefined ? () => undefined : () => null,
    ]);
    await assert.rejects(request(PATH), { message: REFUSAL });
    assert.equal(calls.length, 1);
    assert.match(warnings[0], /invalid response/);
  }
});

test("a TypeError without a network cause is never retried", async () => {
  const { request, calls } = client([new TypeError("Invalid header value")]);
  await assert.rejects(request(PATH), { message: REFUSAL });
  assert.equal(calls.length, 1);
});
