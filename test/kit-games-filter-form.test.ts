import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db";
import { listGamesIndex } from "../src/games/browse";
import { GAMES_PRESETS, type GamesPreset, parseGamesQuery } from "../src/games/browse-filters";
import {
  type GamesFilterFormModel,
  gamesFilterForm,
  normalizeGamesSearch,
} from "../src/games/browse-form";
import { eightUnlistedPlatforms, mixedPlatforms } from "./fixtures/catalog";
import { attr, disabled, elements, firstForm, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile: (source: string, options: Record<string, unknown>) => { js: { code: string } };
};

let renderForm: (form: GamesFilterFormModel) => string;

beforeAll(async () => {
  const worktree = fileURLToPath(new URL("../", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "kit-games-filter-form-"));
  const entry = join(scratch, "entry.mjs");
  writeFileSync(
    entry,
    `import { render } from "svelte/server";
import Form from ${JSON.stringify(join(worktree, "web/src/lib/GamesFilterForm.svelte"))};
export const renderForm = (form) => render(Form, { props: { form } }).body;`,
  );
  const outfile = join(scratch, "form.mjs");
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "warning",
    absWorkingDir: worktree,
    nodePaths: [join(worktree, "web/node_modules"), join(worktree, "node_modules")],
    plugins: [
      {
        name: "games-filter-form-svelte-ssr",
        setup(plugin) {
          plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
            const source = readFileSync(args.path, "utf8");
            const { js } = compile(source, { generate: "server", filename: args.path });
            return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
          });
        },
      },
    ],
  });
  ({ renderForm } = await import(pathToFileURL(outfile).href));
  rmSync(scratch, { recursive: true, force: true });
}, 120000);

function gamesInputs(html: string) {
  const form = firstForm(html);
  expect(attr(form, "method")).toBe("get");
  expect(attr(form, "action")).toBe("/games");
  return elements(form).flatMap((element) => {
    const name = attr(element, "name");
    if (element.tagName === "select" && name && !disabled(element)) {
      const options = elements(element).filter((option) => option.tagName === "option");
      const chosen = options.find((option) => attr(option, "selected") !== undefined) ?? options[0];
      const value = chosen ? (attr(chosen, "value") ?? "") : "";
      return [{ name, type: "select", value, choice: false, checked: false }];
    }
    const type = attr(element, "type") ?? "text";
    if (
      element.tagName !== "input" ||
      !name ||
      !["hidden", "number", "checkbox", "radio", "search"].includes(type) ||
      disabled(element) ||
      attr(element, "form") !== undefined
    ) {
      return [];
    }
    const choice = type === "checkbox" || type === "radio";
    const value = attr(element, "value") ?? (choice ? "on" : "");
    return [{ name, type, value, choice, checked: attr(element, "checked") !== undefined }];
  });
}

function submitted(inputs: ReturnType<typeof gamesInputs>): [string, string][] {
  return inputs
    .filter((input) => !input.choice || input.checked)
    .map(({ name, value }) => [name, value]);
}

function load(
  search: string,
  deals = true,
  themes: string[] = [],
  subscriptions = true,
  deckAvailable = false,
) {
  const query = parseGamesQuery(new URLSearchParams(search), deals, deckAvailable);
  if (!query) throw new Error(`unparsed: ${search}`);
  const sort =
    new URLSearchParams(search).get("sort") ?? GAMES_PRESETS[query.preset ?? "popular"].sort;
  return gamesFilterForm(query, deals, sort, themes, subscriptions, deckAvailable);
}

function resubmit(fields: [string, string][], deals = true, deckAvailable = false) {
  const search = new URLSearchParams(fields);
  const target = normalizeGamesSearch(search);
  const final = target ? new URL(target, "https://x.test").searchParams : search;
  return { query: parseGamesQuery(final, deals, deckAvailable) };
}

const edit = (fields: [string, string][], name: string, values: string[]) => [
  ...fields.filter(([key]) => key !== name),
  ...values.map((value) => [name, value] as [string, string]),
];

describe("Kit games filter form round trip", () => {
  it("includes only enabled inputs that belong to the filter form", () => {
    const html = `<form method="get" action="/games">
      <label><input type="checkbox" name="platform" value="Game &amp; Watch" checked> Game &amp; Watch</label>
      <label><input type="checkbox" name="platform" value="Mac" checked disabled> Mac</label>
      <fieldset disabled><input type="checkbox" name="platform" value="Linux" checked></fieldset>
      <input type="checkbox" name="platform" value="Amiga" form="elsewhere" checked>
    </form>
    <form id="elsewhere"><input type="checkbox" name="platform" value="Dreamcast" checked></form>`;
    expect(submitted(gamesInputs(html))).toEqual([["platform", "Game & Watch"]]);
  });

  it.each([
    ["under-5", 500, "platform", "Mac", { platform: ["Mac"] }],
    ["under-5", 500, "when", "new", { when: "new" }],
    ["under-10", 1000, "platform", "Mac", { platform: ["Mac"] }],
    ["under-10", 1000, "when", "new", { when: "new" }],
  ] as const)(
    "keeps %s below %i cents after applying %s",
    async (preset, boundary, name, value, filter) => {
      const fields = submitted(gamesInputs(renderForm(load(`preset=${preset}`))));
      const { query } = resubmit(edit(fields, name, [value]));
      expect(query?.filters).toMatchObject({ ...filter, priceMaxCents: boundary - 1 });
      const execute = vi.fn().mockResolvedValue([]);
      await listGamesIndex({ execute } as unknown as Db, {
        community: false,
        deals: true,
        filters: query?.filters,
        page: 1,
        sort: "price",
      });
      expect(execute).toHaveBeenCalledTimes(1);
      const { sql, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
      const binding = /\b(?:offer\.usd_price|d\.price_minor) <= \$(\d+)/.exec(sql)?.[1];
      if (!binding) throw new Error("Missing bound price ceiling in the Games query");
      const cap = params[Number(binding) - 1];
      if (typeof cap !== "number") throw new Error("Expected a numeric price cap");
      using db = new DatabaseSync(":memory:");
      const offers = db.prepare(`WITH offer(usd_price) AS (VALUES ($below), ($boundary))
      SELECT usd_price FROM offer WHERE usd_price <= $cap ORDER BY usd_price`);
      expect(offers.all({ $below: boundary - 1, $boundary: boundary, $cap: cap })).toEqual([
        { usd_price: boundary - 1 },
      ]);
    },
  );

  it.each(Object.keys(GAMES_PRESETS) as GamesPreset[])("resubmits %s unchanged", (preset) => {
    const fields = submitted(gamesInputs(renderForm(load(`preset=${preset}`))));
    const { query } = resubmit(fields);
    expect(query).not.toBeNull();
    expect(fields.some(([key]) => key === "preset")).toBe(false);
    expect(query?.filters).toEqual(GAMES_PRESETS[preset].filters);
  });

  it("keeps selected themes, hidden filters, the sort and the release on resubmit", () => {
    const fields = submitted(
      gamesInputs(
        renderForm(
          load(
            "preset=upcoming&genre=RPG&tag=Fantasy&tag=Old+theme&age=12&critic=70&ttb=20&sort=name",
            true,
            ["Horror", "Fantasy"],
          ),
        ),
      ),
    );
    const { query } = resubmit(fields);
    expect(query?.filters).toMatchObject({
      when: "upcoming",
      genre: ["RPG"],
      tag: ["Fantasy", "Old theme"],
    });
    expect(query?.filters).toMatchObject({ age: 12, critic: 70, ttbHours: 20 });
    expect(fields).toContainEqual(["sort", "name"]);
    expect(fields.some(([name]) => name === "page")).toBe(false);
    const cleared = resubmit(edit(fields, "when", [""]));
    expect(cleared.query?.filters.when).toBeUndefined();
  });

  it.each([
    ["", false],
    ["q=valheim", false],
    ["preset=free", false],
    ["genre=Role-playing+%28RPG%29", true],
    ["age=12", true],
    ["critic=80", true],
    ["q=valheim&platform=Mac", true],
  ])("opens the panel for %j: %s", (search, open) => {
    const html = renderForm(load(search));
    expect(/<details[^>]* open/.test(html)).toBe(open);
    if (open) expect(html).toContain("Clear filters");
  });

  it("submits native genre and age choices and clears both with Any", () => {
    const html = renderForm(load("", false));
    expect(html).toMatch(/<form\b[^>]*\bmethod="get"\s+action="\/games"/);
    expect(html).toContain('<option value="Role-playing (RPG)">');
    expect(html).toContain('<option value="12">12 years</option>');
    const defaults = submitted(gamesInputs(html));
    expect(defaults).toEqual(
      expect.arrayContaining([
        ["genre", ""],
        ["age", ""],
      ]),
    );
    expect(resubmit(defaults, false).query?.filters).toEqual({});

    const chosen = edit(edit(defaults, "genre", ["Role-playing (RPG)"]), "age", ["12"]);
    expect(resubmit(chosen, false).query?.filters).toEqual({
      genre: ["Role-playing (RPG)"],
      age: 12,
    });

    const restored = submitted(gamesInputs(renderForm(load("genre=Unlisted&age=12", false))));
    expect(restored).toEqual(
      expect.arrayContaining([
        ["genre", "Unlisted"],
        ["age", "12"],
      ]),
    );
    const cleared = edit(edit(restored, "genre", [""]), "age", [""]);
    expect(resubmit(cleared, false).query?.filters).toEqual({});
  });

  it("round-trips eight URL genres and can clear the menu while keeping the others", () => {
    const genres = [
      "Adventure",
      "Arcade",
      "Card & Board Game",
      "Indie",
      "MOBA",
      "RPG",
      "Shooter",
      "Strategy",
    ];
    const search = new URLSearchParams(genres.map((genre) => ["genre", genre]));
    const fields = submitted(gamesInputs(renderForm(load(search.toString()))));
    expect(resubmit(fields).query?.filters.genre).toEqual(genres);
    const cleared = resubmit(edit(fields, "genre", ["", ...genres.slice(1)]));
    expect(cleared.query?.filters.genre).toEqual(genres.slice(1));
  });

  it("submits a published theme with other filters and drops the blank choice", () => {
    const html = renderForm(load("platform=Mac", false, ["Science fiction", "Fantasy", "Fantasy"]));
    expect(html).toMatch(/<select name="tag"[^>]*>/);
    expect(html).toMatch(/<option value="" selected(?:="")?>Any theme<\/option>/);
    expect(html.match(/<option value="Fantasy">/g)).toHaveLength(1);
    expect(html).toMatch(/<option value="Science fiction">/);
    const fields = submitted(gamesInputs(html));
    expect(resubmit(edit(fields, "tag", ["Science fiction"]), false).query?.filters).toEqual({
      platform: ["Mac"],
      tag: ["Science fiction"],
    });
    expect(resubmit(fields, false).query?.filters).toEqual({ platform: ["Mac"] });
    expect(renderForm(load("", false))).not.toContain('name="tag"');
  });

  it("sets, edits and clears the visible critic floor with a GET submission", () => {
    const form = renderForm(load("platform=Mac&sort=name", false));
    expect(form).toContain('for="games-critic"');
    expect(form).toContain('type="number" name="critic" min="1" max="100" step="1"');
    const fields = submitted(gamesInputs(form));
    expect(fields.filter(([name]) => name === "critic")).toEqual([["critic", ""]]);
    expect(resubmit(edit(fields, "critic", ["7e1"]), false).query?.filters).toEqual({
      platform: ["Mac"],
      critic: 70,
    });

    const preset = submitted(
      gamesInputs(renderForm(load("preset=acclaimed&platform=Mac&sort=name"))),
    );
    expect(preset.filter(([name]) => name === "critic")).toEqual([["critic", "85"]]);
    expect(preset).toContainEqual(["sort", "name"]);
    expect(resubmit(edit(preset, "critic", ["90.0"])).query?.filters).toEqual({
      platform: ["Mac"],
      critic: 90,
    });
    const shared = submitted(
      gamesInputs(renderForm(load("preset=acclaimed&critic=90&platform=Mac&sort=name"))),
    );
    expect(shared.filter(([name]) => name === "critic")).toEqual([["critic", "90"]]);
    const cleared = edit(shared, "critic", [""]);
    expect(cleared).toContainEqual(["sort", "name"]);
    expect(resubmit(cleared).query?.filters).toEqual({ platform: ["Mac"] });
  });

  it.each([
    { selection: "eight unlisted platforms", platforms: eightUnlistedPlatforms },
    { selection: "listed and unlisted platforms", platforms: mixedPlatforms },
  ])("resubmits and can remove each of $selection", ({ platforms }) => {
    const search = new URLSearchParams({ sort: "name", page: "2" });
    for (const platform of platforms) search.append("platform", platform);
    const inputs = gamesInputs(renderForm(load(search.toString())));
    const checkboxes = inputs.filter(
      ({ name, type }) => name === "platform" && type === "checkbox",
    );
    const fields = submitted(inputs);
    const edited = edit(fields, "from", ["2020"]);
    expect(resubmit(edited).query?.filters).toEqual({ platform: platforms, releasedFrom: 2020 });
    expect(edited).toContainEqual(["sort", "name"]);
    expect(new URLSearchParams(edited).has("page")).toBe(false);

    for (const platform of platforms) {
      const checkbox = checkboxes.find(({ value }) => value === platform);
      const unchecked = inputs.map((input) =>
        input === checkbox ? { ...input, checked: false } : input,
      );
      expect(
        resubmit(edit(submitted(unchecked), "from", ["2020"])).query?.filters.platform,
      ).toEqual(platforms.filter((name) => name !== platform));
    }

    const checked = inputs.map((input) =>
      checkboxes.includes(input) ? { ...input, checked: true } : input,
    );
    const checkedFields = submitted(checked);
    const allChecked = resubmit(checkedFields);
    expect(allChecked.query?.filters.platform).toHaveLength(8);
    expect(allChecked.query?.filters.platform).toEqual(expect.arrayContaining(platforms));
    expect(resubmit([...checkedFields, ["platform", "Game Boy"]]).query).toBeNull();
  });

  it("renders one optional main-story budget and clears it without clearing other filters", () => {
    const html = renderForm(load("platform=Mac&genre=RPG&ttb=20&sort=name&page=2", false));
    const input = html.match(/<input\b[^>]*\bname="ttb"[^>]*>/)?.[0];
    expect(input).toContain('type="number"');
    expect(input).toContain('min="1"');
    expect(input).toContain('max="500"');
    expect(input).toContain('step="1"');
    expect(input).not.toContain("required");
    expect(html).toContain('for="games-ttb"');
    expect(input).toContain('aria-describedby="games-ttb-hint"');
    const fields = submitted(gamesInputs(html));
    expect(fields.filter(([name]) => name === "ttb")).toEqual([["ttb", "20"]]);
    expect(fields).toContainEqual(["sort", "name"]);
    expect(fields.some(([name]) => name === "page")).toBe(false);

    const cleared = resubmit(edit(fields, "ttb", [""]), false);
    expect(cleared.query?.filters).toEqual({ platform: ["Mac"], genre: ["RPG"] });
    expect(cleared.query?.params).not.toContainEqual(["ttb", ""]);
  });

  it.each([
    ["1", 1],
    ["500", 500],
    ["15.0", 15],
    ["2e2", 200],
  ])("submits the whole-hour playtime budget %s", (value, hours) => {
    const fields = submitted(gamesInputs(renderForm(load("", false))));
    expect(fields).toContainEqual(["ttb", ""]);
    expect(resubmit(edit(fields, "ttb", [value]), false).query?.filters).toEqual({
      ttbHours: hours,
    });
  });

  it("accepts inverted ranges, decimal-form numbers and a minimum above a collection cap", () => {
    const fields = submitted(gamesInputs(renderForm(load("preset=under-10"))));
    const years = resubmit(edit(edit(fields, "from", ["2025.0"]), "to", ["2e3"]));
    expect(years.query?.filters).toMatchObject({ releasedFrom: 2000, releasedTo: 2025 });
    const price = resubmit(edit(fields, "price_min", ["10.00"]));
    expect(price.query?.filters).toMatchObject({ priceMinCents: 999, priceMaxCents: 1000 });
    const above = resubmit(edit(fields, "price_min", ["20"]));
    expect(above.query?.filters).toMatchObject({ priceMinCents: 999, priceMaxCents: 2000 });
  });

  it("round-trips an edited ceiling and lets the visitor clear it", () => {
    const fields = submitted(gamesInputs(renderForm(load("preset=under-5"))));
    const changed = resubmit(edit(fields, "price_max", ["5.00"]));
    expect(changed.query?.filters).toEqual({ priceMaxCents: 500 });
    expect(changed.query?.params).toContainEqual(["price_max", "5"]);
    const fraction = resubmit(edit(fields, "price_max", ["5e-2"]));
    expect(fraction.query?.filters).toEqual({ priceMaxCents: 5 });
    expect(fraction.query?.params).toContainEqual(["price_max", "0.05"]);
    expect(resubmit(edit(fields, "price_max", [""])).query?.filters).toEqual({});
  });

  it("leaves out price and pre-order controls without the deals flag", () => {
    const html = renderForm(load("", false));
    for (const name of ["price_min", "price_max", "low", "preorder"]) {
      expect(html).not.toContain(`name="${name}"`);
    }
    expect(resubmit(submitted(gamesInputs(html)), false).query).not.toBeNull();
  });

  it("submits, restores and clears the minimum Steam review percentage without deals", () => {
    const html = renderForm(load("review_min=80&sort=name&page=2", false));
    expect(html).toMatch(/for="review-min"[^>]*>Minimum positive \(%\)</);
    expect(html).toContain('name="review_min" min="0" max="100" step="1"');
    const fields = submitted(gamesInputs(html));
    expect(fields).toContainEqual(["review_min", "80"]);
    expect(fields).toContainEqual(["sort", "name"]);
    expect(new URLSearchParams(fields).has("page")).toBe(false);
    expect(resubmit(fields, false).query?.filters).toEqual({ reviewBand: 80 });
    expect(resubmit(edit(fields, "review_min", ["8e1"]), false).query?.params).toEqual([
      ["review_min", "80"],
    ]);
    expect(resubmit(edit(fields, "review_min", ["0"]), false).query?.filters).toEqual({
      reviewBand: 0,
    });
    expect(resubmit(edit(fields, "review_min", [""]), false).query?.filters).toEqual({});
  });

  it("round-trips subscription selections with the existing filters and no deals flag", () => {
    const form = renderForm(
      load("platform=Linux&subscription=game-pass&subscription=ps-plus", false),
    );
    expect(form).toMatch(/<legend\b[^>]*>Subscription<\/legend>/);
    expect(form).toContain("Game Pass Ultimate");
    expect(form).toContain("U.S. catalogs.");
    expect(renderForm(load("", false, [], false))).not.toContain('name="subscription"');
    const fields = submitted(gamesInputs(form));
    expect(fields.filter(([name]) => name === "subscription")).toEqual([
      ["subscription", "game-pass"],
      ["subscription", "ps-plus"],
    ]);
    expect(resubmit(fields, false).query?.filters).toEqual({
      platform: ["Linux"],
      subscription: ["game-pass", "ps-plus"],
    });
    const cleared = resubmit(edit(fields, "subscription", []), false);
    expect(cleared.query?.filters).toEqual({ platform: ["Linux"] });
  });

  it("renders a labeled GET title search and keeps the query on filter submission", async () => {
    const { renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
    try {
      const q = 'Space & "Time"';
      const params = new URLSearchParams({ q, platform: "Mac" });
      const filters = load(params.toString());
      const html = renderPage({
        games: [],
        sorts: [],
        page: 1,
        filters,
        titleSearch: {
          value: q,
          maxLength: 80,
          hidden: [["platform", "Mac"]],
          clearHref: "/games?platform=Mac",
        },
      });
      const search = html.match(/<search\b[^>]*>([\s\S]*?)<\/search>/)?.[1] ?? "";
      expect(search).toContain('<form method="get" action="/games"');
      expect(search).toContain('<label for="game-title-search"');
      expect(search).toMatch(/id="game-title-search"[^>]*type="search"[^>]*maxlength="80"/);
      expect(submitted(gamesInputs(search))).toEqual([
        ["platform", "Mac"],
        ["q", q],
      ]);
      expect(search).toContain('href="/games?platform=Mac"');
      expect(html).toContain("No games match your search.");
      expect(html).toContain(`href="/games?${new URLSearchParams({ q })}">Clear filters`);
      expect(renderForm(load("q=Moon"))).not.toContain("Clear filters");
      expect(resubmit(submitted(gamesInputs(renderForm(filters)))).query?.filters).toEqual({
        q,
        platform: ["Mac"],
      });
    } finally {
      cleanup();
    }
  });
});

describe("Games page focus order", () => {
  const card = {
    slug: "drift-vale",
    name: "Drift Vale",
    coverUrl: null,
    releaseDate: "2024-05-10",
    genres: ["Adventure"],
    platforms: ["Mac"],
    community: null,
    priceUsdCents: 1999,
  };
  const results = ["/games/drift-vale", "/games/drift-vale#game-prices", "Game pages"];
  const controls = ["Sort games", "Game collections", "Active filters", "Filter games"];
  const attribution = "https://www.igdb.com";
  let page: Awaited<ReturnType<typeof createKitSsrRenderer>>;

  beforeAll(async () => {
    page = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
  });
  afterAll(() => page.cleanup());

  function render(q: string, data: Record<string, unknown>) {
    const search = new URLSearchParams({ ...(q && { q }), platform: "Mac" });
    return page.renderPage({
      games: [],
      sorts: [{ value: "popular", label: "Popular", href: `/games?${search}`, current: true }],
      page: 1,
      filters: load(search.toString()),
      titleSearch: {
        value: q,
        maxLength: 80,
        hidden: [["platform", "Mac"]],
        clearHref: q ? "/games?platform=Mac" : null,
      },
      ...data,
    });
  }

  function mainElements(html: string) {
    const main = elements(parse(html)).find((element) => element.tagName === "main");
    if (!main) throw new Error("no main landmark rendered");
    return elements(main);
  }

  function focusOrder(html: string, start?: string) {
    const all = mainElements(html);
    const from = start ? all.findIndex((element) => attr(element, "id") === start) : 0;
    if (from < 0 || (start && attr(all[from]!, "tabindex") !== "-1"))
      throw new Error(`nothing focusable at #${start}`);
    const stops = all.slice(from).flatMap((element) => {
      const href = element.tagName === "a" ? attr(element, "href") : undefined;
      const field =
        ["button", "select"].includes(element.tagName) ||
        (element.tagName === "input" && attr(element, "type") !== "hidden");
      if (!href && !field) return [];
      let region: typeof element.parentNode = element.parentNode;
      while (region && "attrs" in region && !attr(region, "aria-label")) region = region.parentNode;
      return [(region && "attrs" in region && attr(region, "aria-label")) || href];
    });
    return stops.filter((stop, index) => stop !== stops[index - 1]);
  }

  it.each([
    [
      "puts title matches before the controls",
      "Drift",
      ["Game titles", ...results, "#results", ...controls],
    ],
    ["keeps the controls first without a title", "", ["Game titles", ...controls, ...results]],
  ])("%s", (_, q, order) => {
    const html = render(q, { games: [card], nextHref: "/games?page=2" });
    expect(focusOrder(html)).toEqual([...order, attribution]);
  });

  it.each([
    ["no match", {}, "No games match your search."],
    [
      "unavailable subscriptions",
      { clearSubscriptionHref: "/games?q=Drift&platform=Mac" },
      "Subscription results are temporarily unavailable.",
    ],
  ])("shows %s once, before the controls, for a title search", (_, data, message) => {
    const html = render("Drift", data);
    expect(html.split(message)).toHaveLength(2);
    expect(html.indexOf(message)).toBeLessThan(html.indexOf("Sort games"));
    expect(focusOrder(html)).toEqual(expect.arrayContaining(controls));
  });

  it("loads the in-page search with the title search, and only then", () => {
    const scripts = (html: string) =>
      elements(parse(html)).flatMap((element) =>
        element.tagName === "script" ? [attr(element, "src") ?? ""] : [],
      );
    expect(scripts(render("", {}))).toContain("/islands/games-search.js");
    expect(scripts(render("", { titleSearch: null }))).not.toContain("/islands/games-search.js");
  });

  const jumps = (html: string) =>
    mainElements(html)
      .filter((element) => element.tagName === "a" && attr(element, "href")?.startsWith("#"))
      .map((element) => ({ text: textOf(element), id: attr(element, "href")!.slice(1) }));

  it("jumps from a title search past the results to sort and filters, and back", () => {
    const html = render("Drift", { games: [card], nextHref: "/games?page=2" });
    const [skip, back] = jumps(html);
    expect([skip?.text, back?.text]).toEqual(["Skip to sort and filters", "Back to results"]);
    expect(html.indexOf(skip!.text)).toBeLessThan(html.indexOf(card.name));
    expect(focusOrder(html, skip!.id)).toEqual([...controls, attribution]);
    expect(focusOrder(html, back!.id)).toEqual([
      ...results,
      `#${back!.id}`,
      ...controls,
      attribution,
    ]);
  });

  it("names only sorting in the jump when filters are off", () => {
    const html = render("Drift", { games: [card], filters: null });
    expect(jumps(html).map(({ text }) => text)).toEqual(["Skip to sort", "Back to results"]);
  });

  it.each([
    ["without a title", "", { games: [card] }],
    ["without a match", "Drift", {}],
    ["when subscriptions are unavailable", "Drift", { clearSubscriptionHref: "/games?q=Drift" }],
  ])("adds no jump %s, where no results come before the controls", (_, q, data) => {
    expect(jumps(render(q, data))).toEqual([]);
  });
});

function removalLinks(html: string) {
  const nav = html.match(
    /<nav class="refinements[^"]*" aria-label="Active filters">([\s\S]*?)<\/nav>/,
  );
  const links = [...(nav?.[1] ?? "").matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
  return new Map(
    links.map(([, href = "", body = ""]) => [
      body.replace(/<span[^>]*>[^<]*<\/span>/g, "").trim(),
      href.replaceAll("&amp;", "&"),
    ]),
  );
}

describe("Kit games filter removal links", () => {
  it("drops one platform from a shared URL and keeps the rest, the sort and page one", () => {
    const search =
      "platform=Linux&platform=Mac&platform=Nintendo+Switch&from=2020&low=1&price_max=30&sort=critic";
    const links = removalLinks(renderForm(load(search)));
    expect([...links.keys()]).toEqual([
      "Up to $30",
      "Historical lows only",
      "Released from 2020",
      "Linux",
      "Mac",
      "Nintendo Switch",
    ]);
    const href = links.get("Mac") ?? "";
    expect(href).toBe(
      "/games?price_max=30&low=1&from=2020&platform=Linux&platform=Nintendo+Switch&sort=critic",
    );
    const next = new URL(href, "https://x.test").searchParams;
    expect(next.has("page")).toBe(false);
    expect(parseGamesQuery(next, true)?.filters).toEqual({
      priceMaxCents: 3000,
      historicalLow: true,
      releasedFrom: 2020,
      platform: ["Linux", "Nintendo Switch"],
    });
  });

  it("restores the preset default an explicit value overrode", () => {
    const links = removalLinks(renderForm(load("preset=under-5&price_max=20&when=upcoming")));
    expect(links.get("Up to $20")).toBe("/games?preset=under-5&when=upcoming");
    expect(links.get("Upcoming")).toBe("/games?preset=under-5&price_max=20");
    const conflict = removalLinks(renderForm(load("preset=under-5&price_min=10&price_max=20")));
    expect(conflict.get("Up to $20")).toBe("/games?preset=under-5");
    expect(conflict.get("From $10")).toBe("/games?preset=under-5&price_max=20");
    const sorted = removalLinks(renderForm(load("preset=new&platform=Mac&sort=name")));
    expect(sorted.get("Mac")).toBe("/games?preset=new&sort=name");
  });

  it("offers every link as a valid canonical query and none for hidden or preset-only filters", () => {
    const search = "preset=acclaimed&genre=RPG&tag=Co-op&from=2001&to=2010&preorder=1";
    for (const href of removalLinks(renderForm(load(search))).values()) {
      expect(parseGamesQuery(new URL(href, "https://x.test").searchParams, true)).not.toBeNull();
      expect(href).toContain("genre=RPG&tag=Co-op");
    }
    expect([...removalLinks(renderForm(load(search))).keys()]).toEqual([
      "Released from 2001",
      "Released up to 2010",
      "Pre-orders",
    ]);
    expect(renderForm(load("preset=new&genre=RPG"))).not.toContain("Active filters");
  });

  it("submits and clears the Steam Deck checkbox without the deals flag", () => {
    const form = (search: string) => gamesInputs(renderForm(load(search, false, [], false, true)));
    expect(form("")).toContainEqual({
      name: "deck",
      type: "checkbox",
      value: "verified",
      choice: true,
      checked: false,
    });
    const inputs = form("deck=verified&sort=name&page=2");
    const fields = submitted(inputs);
    expect(fields).toContainEqual(["deck", "verified"]);
    expect(fields).toContainEqual(["sort", "name"]);
    expect(new URLSearchParams(fields).has("page")).toBe(false);
    expect(resubmit(fields, false, true).query?.filters).toEqual({ deck: "verified" });
    const cleared = submitted(
      inputs.map((input) => (input.name === "deck" ? { ...input, checked: false } : input)),
    );
    expect(resubmit(cleared, false, true).query?.filters).toEqual({});
    expect(gamesInputs(renderForm(load(""))).some(({ name }) => name === "deck")).toBe(false);
  });
});
