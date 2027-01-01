import assert from "node:assert/strict";
import { defaultTreeAdapter, parseFragment, serialize } from "parse5";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { serveIgdbImage } from "../src/games/igdb-image-proxy";
import { cachedIgdbCover, KIT_IGDB_IMAGE_ROUTE } from "../src/games/igdb-images";
import { observeHttpRequest } from "../src/http/request-observation";
import { dispatchHookRequest } from "../src/route-ownership";
import { catalogPayloads } from "./fixtures/catalog";
import { attr, elements } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const site = "https://togetherweown.com";
const cdn = "https://images.igdb.com/igdb/image/upload";
const cover = "/igdb-images/t_cover_big/co1234.jpg";
const cardCover = "/igdb-images/t_cover_small/co1234.jpg";
const retinaCardCover = "/igdb-images/t_cover_small_2x/co1234.jpg";

function fixture(serveImage = serveIgdbImage) {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const cache = {
    match: vi.fn<Cache["match"]>().mockResolvedValue(undefined),
    put: vi.fn<Cache["put"]>().mockResolvedValue(undefined),
  };
  const work: Promise<unknown>[] = [];
  const openCache = vi.fn(async () => cache);
  const serve = (request: Request) => serveImage(request, openCache, (task) => work.push(task));
  return { fetcher, cache, openCache, work, serve };
}

afterEach(() => vi.unstubAllGlobals());

it("accepts only fixed IGDB image URLs and canonical cache paths", async () => {
  expect(cachedIgdbCover(`${cdn}/t_cover_big/co1234.jpg`)).toBe(cover);
  for (const url of [
    `http://images.igdb.com/igdb/image/upload/t_cover_big/co1234.jpg`,
    `https://images.igdb.com.example/igdb/image/upload/t_cover_big/co1234.jpg`,
    `https://user@images.igdb.com/igdb/image/upload/t_cover_big/co1234.jpg`,
    `${cdn}/t_cover_big/co1234.jpg?download=1`,
    `${cdn}/t_cover_big/co1234.jpg\n`,
    `${cdn}/t_cover_small/co1234.jpg`,
    `${cdn}/t_screenshot_med/co1234.jpg`,
    cover,
    null,
  ]) {
    expect(cachedIgdbCover(url)).toBeNull();
  }

  const { serve, cache, fetcher } = fixture();
  for (const path of [
    `${cover}?url=https://example.com/image.jpg`,
    `${cover}/extra`,
    "/igdb-images/t_original/co1234.jpg",
    "/igdb-images/t_1080p/co1234.avif",
    "/igdb-images/t_cover_big/co1234.avif",
    "/igdb-images/t_cover_small/co1234.avif",
    "/igdb-images/t_cover_small_2x/co1234.avif",
    "/igdb-images/t_cover_big/co1234.svg",
    "/igdb-images/t_cover_big/co%2F1234.jpg",
    "/igdb-images/t_cover_big/%63o1234.jpg",
    "/igdb-images/t_cover_big/https://example.com/co1234.jpg",
    `/igdb-images/t_cover_big/${"a".repeat(33)}.jpg`,
    "/igdb-images/t_cover_small_3x/co1234.jpg",
    "/igdb-images/t_cover_small/co1234.svg",
    "/igdb-images/t_cover_small_2x/co%2F1234.jpg",
    `${retinaCardCover}?download=1`,
  ]) {
    const response = await serve(new Request(site + path));
    expect(response.status, path).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  expect((await serve(new Request(site + cover, { method: "POST" }))).status).toBe(404);
  expect(cache.match).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  ["t_cover_big", "jpg", "image/jpeg"],
  ["t_cover_small", "jpg", "image/jpeg"],
  ["t_cover_small_2x", "jpg", "image/jpeg"],
  ["t_screenshot_med", "webp", "image/webp"],
  ["t_screenshot_med", "avif", "image/avif"],
  ["t_logo_med", "avif", "image/avif"],
  ["t_logo_med", "jpg", "image/jpeg"],
  ["t_1080p", "png", "image/png"],
])(
  "caches %s %s at the edge for 30 days and reuses it for GET and HEAD",
  async (size, ext, type) => {
    const { serve, cache, fetcher, work } = fixture();
    const suffix = `/${size}/co1234.${ext}`;
    const url = `${site}/igdb-images${suffix}`;
    fetcher.mockResolvedValue(
      new Response("image bytes", {
        headers: { "Content-Type": type, "Cache-Control": "private", "Set-Cookie": "upstream=1" },
      }),
    );
    cache.put.mockImplementation(async (_key, image) => {
      const bytes = await image.arrayBuffer();
      cache.match.mockImplementation(async () => new Response(bytes, { headers: image.headers }));
    });

    const requestHeaders = { Cookie: "viewer=1", Range: "bytes=0-9" };
    const first = await serve(new Request(url, { headers: requestHeaders }));
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=2592000, immutable");
    expect(first.headers.get("Content-Type")).toBe(type);
    expect(first.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(first.headers.has("Set-Cookie")).toBe(false);
    expect(await first.text()).toBe("image bytes");
    await Promise.all(work);
    const [key, stored] = cache.put.mock.calls[0]!;
    expect(key).toMatchObject({ url, method: "GET" });
    expect(Array.from((key as Request).headers)).toEqual([]);
    expect(stored.headers.get("Cache-Control")).toBe(first.headers.get("Cache-Control"));
    expect(fetcher).toHaveBeenCalledWith(cdn + suffix, {
      method: "GET",
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });

    expect(await (await serve(new Request(url))).text()).toBe("image bytes");
    const head = await serve(new Request(url, { method: "HEAD" }));
    expect(head.body).toBeNull();
    expect(head.headers.get("Cache-Control")).toBe(first.headers.get("Cache-Control"));
    await Promise.all(work);
    expect(fetcher).toHaveBeenCalledOnce();
  },
);

it("returns a bodyless HEAD on a miss without storing it as a GET", async () => {
  const { serve, cache, fetcher } = fixture();
  fetcher.mockResolvedValue(new Response(null, { headers: { "Content-Type": "image/jpeg" } }));
  const response = await serve(new Request(site + cover, { method: "HEAD" }));
  expect(response.status).toBe(200);
  expect(response.body).toBeNull();
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=2592000, immutable");
  expect(fetcher).toHaveBeenCalledWith(`${cdn}/t_cover_big/co1234.jpg`, {
    method: "HEAD",
    redirect: "manual",
    signal: expect.any(AbortSignal),
  });
  expect(cache.put).not.toHaveBeenCalled();
});

async function timeoutFixture() {
  vi.resetModules();
  return fixture((await import("../src/games/igdb-image-proxy")).serveIgdbImage);
}

function mockImageTimeouts(fetcher: ReturnType<typeof fixture>["fetcher"], count: number) {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => timeout.mockRestore());
  for (let attempt = 0; attempt < count; attempt++) {
    const deadline = new AbortController();
    timeout.mockReturnValueOnce(deadline.signal);
    fetcher.mockImplementationOnce(async () => {
      deadline.abort(new DOMException("Synthetic IGDB deadline", "TimeoutError"));
      throw deadline.signal.reason;
    });
  }
  return timeout;
}

it.each([
  ["GET", cover, "image/jpeg"],
  ["HEAD", "/igdb-images/t_screenshot_med/co2345.webp", "image/webp"],
])("recovers %s %s after the first IGDB deadline", async (method, path, type) => {
  const { serve, cache, fetcher, work } = await timeoutFixture();
  const timeout = mockImageTimeouts(fetcher, 1);
  fetcher.mockResolvedValueOnce(
    new Response(method === "GET" ? "image bytes" : null, { headers: { "Content-Type": type } }),
  );
  const response = await serve(new Request(site + path, { method }));

  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe(type);
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=2592000, immutable");
  if (method === "GET") expect(await response.text()).toBe("image bytes");
  else expect(response.body).toBeNull();
  await Promise.all(work);
  expect(cache.put).toHaveBeenCalledTimes(method === "GET" ? 1 : 0);
  if (method === "GET") expect(await cache.put.mock.calls[0]?.[1].text()).toBe("image bytes");
  expect(timeout.mock.calls).toEqual([[8_000], [8_000]]);
  expect(fetcher.mock.calls).toEqual(
    timeout.mock.results.map(({ value: signal }) => [
      cdn + path.slice("/igdb-images".length),
      { method, redirect: "manual", signal },
    ]),
  );
  expect(timeout.mock.results[1]?.value.aborted).toBe(false);
});

it.each([
  [cover, 502, null, 2],
  [retinaCardCover, 307, cover, 1],
] as const)("bounds IGDB deadline handling for %s", async (path, status, location, attempts) => {
  const { serve, cache, fetcher } = await timeoutFixture();
  mockImageTimeouts(fetcher, attempts);

  const response = await serve(new Request(site + path));

  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Location")).toBe(location);
  expect(fetcher).toHaveBeenCalledTimes(attempts);
  expect(cache.put).not.toHaveBeenCalled();
});

it("limits concurrent IGDB timeout retries and recovers after the cooldown", async () => {
  const { serve, cache, fetcher, work } = await timeoutFixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  onTestFinished(() => clock.mockRestore());

  const paths = [
    cover,
    "/igdb-images/t_cover_big/co2345.jpg",
    "/igdb-images/t_cover_big/co3456.jpg",
  ];
  let finishRetry!: (response: Response) => void;
  const retry = new Promise<Response>((resolve) => {
    finishRetry = resolve;
  });
  const image = () => new Response("image bytes", { headers: { "Content-Type": "image/jpeg" } });
  mockImageTimeouts(fetcher, paths.length);
  fetcher.mockReturnValueOnce(retry);
  fetcher.mockImplementation(async () => image());

  const requests = paths.map((path) => serve(new Request(site + path)));
  const refused = await Promise.all(requests.slice(1));
  finishRetry(image());
  const recovered = await requests[0]!;
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(refused.map((response) => response.status)).toEqual([503, 503]);
  expect(refused.map((response) => response.headers.get("Cache-Control"))).toEqual([
    "no-store",
    "no-store",
  ]);
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toBe("image bytes");

  mockImageTimeouts(fetcher, 1);
  expect((await serve(new Request(site + paths[1]))).status).toBe(503);
  expect(fetcher).toHaveBeenCalledTimes(5);

  clock.mockReturnValue(11_000);
  mockImageTimeouts(fetcher, 1);
  const afterCooldown = await serve(new Request(site + paths[1]));
  expect(afterCooldown.status).toBe(200);
  expect(await afterCooldown.text()).toBe("image bytes");
  expect(fetcher).toHaveBeenCalledTimes(7);
  await Promise.all(work);
  expect(cache.put).toHaveBeenCalledTimes(2);
});

it("redirects unavailable compact covers to the large image without caching the redirect", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { serve, cache, fetcher } = fixture();
    const observe = (req: Request) => observeHttpRequest(req, undefined, () => serve(req));
    fetcher
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error("compact variant unavailable"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    for (const method of ["GET", "HEAD"]) {
      const response = await observe(new Request(site + retinaCardCover, { method }));
      expect(response.status).toBe(307);
      expect(response.headers.get("Location")).toBe(cover);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.body).toBeNull();
    }
    const large = await serve(new Request(site + cover));
    expect(large.status).toBe(404);
    expect(large.headers.has("Location")).toBe(false);
    expect(cache.put).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([line]) => JSON.parse(line).igdb_image.upstream.outcome)).toEqual([
      "not_found",
      "error",
    ]);
  } finally {
    log.mockRestore();
  }
});

it("refuses and never stores redirects, non-images, partial responses and origin failures", async () => {
  const { serve, cache, fetcher, work } = fixture();
  for (const [upstream, status] of [
    [Response.redirect("https://example.com/image.jpg"), 502],
    [new Response("<h1>Not an image</h1>", { headers: { "Content-Type": "text/html" } }), 502],
    [new Response("partial", { status: 206, headers: { "Content-Type": "image/jpeg" } }), 502],
    [new Response(null, { status: 404 }), 404],
  ] as const) {
    fetcher.mockResolvedValueOnce(upstream);
    const response = await serve(new Request(site + cover));
    expect(response.status).toBe(status);
  }
  fetcher.mockRejectedValueOnce(new Error("origin offline"));
  const response = await serve(new Request(site + cover));
  expect(response.status).toBe(502);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await Promise.all(work);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(cache.put).not.toHaveBeenCalled();
});

it("catches rejecting body.cancel calls on cached HEAD hits and unusable upstream bodies", async () => {
  let canceled = 0;
  const rejectingStream = () =>
    new ReadableStream({
      cancel() {
        canceled += 1;
        return Promise.reject(new Error("synthetic cancel failure"));
      },
    });
  const { serve, cache, fetcher, work } = fixture();
  cache.match.mockResolvedValueOnce(
    new Response(rejectingStream(), { headers: { "Content-Type": "image/jpeg" } }),
  );
  const head = await serve(new Request(site + cover, { method: "HEAD" }));
  expect(head.status).toBe(200);

  fetcher.mockResolvedValueOnce(
    new Response(rejectingStream(), { headers: { "Content-Type": "text/html" } }),
  );
  const badUpstream = await serve(new Request(site + cover));
  expect(badUpstream.status).toBe(502);

  await Promise.all(work);
  expect(canceled).toBe(2);
  expect(work).toHaveLength(2);
});

it("logs bounded IGDB cache and upstream outcomes on the existing Kit request event", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { serve, cache, openCache, fetcher, work } = fixture();
    openCache.mockImplementation(async () => {
      now += 1;
      return cache;
    });
    cache.match.mockImplementation(async () => {
      now += 2;
      return undefined;
    });
    fetcher.mockImplementation(async () => {
      now += 41;
      return new Response("cover", { headers: { "Content-Type": "image/jpeg" } });
    });
    const requestImage = (path: string, method = "GET") => {
      const url = new URL(path, site);
      const request = new Request(url, { method });
      const route = { id: KIT_IGDB_IMAGE_ROUTE.dynamic.id };
      return observeHttpRequest(request, undefined, () =>
        dispatchHookRequest(
          { url, request, route },
          {
            appUrl: site,
            resolve: () => serve(request),
            resolveUnmatched: async () => new Response(null, { status: 404 }),
            apiFamilies: [{ flag: "true", routes: [KIT_IGDB_IMAGE_ROUTE] }],
          },
        ),
      );
    };

    const first = await requestImage(cover);
    expect(await first.text()).toBe("cover");
    await Promise.all(work);
    cache.match.mockImplementationOnce(async () => {
      now += 4;
      return new Response("cached", { headers: { "Content-Type": "image/jpeg" } });
    });
    expect((await requestImage(cover, "HEAD")).status).toBe(200);
    fetcher.mockImplementationOnce(async () => {
      now += 60;
      throw new Error(`Failed to fetch ${cdn}${cover}`);
    });
    expect((await requestImage(cover)).status).toBe(502);
    fetcher.mockImplementationOnce(async () => {
      now += 18;
      return new Response(null, { status: 404 });
    });
    expect((await requestImage(cover)).status).toBe(404);
    expect((await requestImage(`${cover}?test=refused`)).status).toBe(404);
    await Promise.all(work);

    const [miss, hit, failure, missing, refused] = log.mock.calls.map(([line]) => {
      expect(line).not.toContain("co1234.jpg");
      expect(line).not.toContain("https://");
      expect(line).not.toContain("test=refused");
      const event = JSON.parse(line);
      expect(event).toMatchObject({ event: "http.request", route: KIT_IGDB_IMAGE_ROUTE.path });
      return event.igdb_image;
    });
    expect(log).toHaveBeenCalledTimes(5);
    expect(miss).toEqual({
      cache: { outcome: "miss", duration_ms: 3 },
      upstream: { outcome: "ok", duration_ms: 41 },
    });
    expect(hit).toEqual({ cache: { outcome: "hit", duration_ms: 5 } });
    expect(failure).toEqual({
      cache: { outcome: "miss", duration_ms: 3 },
      upstream: { outcome: "error", duration_ms: 60 },
    });
    expect(missing).toEqual({
      cache: { outcome: "miss", duration_ms: 3 },
      upstream: { outcome: "not_found", duration_ms: 18 },
    });
    expect(refused).toBeUndefined();
  } finally {
    clock.mockRestore();
    log.mockRestore();
  }
});

it("distinguishes IGDB Cache API failures from misses and preserves the existing fallback", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { serve, cache, openCache, fetcher } = fixture();
    const request = () => new Request(site + cover, { method: "HEAD" });
    const observe = (req: Request) => observeHttpRequest(req, undefined, () => serve(req));
    const error = new Error("Cache API failure");
    cache.match.mockRejectedValueOnce(error);
    fetcher.mockResolvedValueOnce(
      new Response(null, { headers: { "Content-Type": "image/jpeg" } }),
    );
    expect((await observe(request())).status).toBe(200);
    openCache.mockRejectedValueOnce(error);
    await expect(observe(request())).rejects.toBe(error);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.map(([line]) => JSON.parse(line).igdb_image)).toEqual([
      {
        cache: { outcome: "error", duration_ms: expect.any(Number) },
        upstream: { outcome: "ok", duration_ms: expect.any(Number) },
      },
      { cache: { outcome: "error", duration_ms: expect.any(Number) } },
    ]);
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

it.each([
  [cardCover, "GET"],
  [retinaCardCover, "HEAD"],
])("redirects a failed compact cover %s (%s) to the large variant", async (path, method) => {
  const { serve, cache, fetcher, work } = fixture();
  fetcher.mockResolvedValueOnce(Response.redirect("https://example.com/image.jpg"));
  fetcher.mockRejectedValueOnce(new Error("origin offline"));
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await serve(new Request(site + path, { method }));
    expect(response.status).toBe(307);
    expect(response.headers.get("Location")).toBe(cover);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.body).toBeNull();
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
  await Promise.all(work);
  expect(cache.put).not.toHaveBeenCalled();
});

it.each([cover, cardCover, retinaCardCover])(
  "serves %s through Kit without reading a session",
  async (path) => {
    const { serve, fetcher, work } = fixture();
    fetcher.mockResolvedValue(new Response("cover", { headers: { "Content-Type": "image/jpeg" } }));
    const url = new URL(path, site);
    const event = {
      url,
      request: new Request(url),
      route: { id: KIT_IGDB_IMAGE_ROUTE.dynamic.id },
    };
    const resolve = vi.fn(() => serve(event.request));
    const resolveUnmatched = vi.fn(async () => new Response(null, { status: 404 }));
    const sessionFor = vi.fn();
    const deps = { appUrl: site, resolve, resolveUnmatched, sessionFor };
    const response = await dispatchHookRequest(event, {
      ...deps,
      apiFamilies: [{ flag: "true", routes: [KIT_IGDB_IMAGE_ROUTE] }],
    });
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=2592000, immutable");
    await Promise.all(work);
    expect(resolveUnmatched).not.toHaveBeenCalled();
    expect(sessionFor).not.toHaveBeenCalled();
    expect((await dispatchHookRequest(event, deps)).status).toBe(404);
    expect(resolve).toHaveBeenCalledOnce();
  },
);

const [game, deals] = catalogPayloads;
const credit = /<a href="https:\/\/www\.igdb\.com"[^>]*>Game data by IGDB\.com<\/a>/g;
const gameLink =
  /<a href="https:\/\/www\.igdb\.com\/games\/example-game--1"[^>]*>View on IGDB\.com<\/a>/;

it("offers a compact Games cover and keeps its large fallback and coverless card", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
  try {
    const html = renderPage({
      page: 1,
      sorts: [],
      games: [
        game.expected,
        { ...game.expected, slug: "coverless-game", name: "Coverless Game", coverUrl: null },
      ],
    });
    expect(html.match(/<picture>/g)).toHaveLength(1);
    expect(html).toContain(
      '<source media="(max-width: 448px) and (max-width: 28rem) and (max-resolution: 1dppx)"',
    );
    expect(html).toContain(`srcset="${retinaCardCover}"`);
    expect(html).toContain(
      `src="${cover}" alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer"`,
    );
    expect(html).toMatch(/<div class="cover [^"]+" aria-hidden="true"><\/div>/);
    expect(html).toContain('href="/games/example-game">Example Game</a>');
    expect(html).toContain('href="/games/coverless-game">Coverless Game</a>');
  } finally {
    cleanup();
  }
});

it.each([
  ["games", { page: 1, sorts: [], games: [game.expected] }, game.expected.coverUrl],
  ["games/[slug]", game.expected, game.expected.coverUrl],
  ["games/[slug]", { ...game.expected, igdbUrl: undefined }, game.expected.coverUrl],
  ["games/[slug]", { ...game.expected, coverUrl: null }, null],
  ["deals", deals.expected, cardCover],
  ["deals", { ...deals.expected, deals: [{ ...deals.expected.deals[0], coverUrl: null }] }, null],
  ["deals", { ...deals.expected, deals: [] }, null],
  ["deals", { directory: { games: [game.expected], page: 1, hasNext: false } }, null],
] as const)("renders server-side IGDB links and images on %s", async (path, data, cover) => {
  const { renderPage, cleanup } = await createKitSsrRenderer(`web/src/routes/${path}/+page.svelte`);
  try {
    const html = renderPage({ ...data, canonical: "https://example.test/games", jsonLd: "{}" });
    const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? "";
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
    const isDetail = path === "games/[slug]";
    expect(html).not.toContain('href="/schedule-theme.css"');
    expect(footer.match(credit)).toHaveLength(1);
    expect(main.match(credit) ?? []).toHaveLength(isDetail ? 0 : 1);
    const fragment = parseFragment(main);
    const last = fragment.childNodes.filter(defaultTreeAdapter.isElementNode).at(-1);
    if (!isDetail) expect(last && serialize(last)).toMatch(credit);
    if (isDetail && "igdbUrl" in data && data.igdbUrl) expect(main).toMatch(gameLink);
    else expect(main).not.toContain("View on IGDB.com");
    if (cover) expect(html).toContain(`src="${cover}"`);
    if (isDetail) {
      const picture = elements(fragment).find((el) =>
        attr(el, "class")?.split(" ").includes("game-cover"),
      );
      if (cover) {
        expect(picture?.tagName).toBe("picture");
        const [source, image] = picture?.childNodes.filter(defaultTreeAdapter.isElementNode) ?? [];
        assert.ok(source && image, "Expected a compact source and a fallback image");
        expect(source.tagName).toBe("source");
        expect(attr(source, "media")).toBe(
          "(max-width: 528px) and (max-width: calc(100vw + 90px - 5rem)) and (max-resolution: 2dppx)",
        );
        expect(attr(source, "srcset")).toBe(`${cardCover} 1x, ${retinaCardCover} 2x`);
        expect(image.tagName).toBe("img");
        expect(attr(image, "src")).toBe(cover);
        expect(attr(image, "alt")).toBe("");
        expect(attr(image, "loading")).toBeUndefined();
        expect(attr(image, "fetchpriority")).toBe("high");
        expect(attr(image, "referrerpolicy")).toBe("no-referrer");
        expect([attr(image, "width"), attr(image, "height")]).toEqual(["264", "374"]);
      } else {
        expect(picture).toBeUndefined();
      }
    }
    if (path === "deals") {
      expect(main).not.toContain('src="/igdb-images/t_cover_big/');
      if (cover) {
        expect(main).toContain(`srcset="${cardCover} 1x, ${retinaCardCover} 2x"`);
        expect(main).toMatch(/width="264" height="374" loading="lazy"/);
      } else {
        expect(main).not.toContain("/igdb-images/");
      }
    }
    expect(html).not.toContain("images.igdb.com");
  } finally {
    cleanup();
  }
});

it("renders shareable free-filter links, sponsored disclosure and a clear empty state on Deals", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/deals/+page.svelte");
  const data = {
    ...deals.expected,
    deals: [{ ...deals.expected.deals[0], price: "USD 0.00", amount: 0 }],
    canonical: `${site}/deals?store=humble`,
    jsonLd: null,
    freeOnly: true,
    store: "Humble Bundle",
    storeSlug: "humble",
  };
  try {
    const html = renderPage(data);
    expect(html).toMatch(/<search[^>]* aria-label="Deals by price"/);
    expect(html).toMatch(
      /href="\/deals\?store=humble&amp;price=free" aria-current="true"[^>]*>Free only/,
    );
    expect(html).toMatch(/href="\/deals\?price=free"[^>]*>All game deals/);
    expect(html).toMatch(/href="\/deals\?store=steam&amp;price=free"[^>]*>Steam deals/);
    expect(html).toContain('rel="sponsored nofollow noreferrer noopener"');
    expect(html).toContain("Some links on this page are affiliate links.");
    expect(html.indexOf("Some links on this page are affiliate links.")).toBeLessThan(
      html.indexOf('rel="sponsored nofollow noreferrer noopener"'),
    );
    expect(html).not.toContain('href="/schedule-theme.css"');
    expect(html).not.toContain('data-testid="catalog-jsonld"');

    const empty = renderPage({ ...data, deals: [], hasAffiliateLinks: false });
    expect(empty).toContain("There are no verified free Humble Bundle offers right now.");
    expect(empty).toMatch(/href="\/deals\?store=humble"[^>]*>Show all prices/);
    expect(empty).not.toContain("Some links on this page are affiliate links.");

    const low = renderPage({ ...data, freeOnly: false, lowOnly: true });
    expect(low).toMatch(
      /href="\/deals\?store=humble&amp;price=low" aria-current="true"[^>]*>At recorded low/,
    );
    expect(low).toMatch(/href="\/deals\?store=humble"[^>]*>All prices/);
    expect(low).toMatch(/href="\/deals\?store=steam&amp;price=low"[^>]*>Steam deals/);
    expect(low).not.toContain('data-testid="catalog-jsonld"');
    const lowEmpty = renderPage({ ...data, freeOnly: false, lowOnly: true, deals: [] });
    expect(lowEmpty).toContain(
      "There are no verified recorded-low Humble Bundle offers right now.",
    );
    expect(lowEmpty).toMatch(/href="\/deals\?store=humble"[^>]*>Show all prices/);
  } finally {
    cleanup();
  }
});
