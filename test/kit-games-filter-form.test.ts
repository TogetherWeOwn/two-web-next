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

/** What a browser submits for the rendered form: every field, checked boxes only. */
function submitted(html: string): [string, string][] {
  const fields: [string, string][] = [];
  for (const input of elements(firstForm(html))) {
    const name = attr(input, "name");
    if (input.tagName !== "input" || !name || disabled(input)) continue;
    const type = attr(input, "type");
    if ((type === "checkbox" || type === "radio") && attr(input, "checked") === undefined) continue;
    fields.push([name, attr(input, "value") ?? ""]);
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

  it("keeps hidden list filters, the sort and the release choice on resubmit", () => {
    const fields = submitted(
      renderForm(load("preset=upcoming&genre=RPG&tag=Fantasy&age=12&critic=70&ttb=20&sort=name")),
    );
    const { query } = resubmit(fields);
    expect(query?.filters).toMatchObject({ when: "upcoming", genre: ["RPG"], tag: ["Fantasy"] });
    expect(query?.filters).toMatchObject({ age: 12, critic: 70, ttbHours: 20 });
    expect(fields).toContainEqual(["sort", "name"]);
    // Choosing "Any time" clears the collection's release window.
    const cleared = resubmit(edit(fields, "when", [""]));
    expect(cleared.query?.filters.when).toBeUndefined();
  });

  const legacyPlatforms = [
    "Amiga",
    "Dreamcast",
    "Game Boy Advance",
    "Nintendo 64",
    "PlayStation 2",
    "Sega Saturn",
    "Wii U",
    "ZX Spectrum",
  ];

  it.each([
    { state: "eight unlisted platforms", platforms: legacyPlatforms },
    {
      state: "a mix of default and unlisted platforms",
      platforms: ["PC (Microsoft Windows)", "Xbox Series X|S", ...legacyPlatforms.slice(0, 4)],
    },
  ])("resubmits and can remove each of $state", ({ platforms }) => {
    const search = new URLSearchParams(
      edit(
        [
          ["sort", "name"],
          ["page", "2"],
        ],
        "platform",
        platforms,
      ),
    );
    const html = renderForm(load(search.toString()));
    const form = firstForm(html);
    expect([attr(form, "method"), attr(form, "action")]).toEqual(["get", "/games"]);
    const options = elements(form).filter((input) => attr(input, "name") === "platform");
    expect(options).toHaveLength(8);
    const every = options.map((input) => {
      expect(attr(input, "type")).toBe("checkbox");
      expect(disabled(input)).toBe(false);
      return attr(input, "value") ?? "";
    });
    const expected = [...platforms].sort();
    const fields = submitted(html);
    expect(resubmit(fields).query?.filters.platform).toEqual(expected);
    expect(fields).toContainEqual(["sort", "name"]);
    expect(new URLSearchParams(fields).has("page")).toBe(false);
    for (const name of platforms) {
      const afterRemoval = fields.filter(([key, value]) => key !== "platform" || value !== name);
      expect(resubmit(afterRemoval).query?.filters.platform).toEqual(
        expected.filter((platform) => platform !== name),
      );
    }

    const all = [...new Set([...platforms, ...GAMES_FORM_PLATFORMS.map(([name]) => name)])].slice(
      0,
      8,
    );
    const boxes = resubmit(edit(fields, "platform", every));
    expect(boxes.query?.filters.platform).toEqual(all.sort());
    expect(resubmit(edit(fields, "platform", [...every, "Atari ST"])).query).toBeNull();
  });

  it("accepts inverted ranges, decimal-form numbers and a minimum above a collection cap", () => {
    const fields = submitted(renderForm(load("preset=under-10")));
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
