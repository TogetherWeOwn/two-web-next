// Renders the real GamesFilterForm.svelte (kit-rsvp-refusal-render harness) and
// resubmits its controls through the loader's normaliser and parser.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { GAMES_PRESETS, type GamesPreset, parseGamesQuery } from "../src/games/browse-filters";
import {
  type GamesFilterFormModel,
  gamesFilterForm,
  normalizeGamesSearch,
} from "../src/games/browse-form";
import { eightUnlistedPlatforms, mixedPlatforms } from "./fixtures/catalog";
import { attr, disabled, elements, firstForm } from "./helpers/kit-edit-controls";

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

/** Read the Games form's nested inputs, including repeated platform names. */
function gamesInputs(html: string) {
  const form = firstForm(html);
  expect(attr(form, "method")).toBe("get");
  expect(attr(form, "action")).toBe("/games");
  return elements(form).flatMap((element) => {
    const name = attr(element, "name");
    const type = attr(element, "type") ?? "text";
    if (
      element.tagName !== "input" ||
      !name ||
      !["hidden", "number", "checkbox", "radio"].includes(type) ||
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

function load(search: string, deals = true) {
  const query = parseGamesQuery(new URLSearchParams(search), deals);
  if (!query) throw new Error(`unparsed: ${search}`);
  const sort =
    new URLSearchParams(search).get("sort") ?? GAMES_PRESETS[query.preset ?? "popular"].sort;
  return gamesFilterForm(query, deals, sort);
}

/** Submits edited fields the way the loader receives them, after its redirect. */
function resubmit(fields: [string, string][], deals = true) {
  const search = new URLSearchParams(fields);
  const target = normalizeGamesSearch(search);
  const final = target ? new URL(target, "https://x.test").searchParams : search;
  return { query: parseGamesQuery(final, deals) };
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

  it.each(Object.keys(GAMES_PRESETS) as GamesPreset[])("resubmits %s unchanged", (preset) => {
    const fields = submitted(gamesInputs(renderForm(load(`preset=${preset}`))));
    const { query } = resubmit(fields);
    expect(query).not.toBeNull();
    expect(fields.some(([key]) => key === "preset")).toBe(false);
    const { priceMaxCents, ...rest } = GAMES_PRESETS[preset].filters as Record<string, unknown>;
    expect(query?.filters).toMatchObject(rest);
    if (priceMaxCents !== undefined) {
      // Whole dollars round outward: "Under $5" resubmits as up to $5.00.
      expect(query?.filters.priceMaxCents).toBe(Math.ceil((priceMaxCents as number) / 100) * 100);
    }
  });

  it("keeps hidden list filters, the sort and the release choice on resubmit", () => {
    const fields = submitted(
      gamesInputs(
        renderForm(load("preset=upcoming&genre=RPG&tag=Fantasy&age=12&critic=70&ttb=20&sort=name")),
      ),
    );
    const { query } = resubmit(fields);
    expect(query?.filters).toMatchObject({ when: "upcoming", genre: ["RPG"], tag: ["Fantasy"] });
    expect(query?.filters).toMatchObject({ age: 12, critic: 70, ttbHours: 20 });
    expect(fields).toContainEqual(["sort", "name"]);
    // Choosing "Any time" clears the collection's release window.
    const cleared = resubmit(edit(fields, "when", [""]));
    expect(cleared.query?.filters.when).toBeUndefined();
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

  it("accepts inverted ranges, decimal-form numbers and a minimum above a collection cap", () => {
    const fields = submitted(gamesInputs(renderForm(load("preset=under-10"))));
    // Number inputs accept "2025.0" or "2e3"; the redirect canonicalises, then orders the range.
    const years = resubmit(edit(edit(fields, "from", ["2025.0"]), "to", ["2e3"]));
    expect(years.query?.filters).toMatchObject({ releasedFrom: 2000, releasedTo: 2025 });
    const price = resubmit(edit(fields, "price_min", ["10.00"]));
    expect(price.query?.filters).toMatchObject({ priceMinCents: 1000, priceMaxCents: 1000 });
    const above = resubmit(edit(fields, "price_min", ["20"]));
    expect(above.query?.filters).toMatchObject({ priceMinCents: 1000, priceMaxCents: 2000 });
  });

  it("leaves out price and pre-order controls without the deals flag", () => {
    const html = renderForm(load("", false));
    for (const name of ["price_min", "price_max", "low", "preorder"]) {
      expect(html).not.toContain(`name="${name}"`);
    }
    expect(resubmit(submitted(gamesInputs(html)), false).query).not.toBeNull();
  });
});

/** The rendered "Active filters" links, keyed by visible label, with decoded hrefs. */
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
    // A minimum above the restored $4.99 cap would 404, so the link drops it too.
    const conflict = removalLinks(renderForm(load("preset=under-5&price_min=10&price_max=20")));
    expect(conflict.get("Up to $20")).toBe("/games?preset=under-5");
    expect(conflict.get("From $10")).toBe("/games?preset=under-5&price_max=20");
    // An explicit sort survives removal.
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
});
