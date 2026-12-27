import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gameOfferHref } from "../src/games/offer-link";
import { type OfferSelection, offerFromUrl, selectedOffer } from "../src/games/offer-selection";
import examples from "./fixtures/two/examples.json";
import { htmlText } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

// Game Data API's shared TWO examples (A1), copied byte for byte.
const EXAMPLES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/two/examples.json");
const EXAMPLES_SHA256 = "59bb2644f7a861d9b9148bcdb1e227284059ead0cde04d91d82841a0b299fede";
const WEB = "https://web.example.test";
const API = "https://gda.example.test";

type Case = (typeof examples.match)[number];
const gameById = new Map(examples.games.map((game) => [game.id, game]));
const gameBySlug = new Map(examples.games.map((game) => [game.slug, game]));
function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}
const slugOf = (selection: Pick<OfferSelection, "gameId">) =>
  found(gameById.get(selection.gameId), selection.gameId).slug;
const example = (name: string) =>
  found(
    examples.match.find((s) => s.case === name),
    name,
  );
const [driftVale, namesake] = examples.games.map((game) => game.id);

/** Local Game Data API: each game's US offers at noon, as A1 serves them. */
async function api(url: string): Promise<unknown> {
  const { pathname, searchParams } = new URL(url, API);
  const id = /^\/v1\/games\/([\w-]+)\/prices$/.exec(pathname)?.[1];
  if (!id || !gameById.has(id) || searchParams.get("region") !== "us") return null;
  const offers = examples.match
    .filter((s) => s.gameId === id)
    .map((s) => ({
      store: s.store,
      productId: s.productId,
      region: s.region,
      edition: s.edition,
      platform: s.platform,
      status: s.expected.status,
      price:
        s.expected.finalMinor === null
          ? null
          : { currency: s.currency, exponent: 2, finalMinor: s.expected.finalMinor },
      checkedAt: s.expected.checkedAt,
    }));
  const priced = offers.flatMap((o) => (o.price ? [{ ...o, finalMinor: o.price.finalMinor }] : []));
  const lowest = priced.sort((a, b) => a.finalMinor - b.finalMinor)[0];
  return { data: { id, offers, summary: [{ region: "us", currency: "USD", lowest }] } };
}

let render: (url: string) => Promise<string>;
let renderOffer: (props: Record<string, unknown>) => string;
let cleanup = () => {};
const views = process.env.W1_VIEWS_DIR;
const saved: Record<string, string> = {};

/** A game page visit: the path picks the game, the query can only pick one of its offers. */
async function visit(url: string) {
  const parsed = new URL(url, WEB);
  const game = found(gameBySlug.get(parsed.pathname.replace(/^\/games\//, "")), url);
  const selection = offerFromUrl(parsed, game.id);
  if (!selection) throw new Error(`no offer in ${url}`);
  const body = await api(`/v1/games/${game.id}/prices?region=${selection.region}`);
  return { game, offer: selectedOffer(body, selection) };
}

beforeAll(async () => {
  const renderer = await createKitSsrRenderer("web/src/lib/SelectedOffer.svelte");
  cleanup = renderer.cleanup;
  renderOffer = (props) => renderer.renderPage({}, props);
  render = async (url) => {
    const { game, offer } = await visit(url);
    return renderer.renderPage({}, { name: game.name, slug: game.slug, offer });
  };
});

afterAll(() => {
  cleanup();
  if (views) writeFileSync(join(views, "SHA256SUMS"), Object.values(saved).join(""));
});

const text = htmlText;

function save(route: string, name: string, html: string) {
  if (!views) return;
  const file = join(route, `${name}.html`);
  mkdirSync(join(views, route), { recursive: true });
  writeFileSync(join(views, file), html);
  saved[file] = `${createHash("sha256").update(html).digest("hex")}  ${file}\n`;
}

const expected: Record<string, { price: RegExp; never: RegExp } | undefined> = {
  A: { price: /Price Free now/, never: /USD/ },
  B: { price: /Price USD 24\.00/, never: /Free|USD 0\.00/ },
  C: { price: /Price Unavailable/, never: /Free|USD|PC/ },
  D: { price: /Price No current price\. The last offer has expired\./, never: /Free|USD|15/ },
  E: { price: /Price USD 9\.00/, never: /Free|24\.00/ },
};

it("uses Game Data API's shared examples unchanged", () => {
  const hash = createHash("sha256").update(readFileSync(EXAMPLES)).digest("hex");
  expect(hash).toBe(EXAMPLES_SHA256);
});

describe("Drift Vale A-E at one US store at noon UTC", () => {
  const dealsLinks = examples.match.map((s) => gameOfferHref(slugOf(s), s));

  it.each(examples.match)(
    "case $case keeps its game, edition and platform on both routes",
    async (s: Case) => {
      const direct = await render(`/games/${slugOf(s)}?offer=${s.store}:${s.productId}&region=us`);
      const link = found(
        dealsLinks.find((href) => href.includes(s.productId)),
        s.productId,
      );
      expect(new URL(link, WEB).pathname).toBe(`/games/${slugOf(s)}`);
      const viaDeals = await render(link);
      save("direct", s.case, direct);
      save("via-deals", s.case, viaDeals);
      expect(viaDeals).toBe(direct);

      const shown = text(direct);
      const platform = s.platform === "pc" ? "PC" : "Console";
      const edition = s.edition === "standard" ? "Standard" : "Deluxe";
      expect(shown).toContain(`Edition ${edition} Platform ${platform} Store Xbox · US`);
      const want = found(expected[s.case], s.case);
      expect(shown).toMatch(want.price);
      expect(shown.replace(/Platform \w+/, "")).not.toMatch(want.never);
      expect(direct).toContain(`href="/join?source=seo_game_${slugOf(s)}"`);
    },
  );

  it("keeps the namesake's players on their own game page", async () => {
    const e = example("E");
    expect(slugOf(e)).toBe("drift-vale-2");
    const crossed = await render(`/games/drift-vale?offer=xbox:${e.productId}&region=us`);
    expect(text(crossed)).toContain("This store offer is not listed for Drift Vale.");
    expect(text(crossed)).not.toMatch(/9\.00|Free now/);
    expect(crossed).toContain('href="/join?source=seo_game_drift-vale"');
  });

  it("never fills a selection from another platform, edition or game", async () => {
    const [a, c] = [example("A"), example("C")];
    expect(text(await render(`/games/drift-vale-2?offer=xbox:${a.productId}&region=us`))).toContain(
      "not listed",
    );
    const other = await api(`/v1/games/${namesake}/prices?region=us`);
    expect(selectedOffer(other, c)).toBeNull();
    // Game Data API's answer before it named an offer's edition and platform.
    const served = JSON.stringify(await api(`/v1/games/${c.gameId}/prices?region=us`));
    const legacy: unknown = JSON.parse(served, (key, value) =>
      key === "edition" || key === "platform" ? undefined : value,
    );
    expect(selectedOffer(legacy, c)).toMatchObject({
      edition: null,
      platform: null,
      state: "missing",
    });
  });

  it("keeps the offer but drops a check time that is not a date", async () => {
    const b = example("B");
    const served = JSON.stringify(await api(`/v1/games/${b.gameId}/prices?region=us`));
    const body: unknown = JSON.parse(served.replaceAll(b.expected.checkedAt, "soon"));
    expect(JSON.stringify(body)).toContain('"checkedAt":"soon"');
    const offer = selectedOffer(body, b);
    expect(offer).toMatchObject({ state: "priced", checkedAt: null });
    const shown = text(renderOffer({ name: "Drift Vale", slug: "drift-vale", offer }));
    expect(shown).toContain("USD 24.00");
    expect(shown).not.toContain("Checked");
  });

  it.each([
    "/games/drift-vale",
    "/games/drift-vale?offer=xbox:9NDRIFTVALEB",
    "/games/drift-vale?offer=xbox:9NDRIFTVALEB&offer=xbox:9NDRIFTVALEA&region=us",
    "/games/drift-vale?offer=9NDRIFTVALEB&region=us",
  ])("names no offer for %s", (url) => {
    expect(offerFromUrl(new URL(url, WEB), found(driftVale, "game"))).toBeNull();
  });
});
