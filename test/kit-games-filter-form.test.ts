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
  GAMES_FORM_PLATFORMS,
  type GamesFilterFormModel,
  gamesFilterForm,
  normalizeGamesSearch,
} from "../src/games/browse-form";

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

const unescape = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");

/** Values from the rendered inputs and single-select menus. */
function submitted(html: string): [string, string][] {
  const fields: [string, string][] = [];
  for (const [, attrs = ""] of html.matchAll(/<input\b((?:[^>"]|"[^"]*")*)>/g)) {
    const attr = (name: string) => attrs.match(new RegExp(`\\b${name}(?:="([^"]*)")?`));
    const type = attr("type")?.[1];
    if ((type === "checkbox" || type === "radio") && !attr("checked")) continue;
    fields.push([unescape(attr("name")?.[1] ?? ""), unescape(attr("value")?.[1] ?? "")]);
  }
  for (const [, name = "", options = ""] of html.matchAll(
    /<select\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g,
  )) {
    const option = options.match(/<option\b[^>]*\bselected(?:="")?(?=\s|>)[^>]*>/)?.[0];
    if (!option) throw new Error(`No selected option for ${name}`);
    fields.push([name, unescape(option.match(/\bvalue="([^"]*)"/)?.[1] ?? "")]);
  }
  return fields;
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
  it.each(Object.keys(GAMES_PRESETS) as GamesPreset[])("resubmits %s unchanged", (preset) => {
    const fields = submitted(renderForm(load(`preset=${preset}`)));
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

  it("restores genre, age, platform, sort and hidden filters from a shared URL", () => {
    const fields = submitted(
      renderForm(
        load(
          "preset=upcoming&genre=Card+%26+Board+Game&genre=RPG&platform=Linux&tag=Fantasy&age=12&critic=70&ttb=20&sort=name&page=2",
        ),
      ),
    );
    const { query } = resubmit(fields);
    expect(query?.filters).toMatchObject({
      when: "upcoming",
      genre: ["Card & Board Game", "RPG"],
      platform: ["Linux"],
      tag: ["Fantasy"],
      age: 12,
      critic: 70,
      ttbHours: 20,
    });
    expect(fields).toContainEqual(["sort", "name"]);
    expect(fields.some(([name]) => name === "page")).toBe(false);
    // Choosing "Any time" clears the collection's release window.
    const cleared = resubmit(edit(fields, "when", [""]));
    expect(cleared.query?.filters.when).toBeUndefined();
  });

  it("submits native genre and age choices and clears both with Any", () => {
    const html = renderForm(load("", false));
    expect(html).toMatch(/<form\b[^>]*\bmethod="get"\s+action="\/games"/);
    expect(html).toContain('<option value="Role-playing (RPG)">');
    expect(html).toContain('<option value="12">12 years</option>');
    const defaults = submitted(html);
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

    const restored = submitted(renderForm(load("genre=Unlisted&age=12", false)));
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
    const fields = submitted(renderForm(load(search.toString())));
    expect(resubmit(fields).query?.filters.genre).toEqual(genres);
    const cleared = resubmit(edit(fields, "genre", ["", ...genres.slice(1)]));
    expect(cleared.query?.filters.genre).toEqual(genres.slice(1));
  });

  it("accepts every platform, inverted ranges, decimal-form numbers and a minimum above a collection cap", () => {
    const fields = submitted(renderForm(load("preset=under-10")));
    // Three unlisted URL platforms: the form keeps two, so checking every box fits the cap.
    const html = renderForm(load("platform=Amiga&platform=Dreamcast&platform=Wii+U"));
    const every = [...html.matchAll(/name="platform" value="([^"]*)"/g)].map(([, v = ""]) => v);
    const all = [...GAMES_FORM_PLATFORMS.map(([name]) => name), "Amiga", "Dreamcast"];
    const boxes = resubmit(edit(submitted(html), "platform", every.map(unescape)));
    expect(boxes.query?.filters.platform).toEqual(all.sort());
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
    expect(resubmit(submitted(html), false).query).not.toBeNull();
  });
});
