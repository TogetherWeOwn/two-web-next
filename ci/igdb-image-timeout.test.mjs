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
      // Consume the cache branch while it is still subject to the upstream deadline.
      stored.set(key.url, new Response(await response.arrayBuffer(), response));
    },
  };
  return {
    attempts,
    stored,
    work,
    serve: (path = cover, method = "GET") =>
      serveIgdbImage(
        new Request(`https://fixture.invalid${path}`, { method }),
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
