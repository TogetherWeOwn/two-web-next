import assert from "node:assert/strict";
import { defaultTreeAdapter, parseFragment, serialize } from "parse5";
import { afterEach, expect, it, vi } from "vitest";
import { cachedIgdbCover, KIT_IGDB_IMAGE_ROUTE, serveIgdbImage } from "../src/games/igdb-images";
import { dispatchHookRequest } from "../src/route-ownership";
import { catalogPayloads } from "./fixtures/catalog";
import { attr, elements } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const site = "https://togetherweown.com";
const cdn = "https://images.igdb.com/igdb/image/upload";
const cover = "/igdb-images/t_cover_big/co1234.jpg";
const cardCover = "/igdb-images/t_cover_small/co1234.jpg";
const retinaCardCover = "/igdb-images/t_cover_small_2x/co1234.jpg";

function fixture() {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const cache = {
    match: vi.fn<Cache["match"]>().mockResolvedValue(undefined),
    put: vi.fn<Cache["put"]>().mockResolvedValue(undefined),
  };
  const work: Promise<unknown>[] = [];
  const serve = (request: Request) => serveIgdbImage(request, cache, (task) => work.push(task));
  return { fetcher, cache, work, serve };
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

it("redirects unavailable compact covers to the large image without caching the redirect", async () => {
  const { serve, cache, fetcher } = fixture();
  fetcher
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockRejectedValueOnce(new Error("compact variant unavailable"))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));

  for (const method of ["GET", "HEAD"]) {
    const response = await serve(new Request(site + retinaCardCover, { method }));
    expect(response.status).toBe(307);
    expect(response.headers.get("Location")).toBe(cover);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.body).toBeNull();
  }
  const large = await serve(new Request(site + cover));
  expect(large.status).toBe(404);
  expect(large.headers.has("Location")).toBe(false);
  expect(cache.put).not.toHaveBeenCalled();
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
  expect(cache.put).not.toHaveBeenCalled();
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
    const honoFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const sessionFor = vi.fn();
    const deps = { appUrl: site, resolve, honoFetch, sessionFor };
    const response = await dispatchHookRequest(event, {
      ...deps,
      apiFamilies: [{ flag: "true", routes: [KIT_IGDB_IMAGE_ROUTE] }],
    });
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=2592000, immutable");
    await Promise.all(work);
    expect(honoFetch).not.toHaveBeenCalled();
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
    expect(html.includes('href="/schedule-theme.css"')).toBe(
      path === "games/[slug]" || (path === "deals" && "directory" in data && !!data.directory),
    );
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
  } finally {
    cleanup();
  }
});
