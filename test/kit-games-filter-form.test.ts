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

/** What a browser submits for the rendered form: selected options and checked boxes only. */
function submitted(html: string): [string, string][] {
  const fields: [string, string][] = [];
  for (const [, attrs = ""] of html.matchAll(/<input\b((?:[^>"]|"[^"]*")*)>/g)) {
    const attr = (name: string) => attrs.match(new RegExp(`\\b${name}(?:="([^"]*)")?`));
    const type = attr("type")?.[1];
    if ((type === "checkbox" || type === "radio") && !attr("checked")) continue;
    fields.push([unescape(attr("name")?.[1] ?? ""), unescape(attr("value")?.[1] ?? "")]);
  }
  const themes = html.match(/<select name="tag"[^>]*>(.*?)<\/select>/s)?.[1];
  const selected = themes?.match(/<option value="([^"]*)" selected(?:="")?>/);
  if (selected) fields.push(["tag", unescape(selected[1] ?? "")]);
  return fields;
}

function load(search: string, deals = true, themes: string[] = []) {
  const query = parseGamesQuery(new URLSearchParams(search), deals);
  if (!query) throw new Error(`unparsed: ${search}`);
  const sort =
    new URLSearchParams(search).get("sort") ?? GAMES_PRESETS[query.preset ?? "popular"].sort;
  return gamesFilterForm(query, deals, sort, themes);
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

  it("keeps selected themes, hidden filters, the sort and the release on resubmit", () => {
    const fields = submitted(
      renderForm(
        load(
          "preset=upcoming&genre=RPG&tag=Fantasy&tag=Old+theme&age=12&critic=70&ttb=20&sort=name",
          true,
          ["Horror", "Fantasy"],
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
    // Choosing "Any time" clears the collection's release window.
    const cleared = resubmit(edit(fields, "when", [""]));
    expect(cleared.query?.filters.when).toBeUndefined();
  });

  it("submits a published theme with other filters and drops the blank choice", () => {
    const html = renderForm(load("platform=Mac", false, ["Science fiction", "Fantasy", "Fantasy"]));
    expect(html).toMatch(/<select name="tag"[^>]*>/);
    expect(html).toMatch(/<option value="" selected(?:="")?>Any theme<\/option>/);
    expect(html.match(/<option value="Fantasy">/g)).toHaveLength(1);
    expect(html).toMatch(/<option value="Science fiction">/);
    const fields = submitted(html);
    expect(resubmit(edit(fields, "tag", ["Science fiction"]), false).query?.filters).toEqual({
      platform: ["Mac"],
      tag: ["Science fiction"],
    });
    expect(resubmit(fields, false).query?.filters).toEqual({ platform: ["Mac"] });
    expect(renderForm(load("", false))).not.toContain('name="tag"');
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
