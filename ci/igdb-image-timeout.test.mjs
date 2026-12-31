import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// Resolve the application's extensionless TypeScript imports for this standalone Node test.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".")) throw error;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});
const { serveIgdbImage } = await import("../src/games/igdb-image-proxy.ts");
hook.deregister();

const cover = "/igdb-images/t_cover_big/co1234.jpg";
const compact = "/igdb-images/t_cover_small_2x/co1234.jpg";
const imageHeaders = { "Content-Type": "image/jpeg" };

function fixture(t, ...replies) {
  const attempts = [];
  const stored = new Map();
  const cacheWrites = [];
  const work = [];
  t.mock.method(globalThis, "fetch", async (url, { method, redirect, signal }) => {
    const reply = replies[attempts.length];
    attempts.push({ url, method, redirect, signal });
    if (!reply) throw new Error("Unexpected synthetic upstream request");
    return reply(signal);
  });
  const cache = {
    async match(key) {
      return stored.get(key.url)?.clone();
    },
    async put(key, response) {
      cacheWrites.push(key.url);
      stored.set(key.url, new Response(await response.arrayBuffer(), response));
    },
  };
  return {
    attempts,
    stored,
    cacheWrites,
    work,
    serve: (path = cover, method = "GET", signal) =>
      serveIgdbImage(
        new Request(`https://fixture.invalid${path}`, { method, signal }),
        async () => cache,
        (task) => work.push(task),
      ),
  };
}

const stall = (signal) => delay(30_000, null, { signal });
const flush = () => new Promise(setImmediate);

function useSyntheticDeadline(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds, 8_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
    return controller.signal;
  });
}

test("recovers a stalled GET with a valid image, cancels the first attempt and caches the winner", async (t) => {
  const { attempts, stored, work, serve } = fixture(t, stall, async (signal) => {
    await delay(50, null, { signal });
    return new Response("recovered cover", { headers: imageHeaders });
  });
  const started = performance.now();
  const response = await serve();
  const elapsed = Math.round(performance.now() - started);
  t.diagnostic(
    `HTTP ${response.status} after ${elapsed} ms, ${attempts.length} upstream attempt(s)`,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=2592000, immutable");
  assert.equal(response.headers.get("Content-Type"), "image/jpeg");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(await response.text(), "recovered cover");
  await Promise.all(work);
  assert.equal(stored.size, 1);
  assert.equal(await (await serve()).text(), "recovered cover");
  assert.equal((await serve(cover, "HEAD")).body, null);
  assert.equal(attempts.length, 2);
  for (const { url, method, redirect } of attempts) {
    assert.equal(url, "https://images.igdb.com/igdb/image/upload/t_cover_big/co1234.jpg");
    assert.equal(method, "GET");
    assert.equal(redirect, "manual");
  }
  assert.equal(attempts[0].signal.aborted, true);
  assert.equal(attempts[1].signal.aborted, false);
});

test("keeps a slow valid first response when recovery returns invalid media", async (t) => {
  let discarded = false;
  const { attempts, work, serve } = fixture(
    t,
    async (signal) => {
      await delay(4_300, null, { signal });
      return new Response("original cover", { headers: imageHeaders });
    },
    () => {
      const body = new ReadableStream({
        cancel() {
          discarded = true;
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/html" } });
    },
  );
  const response = await serve();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "image/jpeg");
  assert.equal(await response.text(), "original cover");
  await Promise.all(work);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].signal.aborted, false);
  assert.equal(attempts[1].signal.aborted, true);
  assert.equal(discarded, true);
});

test("two stalled compact HEAD attempts share the original deadline and preserve the fallback", async (t) => {
  useSyntheticDeadline(t);
  const { attempts, stored, work, serve } = fixture(t, stall, stall);
  const pending = serve(compact, "HEAD");
  await flush();
  t.mock.timers.tick(3_999);
  await flush();
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts.length, 2);
  t.mock.timers.tick(3_999);
  await flush();
  assert.ok(attempts.every(({ signal }) => !signal.aborted));
  t.mock.timers.tick(1);
  const response = await pending;
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("Location"), cover);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.body, null);
  await Promise.all(work);
  assert.equal(attempts.length, 2);
  for (const { signal, method } of attempts) {
    assert.equal(method, "HEAD");
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason.name, "TimeoutError");
  }
  assert.equal(stored.size, 0);
});

test("a real upstream 404 on a large cover returns 404 with one attempt", async (t) => {
  const { attempts, stored, work, serve } = fixture(
    t,
    () => new Response("missing", { status: 404 }),
  );
  const response = await serve();
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Location"), null);
  assert.equal(response.body, null);
  await Promise.all(work);
  assert.equal(attempts.length, 1);
  assert.equal(stored.size, 0);
});

test("rejects prompt redirects, partial responses, wrong media and bodyless GETs without recovery", async (t) => {
  const invalid = [
    Response.redirect("https://fixture.invalid/other.jpg"),
    new Response("partial", { status: 206, headers: imageHeaders }),
    new Response("wrong format", { headers: { "Content-Type": "image/png" } }),
    new Response(null, { headers: imageHeaders }),
  ];
  const { attempts, stored, work, serve } = fixture(
    t,
    ...invalid.map((response) => () => response),
  );
  for (const _ of invalid) {
    const response = await serve();
    assert.equal(response.status, 502);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Location"), null);
  }
  await Promise.all(work);
  assert.equal(attempts.length, invalid.length);
  assert.equal(stored.size, 0);
});

test("an early upstream error after recovery starts still allows a usable recovery", async (t) => {
  const { attempts, work, serve } = fixture(
    t,
    async (signal) => {
      await delay(4_200, null, { signal });
      return new Response(null, { status: 503 });
    },
    async (signal) => {
      await delay(500, null, { signal });
      return new Response("recovered cover", { headers: imageHeaders });
    },
  );
  const response = await serve();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "recovered cover");
  await Promise.all(work);
  assert.equal(attempts.length, 2);
});

test("a late primary 404 cannot cancel an in-flight recovery that returns an image", async (t) => {
  useSyntheticDeadline(t);
  const primary = Promise.withResolvers();
  const recovery = Promise.withResolvers();
  const { attempts, work, serve } = fixture(
    t,
    () => primary.promise,
    () => recovery.promise,
  );
  const pending = serve();
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(attempts.length, 2);
  primary.resolve(new Response(null, { status: 404 }));
  await flush();
  assert.equal(attempts[1].signal.aborted, false);
  recovery.resolve(new Response("recovered cover", { headers: imageHeaders }));
  assert.equal(await (await pending).text(), "recovered cover");
  await Promise.all(work);
});

test("stalled requests get at most four concurrent recoveries and release their slots", async (t) => {
  useSyntheticDeadline(t);
  const { attempts, work, serve } = fixture(t, ...Array(11).fill(stall));
  const pending = Array.from({ length: 5 }, () => serve());
  await flush();
  assert.equal(attempts.length, 5);
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(attempts.length, 9);
  t.mock.timers.tick(4_000);
  assert.ok((await Promise.all(pending)).every(({ status }) => status === 502));

  const next = serve();
  await flush();
  assert.equal(attempts.length, 10);
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(attempts.length, 11);
  t.mock.timers.tick(4_000);
  assert.equal((await next).status, 502);
  await Promise.all(work);
});

test("recovery slots stay reserved while winning bodies stream and reopen on EOF", async (t) => {
  useSyntheticDeadline(t);
  const bodies = [];
  const streamImage = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          bodies.push(controller);
        },
      }),
      { headers: imageHeaders },
    );
  const { attempts, stored, work, serve } = fixture(
    t,
    ...Array(10).fill(stall),
    ...Array(4).fill(streamImage),
    () => new Response("later recovery", { headers: imageHeaders }),
  );
  const first = Array.from({ length: 4 }, () => serve());
  await flush();
  t.mock.timers.tick(1_000);
  const second = Array.from({ length: 4 }, () => serve());
  await flush();
  t.mock.timers.tick(500);
  const third = Array.from({ length: 2 }, () => serve());
  await flush();
  t.mock.timers.tick(2_500);
  const responses = await Promise.all(first);
  assert.equal(bodies.length, 4);
  assert.equal(attempts.length, 14);
  assert.equal(stored.size, 0);

  t.mock.timers.tick(1_000);
  await flush();
  const attemptsWhileStreaming = attempts.length;
  for (const [index, response] of responses.entries()) {
    bodies[index].enqueue(new TextEncoder().encode("streamed recovery"));
    bodies[index].close();
    assert.equal(await response.text(), "streamed recovery");
    if (index === 0) {
      await flush();
      t.mock.timers.tick(500);
      await flush();
    }
  }
  const attemptsAfterEof = attempts.length;
  t.mock.timers.tick(4_000);
  assert.ok((await Promise.all(second)).every(({ status }) => status === 502));
  assert.equal(await (await third[0]).text(), "later recovery");
  assert.equal((await third[1]).status, 502);
  await Promise.all(work);
  assert.equal(attemptsWhileStreaming, 14);
  assert.equal(attemptsAfterEof, 15);
});

test("caller cancellation aborts both attempts and frees recovery slots for later requests", async (t) => {
  useSyntheticDeadline(t);
  const { attempts, work, serve } = fixture(
    t,
    ...Array(12).fill(stall),
    ...Array.from(
      { length: 4 },
      () => () => new Response("fresh recovery", { headers: imageHeaders }),
    ),
  );
  const callers = Array.from({ length: 4 }, () => new AbortController());
  const cancelled = callers.map(({ signal }) => serve(cover, "GET", signal));
  await flush();
  t.mock.timers.tick(1_000);
  const fresh = Array.from({ length: 4 }, () => serve());
  await flush();
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(attempts.length, 12);
  for (const caller of callers) caller.abort();
  await flush();
  const abortedAttempts = attempts.filter(({ signal }) => signal.aborted).length;

  t.mock.timers.tick(1_000);
  await flush();
  const admittedAttempts = attempts.length;
  t.mock.timers.tick(4_000);
  assert.ok((await Promise.all(cancelled)).every(({ status }) => status === 502));
  assert.equal(abortedAttempts, 8);
  assert.equal(admittedAttempts, 16);
  for (const response of await Promise.all(fresh))
    assert.equal(await response.text(), "fresh recovery");
  await Promise.all(work);
});

test("caller cancellation after recovery headers cancels the upstream body and cache write", async (t) => {
  useSyntheticDeadline(t);
  const caller = new AbortController();
  const reason = new Error("caller disconnected");
  let upstream;
  let cancelledWith;
  const { attempts, stored, cacheWrites, work, serve } = fixture(
    t,
    stall,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            upstream = controller;
          },
          cancel(error) {
            cancelledWith = error;
          },
        }),
        { headers: imageHeaders },
      ),
  );
  t.mock.method(console, "warn", () => {});
  const pending = serve(cover, "GET", caller.signal);
  await flush();
  t.mock.timers.tick(4_000);
  const response = await pending;
  const reader = response.body.getReader();
  const bytes = new TextEncoder().encode("partial image");
  upstream.enqueue(bytes);
  assert.deepEqual(await reader.read(), { done: false, value: bytes });
  const refused = assert.rejects(reader.read(), { message: reason.message });
  caller.abort(reason);
  await refused;
  await Promise.all(work);
  assert.equal(cancelledWith, reason);
  assert.equal(attempts[1].signal.aborted, true);
  assert.equal(stored.size, 0);
  assert.equal(cacheWrites.length, 0);
});

test("streams images above the cache buffer limit without publishing a cache entry", async (t) => {
  const size = 2 * 1024 * 1024 + 1;
  const { cacheWrites, work, serve } = fixture(
    t,
    () => new Response(new Uint8Array(size), { headers: imageHeaders }),
  );
  const response = await serve();
  assert.equal((await response.arrayBuffer()).byteLength, size);
  await Promise.all(work);
  assert.equal(cacheWrites.length, 0);
});
