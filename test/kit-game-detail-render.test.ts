import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parse } from "parse5";
import { expect, it } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { gdaRankCredit } from "./fixtures/gda-rank";
import { cachedGame } from "./fixtures/igdb";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

it("renders the official Steam link only in the empty store offers state", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game, deal] = catalogPayloads;
    const steamFallbackUrl = "https://store.steampowered.com/app/620/";
    const page = (overrides: Record<string, unknown> = {}) =>
      renderPage({
        ...game.expected,
        canonical: `https://example.test${game.path}`,
        jsonLd: "{}",
        dealsEnabled: true,
        steamFallbackUrl,
        ...overrides,
      });
    const empty = page();
    expect(empty).toContain("There are no verified offers for this game right now.");
    expect(empty).toContain(
      `<a href="${steamFallbackUrl}" rel="noreferrer">Example Game on Steam</a>`,
    );

    const unmapped = page({ steamFallbackUrl: undefined });
    expect(unmapped).toContain("There are no verified offers for this game right now.");
    expect(unmapped).not.toContain(steamFallbackUrl);

    const offered = page({ deals: deal.expected.deals });
    expect(offered).toContain("Humble Bundle");
    expect(offered).not.toContain("There are no verified offers");
    expect(offered).not.toContain(steamFallbackUrl);
    expect(page({ dealsEnabled: false })).not.toContain(steamFallbackUrl);
  } finally {
    cleanup();
  }
});

it("renders cached IGDB game details and time-to-beat submissions", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const html = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      catalogTitle: "Published & Catalog Game",
      jsonLd: "{}",
      details: {
        ...cachedGame.details,
        screenshots: [
          { image_id: "sc1234", width: 1920, height: 1080 },
          { image_id: "scwide", width: 3840, height: 1200 },
        ],
        artworks: [
          { image_id: "ar1234", width: 1024, height: 768 },
          { image_id: "arsmall", width: 200, height: 200 },
        ],
        timeToBeat: { ...cachedGame.details.timeToBeat, main: 5_400 },
      },
    });
    expect(html).toContain("Time to beat");
    const metadata = elements(parse(html)).filter((element) => element.tagName === "meta");
    const image = "https://example.test/games/example-game/share.png";
    for (const [attribute, name, content] of [
      ["property", "og:image", image],
      ["name", "twitter:image", image],
      ["property", "og:image:alt", "Published & Catalog Game on Together We Own"],
      ["name", "twitter:image:alt", "Published & Catalog Game on Together We Own"],
    ] as const) {
      expect(
        metadata
          .filter((meta) => attr(meta, attribute) === name)
          .map((meta) => attr(meta, "content")),
      ).toEqual([content]);
    }
    expect(html).toContain("1.5 hours");
    expect(html).toContain("10 IGDB submissions");
    expect(html).toContain("Fantasy Violence");
    expect(html).toContain("Deluxe Edition");
    expect(html).toContain("https://game.example/");
    expect(html).toContain("Game data by IGDB.com");
    expect(html).toContain("View on IGDB.com");
    const galleryLinks = elements(parse(html)).filter(
      (element) => element.tagName === "a" && attr(element, "href")?.startsWith("/igdb-images/"),
    );
    const thumbnails = [
      ["sc1234", "screenshot 1", 284],
      ["scwide", "screenshot 2", null],
      ["ar1234", "artwork 1", 213],
      ["arsmall", "artwork 2", null],
    ] as const;
    expect(galleryLinks).toHaveLength(thumbnails.length);
    for (const [index, [id, label, compactWidth]] of thumbnails.entries()) {
      const link = galleryLinks[index]!;
      const children = elements(link);
      const source = children.find((element) => element.tagName === "source")!;
      const image = children.find((element) => element.tagName === "img")!;
      const medium = `/igdb-images/t_screenshot_med/${id}`;
      const compact = `/igdb-images/t_logo_med/${id}`;
      expect(attr(link, "href")).toBe(`/igdb-images/t_1080p/${id}.jpg`);
      expect(attr(source, "type")).toBe("image/avif");
      expect(attr(source, "srcset")).toBe(
        compactWidth ? `${compact}.avif ${compactWidth}w, ${medium}.avif 555w` : `${medium}.avif`,
      );
      expect(attr(image, "src")).toBe(`${medium}.jpg`);
      expect(attr(image, "srcset")).toBe(
        compactWidth ? `${compact}.jpg ${compactWidth}w, ${medium}.jpg 555w` : undefined,
      );
      const sizes = attr(source, "sizes");
      expect(attr(image, "sizes")).toBe(sizes);
      if (compactWidth) expect(sizes).toContain("(max-width: 46rem) calc(100vw - 2.5rem)");
      else expect(sizes).toBeUndefined();
      expect(attr(image, "alt")).toBe(`Example Game ${label}`);
      expect(attr(image, "width")).toBe("555");
      expect(attr(image, "height")).toBe("312");
      expect(attr(image, "loading")).toBe("lazy");
    }
  } finally {
    cleanup();
  }
});

it("renders the review section with the member's own review and report controls", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const review = { id: "r1", rating: 5, body: "Great", createdAt: "2026-11-20T00:00:00Z" };
    const own = { id: "r2", rating: 4, body: "Mine <b>", status: "pending" };
    const page = (writer: boolean, mine = writer ? own : null) =>
      renderPage({
        ...game.expected,
        canonical: `https://example.test${game.path}`,
        jsonLd: "{}",
        reviewNotice: "Review saved.",
        reviews: {
          score: { average: 4.5, count: 3 },
          reviews: [review],
          writer,
          own: mine,
        },
      });
    const html = page(true);
    for (const part of [
      "4.5 out of 5 from 3 member reviews",
      '<p role="status" class="review-notice svelte-',
      "Review saved.</p>",
      '<input type="checkbox" name="consent" value="yes" required=""',
      "on this game page and at the game's public review address (/game-reviews/example-game).",
      ...["save", "delete", "report"].map(
        (a) => `<input type="hidden" name="action" value="${a}"/>`,
      ),
      'value="4" required="" checked=""',
      "Mine &lt;b>",
      "Waiting for a moderator",
      'role="img" aria-label="5 out of 5"',
      'name="review" value="r1"',
      "Delete permanently",
    ])
      expect(html).toContain(part);
    const reason = elements(parse(html)).find(
      (el) => el.tagName === "select" && attr(el, "id") === "reason-r1",
    );
    if (!reason) throw new Error("no review report reason rendered");
    expect(attr(reason, "name")).toBe("reason");
    expect(attr(reason, "required")).toBeDefined();
    const firstOption = elements(reason).find((el) => el.tagName === "option");
    if (!firstOption) throw new Error("no review report reason option rendered");
    expect(attr(firstOption, "value")).toBe("");
    expect(textOf(firstOption)).toBe("Choose a reason");
    const posts = html.match(/<form method="post" action="\/game-reviews\/example-game\/form"/g);
    expect([posts?.length, html.match(/<form/g)?.length]).toEqual([3, 3]);
    const first = page(true, null);
    expect(first).toContain("Publish review");
    expect(first).not.toContain("Delete permanently");
    const guest = page(false);
    expect(guest).toContain("Sign in as a server member to rate this game.");
    expect(guest).not.toMatch(/<form|Mine/);
  } finally {
    cleanup();
  }
});

it("renders each Global rank snapshot in UTC with its attribution and preserves Community tiers", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const steamChart = "https://store.steampowered.com/charts/mostplayed";
    const steamApi =
      "https://partner.steamgames.com/doc/webapi/ISteamUserStats#GetNumberOfCurrentPlayers";
    const steamChartAt = "2026-12-01T22:15:00.000Z";
    const steamPeakAt = "2026-12-02T00:05:00.000Z";
    const igdbAt = "2026-12-02T01:40:00.000Z";
    const html = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      jsonLd: "{}",
      community: {},
      ranks: {
        global: [
          {
            key: "rank_steam_most_played",
            label: "Steam Most Played",
            rank: 1234,
            source: "Steam Charts",
            url: steamChart,
            observedAt: steamChartAt,
          },
          {
            key: "rank_steam_peak_players",
            label: "Peak Steam players in the last 24 hours, among our games",
            rank: 7,
            source: "Steam Web API",
            url: steamApi,
            observedAt: steamPeakAt,
            sortHref: "/games?sort=most-played",
          },
          {
            key: "rank_igdb_popularity",
            label: "IGDB visit popularity, among our games",
            rank: 11,
            source: "IGDB",
            url: "https://www.igdb.com/",
            observedAt: igdbAt,
          },
        ],
        community: [
          {
            key: "rank_community_most_wanted",
            label: "Most wanted",
            source: "Together We Own wishlists",
            tier: 250,
            sortHref: "/games?sort=most-wanted",
          },
          {
            key: "rank_community_trending",
            label: "Trending in the community",
            source: "Together We Own wishlists added in the last 7 days",
            tier: 500,
          },
        ],
      },
    });
    expect(html).toContain('id="game-worldwide"');
    expect(html).toContain("#1,234");
    expect(html).toContain(`<a href="${steamChart}" rel="noreferrer">Steam Charts</a>`);
    expect(html).toContain(`<a href="${steamApi}" rel="noreferrer">Steam Web API</a>`);
    expect(html).toContain('<a href="https://www.igdb.com/" rel="noreferrer">IGDB</a>');
    expect(html).toContain("Community ranks");
    expect(html).toContain("Top 250 · Together We Own wishlists");
    expect(html).toContain("Top 500 · Together We Own wishlists added in the last 7 days");
    const page = elements(parse(html));
    const global = page.find((el) => attr(el, "aria-labelledby") === "game-worldwide");
    if (!global) throw new Error("no Global ranks rendered");
    const rankList = elements(global).find((el) => el.tagName === "dl");
    if (!rankList) throw new Error("no Global rank list rendered");
    const rankDates = elements(rankList)
      .filter((el) => el.tagName === "dt")
      .map((term) => {
        const row = term.parentNode;
        const time = row && elements(row).find((el) => el.tagName === "time");
        if (!time?.parentNode) throw new Error(`no snapshot time rendered for ${textOf(term)}`);
        expect(time.parentNode.nodeName).toBe("dd");
        expect(textOf(time.parentNode)).toBe(`As of ${textOf(time)}`);
        return [textOf(term), attr(time, "datetime"), textOf(time)];
      });
    expect(rankDates).toEqual([
      ["Steam Most Played", steamChartAt, "Dec 1, 2026, 10:15 PM UTC"],
      [
        "Peak Steam players in the last 24 hours, among our games",
        steamPeakAt,
        "Dec 2, 2026, 12:05 AM UTC",
      ],
      ["IGDB visit popularity, among our games", igdbAt, "Dec 2, 2026, 1:40 AM UTC"],
    ]);
    const sortLinks = page
      .filter((el) => el.tagName === "a" && attr(el, "href")?.startsWith("/games?sort="))
      .map((el) => [attr(el, "href"), textOf(el)]);
    expect(sortLinks).toEqual([
      ["/games?sort=most-played", "Peak Steam players in the last 24 hours, among our games"],
      ["/games?sort=most-wanted", "Most wanted"],
    ]);
    expect(html).not.toContain("Blended popularity");

    const blended = {
      rank: 12,
      observedAt: igdbAt,
      source: "Game Data API",
      notice: gdaRankCredit.notice,
    };
    const ranked = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      jsonLd: "{}",
      ranks: { global: [], community: [], blended },
    });
    expect(ranked).toContain('id="game-worldwide"');
    expect(ranked).toContain(`datetime="${igdbAt}"`);
    expect(ranked).toMatch(
      /<dt[^>]*>Blended popularity<\/dt>\s*<dd[^>]*>#12 · Game Data API<\/dd>/,
    );
    expect(ranked).toContain(
      `Blended from Steam player samples and IGDB popularity ranks. ${blended.notice}`,
    );
  } finally {
    cleanup();
  }
});

it("shows Steam sampling gaps and zero counts as distinct text in the Global trend", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const html = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      jsonLd: "{}",
      steamPopularity: {
        scope: "global",
        appId: 620,
        reviews: null,
        players: {
          latest: 1234,
          checkedAt: "2026-12-01T04:00:00Z",
          peak24h: 1234,
          peak7d: 1234,
          peak30d: 1234,
          trend: [
            { date: "2026-11-29", peak: 0 },
            { date: "2026-11-30", peak: null },
            { date: "2026-12-01", peak: 1234 },
          ],
        },
      },
    });
    const global = elements(parse(html)).find(
      (el) => attr(el, "aria-labelledby") === "game-worldwide",
    );
    if (!global) throw new Error("Global section missing");
    expect(textOf(global)).toContain("Daily sampled peaks (UTC)");
    const trend = elements(global).filter((el) => el.tagName === "li");
    expect(
      trend.map((row) => {
        const time = elements(row).find((el) => el.tagName === "time");
        const meter = elements(row).find((el) => el.tagName === "meter");
        const label = elements(row).find((el) => el.tagName === "span");
        if (!time || !label) throw new Error("Trend date or value missing");
        expect(attr(row, "aria-hidden")).toBeUndefined();
        expect(attr(label, "aria-hidden")).toBeUndefined();
        expect(attr(label, "aria-label")).toBeUndefined();
        if (meter) expect(attr(meter, "aria-hidden")).toBe("true");
        return [attr(time, "datetime"), textOf(time), textOf(label), meter && attr(meter, "value")];
      }),
    ).toEqual([
      ["2026-11-29", "Nov 29", "0", "0"],
      ["2026-11-30", "Nov 30", "No data", undefined],
      ["2026-12-01", "Dec 1", "1,234", "1234"],
    ]);
  } finally {
    cleanup();
  }
});

it("renders cached Steam store details only when the loader sends them", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const page = (steamStore?: object) =>
      renderPage({
        ...game.expected,
        canonical: `https://example.test${game.path}`,
        jsonLd: "{}",
        ...(steamStore && { steamStore }),
      });
    expect(page()).not.toContain("game-steam-store");
    const steam = {
      appId: 620,
      platforms: { windows: true, mac: true, linux: false },
      pcRequirements: { minimum: ["OS: Windows 7", "Memory: 2 GB RAM"], recommended: [] },
      macRequirements: {
        minimum: ["OS: macOS 13", "Notes: select About This Mac from the Apple menu."],
        recommended: [],
      },
      languages: {
        interface: ["English", "French & more", "Select audio from the game menu."],
        audio: ["English", "Select audio from the game menu."],
      },
      controller: "full",
      deck: "verified",
      achievements: 1234,
      cloud: true,
      dlc: [621],
      metacritic: { score: 95, url: "https://www.metacritic.com/game/pc/portal-2" },
    };
    const html = page(steam);
    for (const part of [
      '<h2 id="game-steam-store">Steam store details</h2>',
      "95 out of 100",
      ' · <a href="https://www.metacritic.com/game/pc/portal-2" rel="noreferrer">Metacritic page</a>',
      "Windows and macOS",
      "Full controller support",
      "Verified",
      "1,234",
      "Saves sync with Steam Cloud",
      "1 item",
      "Languages · 3",
      "English, French &amp; more, Select\u2060 audio from the game menu.",
      "Supported languages</dt>",
      "macOS minimum</h3>",
      "macOS system requirements",
      "<li>OS: macOS 13</li>",
      "<li>Notes: select\u2060 About This Mac from the Apple menu.</li>",
      "Windows minimum</h3>",
      "Windows system requirements",
      "<li>OS: Windows 7</li>",
      '<a href="https://store.steampowered.com/app/620/" rel="noreferrer">Example Game on Steam</a>',
      "</a>.<!--[0--> Metacritic score as listed on Steam.",
    ])
      expect(html).toContain(part);
    expect(html).toMatch(
      /Full audio<\/dt><dd[^>]*>English, Select\u2060 audio from the game menu\.<\/dd>/,
    );
    expect(html).not.toMatch(/recommended<\/h3>|Linux and SteamOS|select About|Select audio/);
    const many = page({ ...steam, dlc: Array.from({ length: 200 }, (_, i) => i + 1) });
    expect(many).toContain("200+ items");
  } finally {
    cleanup();
  }
});

it("links genres that have a landing page and leaves the rest as text", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const page = (genreLinks: unknown) =>
      renderPage({
        ...game.expected,
        canonical: `https://example.test${game.path}`,
        jsonLd: "{}",
        genres: ["Role-playing (RPG)", "Unlisted"],
        genreLinks,
      });
    const genreFact = (html: string) => {
      const label = elements(parse(html)).find(
        (el) => el.tagName === "dt" && textOf(el) === "Genres",
      );
      const description = label?.parentNode?.childNodes.find(
        (node) => "tagName" in node && node.tagName === "dd",
      );
      if (!description) throw new Error("No genre description rendered");
      return {
        text: textOf(description),
        links: elements(description)
          .filter((el) => el.tagName === "a")
          .map((el) => ({ text: textOf(el), href: attr(el, "href") })),
      };
    };
    const html = page([
      { genre: "Role-playing (RPG)", href: "/games?genre=Role-playing+%28RPG%29" },
      { genre: "Unlisted", href: null },
    ]);
    expect(genreFact(html)).toEqual({
      text: "Role-playing (RPG), Unlisted",
      links: [{ text: "Role-playing (RPG)", href: "/games?genre=Role-playing+%28RPG%29" }],
    });
    const plain = page(null);
    expect(genreFact(plain)).toEqual({ text: "Role-playing (RPG), Unlisted", links: [] });
    expect(plain).not.toContain("?genre=");
  } finally {
    cleanup();
  }
});

it("puts official offers and price history ahead of game information and media", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game, deal] = catalogPayloads;
    const base = { ...game.expected, canonical: `https://example.test${game.path}`, jsonLd: "{}" };
    const html = renderPage({
      ...base,
      dealsEnabled: true,
      deals: deal.expected.deals,
      wishlistEnabled: true,
      priceAlertsEnabled: true,
      details: { ...base.details, screenshots: [{ image_id: "sc1234", width: 1024, height: 768 }] },
    });
    const main = elements(parse(html)).find((el) => el.tagName === "main");
    const headings = elements(main!)
      .filter((el) => /^h[12]$/.test(el.tagName))
      .map(textOf);
    expect(headings.slice(0, 7)).toEqual([
      "Example Game",
      "Official store offers",
      "Price history",
      "Game details",
      "Official sites and social links",
      "About Example Game",
      "Media",
    ]);
    expect(html).toMatch(/<table aria-labelledby="game-prices"(?: |>)/);
    expect(html).toContain(`href="/deals?out=${deal.row.id}&amp;source=game"`);
    expect(html).toMatch(
      /id="game-price-history"[\s\S]*Manage wishlist and price alerts[\s\S]*id="game-facts"/,
    );
    expect(html).toContain("View on IGDB.com");
    expect(html).toContain("Game data by IGDB.com");
    const sparse = renderPage({
      ...base,
      dealsEnabled: true,
      details: null,
      reviews: {
        score: null,
        reviews: [],
        writer: false,
        own: null,
      },
    });
    expect(sparse).not.toMatch(
      /id="(?:game-prices|game-price-history|game-media|game-editions|game-reviews)"|Manage your wishlist/,
    );
  } finally {
    cleanup();
  }
});

it("disables hydration at the game-detail layout boundary so error responses ship no script", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const layout = readFileSync(join(root, "web/src/routes/games/[slug]/+layout.server.ts"), "utf8");
  expect(layout).toMatch(/^export const csr = false;/m);
  const errorPage = readFileSync(join(root, "web/src/routes/games/[slug]/+error.svelte"), "utf8");
  expect(errorPage).toContain("ErrorShell");
});

it("keeps drizzle-orm, database schemas, and zod out of the game-page client bundle", async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const webRequire = createRequire(join(root, "web/package.json"));
  const { compile } = webRequire("svelte/compiler") as {
    compile: (source: string, options: Record<string, unknown>) => { js: { code: string } };
  };
  const result = await build({
    entryPoints: [join(root, "web/src/routes/games/[slug]/+page.svelte")],
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    format: "esm",
    absWorkingDir: root,
    external: ["svelte", "svelte/*", "$app/*"],
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib/") },
    plugins: [
      {
        name: "kit-game-detail-client-graph",
        setup(plugin) {
          plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
            const { js } = compile(readFileSync(args.path, "utf8"), {
              generate: "client",
              dev: false,
              filename: args.path,
            });
            return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
          });
        },
      },
    ],
  });
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs.filter((file) => /(?:^|\/)(?:drizzle-orm|zod)(?:\/|$)/.test(file))).toEqual([]);
  expect(inputs.filter((file) => /(?:^|\/)src\/(?:db\/|member-reads\.ts$)/.test(file))).toEqual([]);
});
