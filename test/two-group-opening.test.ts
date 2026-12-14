import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type GroupOpening, groupOpening } from "../src/games/group-opening";
import { offerFromUrl, offerKey, selectedOffer } from "../src/games/offer-selection";
import examples from "./fixtures/two/examples.json";
import groups from "./fixtures/two/groups.json";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

// Game Data API responses recorded by A2 at noon UTC: Drift Vale (cases A-D), then its namesake (E).
const PRICES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/two/a2-noon-prices.jsonl");
const PRICES_SHA256 = "9a89a348113de71f4b5a9ae8ba1b22e78e682d673d3f5fbcdfc264804b2a55ff";
const recorded = readFileSync(PRICES, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { path: string; body: unknown });
const WEB = "https://web.example.test";
// B1's outsider /lfg-find link for lfg-b1-night.
const B1_DESTINATION =
  "https://discord.com/channels/900000000000000001/900000000000000002/900000000000000020";

const labels = new Map(examples.match.map((s) => [offerKey(s), s]));
const gameBySlug = new Map(examples.games.map((game) => [game.slug, game]));
type State = keyof typeof groups.states;

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}
const caseUrl = (name: string) => {
  const s = found(
    examples.match.find((m) => m.case === name),
    name,
  );
  const slug = found(
    examples.games.find((g) => g.id === s.gameId),
    s.gameId,
  ).slug;
  return `/games/${slug}?offer=${s.store}:${s.productId}&region=us`;
};

/** A game page visit: the path picks the game, the query one of its offers, the feed its groups. */
function visit(url: string, feed: unknown) {
  const parsed = new URL(url, WEB);
  const game = found(gameBySlug.get(parsed.pathname.replace(/^\/games\//, "")), url);
  const selection = found(offerFromUrl(parsed, game.id) ?? undefined, url);
  const prices = recorded.find((r) => r.path === `/v1/games/${game.id}/prices?region=us`)?.body;
  const offer = selectedOffer(prices, selection, labels);
  return { game, offer, group: groupOpening(feed, game.id, offer) };
}

let renderOffer: (props: Record<string, unknown>) => string;
let renderGroup: (props: Record<string, unknown>) => string;
const cleanups: Array<() => void> = [];
const views = process.env.W2_VIEWS_DIR;
const sums: string[] = [];

async function page(url: string, feed: unknown) {
  const { game, offer, group } = visit(url, feed);
  const html =
    renderOffer({ name: game.name, slug: game.slug, offer }) +
    renderGroup({ name: game.name, group });
  return { group, html, shown: text(renderGroup({ name: game.name, group })) };
}

beforeAll(async () => {
  const offer = await createKitSsrRenderer("web/src/lib/SelectedOffer.svelte");
  const group = await createKitSsrRenderer("web/src/lib/GroupOpening.svelte");
  cleanups.push(offer.cleanup, group.cleanup);
  renderOffer = (props) => offer.renderPage({}, props);
  renderGroup = (props) => group.renderPage({}, props);
});

afterAll(() => {
  for (const cleanup of cleanups) cleanup();
  if (views) writeFileSync(join(views, "SHA256SUMS"), sums.join(""));
});

const text = (html: string) =>
  html
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:)])/g, "$1")
    .trim();

function save(state: State, html: string, expected: string, group: GroupOpening, shown: string) {
  if (!views) return;
  mkdirSync(views, { recursive: true });
  const actual = JSON.stringify({ expected, group, shown }, null, 2);
  for (const [file, body] of [
    [`${state}.html`, html],
    [`${state}.json`, actual],
  ] as const) {
    writeFileSync(join(views, file), body);
    sums.push(`${createHash("sha256").update(body).digest("hex")}  ${file}\n`);
  }
}

it("uses A2's recorded responses unchanged", () => {
  expect(createHash("sha256").update(readFileSync(PRICES)).digest("hex")).toBe(PRICES_SHA256);
});

describe("Drift Vale case A, standard PC, against B1's group", () => {
  const url = caseUrl("A");

  it("open: names the game and terms before sign-in and links B1's Discord post", async () => {
    const { group, html, shown } = await page(url, { data: groups.states.open });
    save("open", html, "1 of 2 places, link to B1's post, no place held", group, shown);
    expect(group).toMatchObject({ state: "open", open: 1, places: 2, destination: B1_DESTINATION });
    expect(shown).toContain("Drift Vale PC night: a PC group for Drift Vale, starting Dec 4, 2026");
    expect(shown).toContain("1 of 2 places open as of Dec 1, 2026, 12:01 PM UTC");
    expect(shown).toContain("The site holds no place. Discord confirms or refuses your place");
    expect(shown).toContain("Joining needs a Discord account and membership in the TWO server.");
    expect(html).toContain(`href="${B1_DESTINATION}"`);
  });

  it("full: promises no place and links no group", async () => {
    const { group, html, shown } = await page(url, { data: groups.states.full });
    save("full", html, "full, no place, no group link", group, shown);
    expect(group.state).toBe("full");
    expect(shown).toContain(
      "Drift Vale PC night (PC) is full as of Dec 1, 2026, 12:02 PM UTC. No place is open.",
    );
    expect(html).not.toContain("discord.com/channels");
    expect(shown).not.toMatch(/places open|Open the/);
  });

  it("private: renders exactly what a game without a group renders", async () => {
    const hidden = await page(url, { data: groups.states.private });
    const none = await page(url, { data: groups.states.none });
    save("private", hidden.html, "same as none", hidden.group, hidden.shown);
    save(
      "none",
      none.html,
      "no opening promised, next action left open (P2a)",
      none.group,
      none.shown,
    );
    expect(hidden.html).toBe(none.html);
    expect(hidden.html).not.toMatch(/quiet run|lfg-w2-quiet|900000000000000030/);
  });

  it("none: promises no opening and offers no next step of its own", async () => {
    const { group, html, shown } = await page(url, { data: groups.states.none });
    expect(group).toEqual({ state: "none" });
    expect(shown).toBe("Players for Drift Vale No open group is listed for Drift Vale.");
    expect(renderGroup({ name: "Drift Vale", group })).not.toContain("<a");
    expect(html).not.toContain("discord.com/channels");
  });
});

describe("offers a group only for the same game and platform", () => {
  const open = { data: groups.states.open };

  it.each([
    ["A", "open"],
    ["B", "open"],
    ["C", "none"],
    ["D", "none"],
    ["E", "none"],
  ])("case %s gets %s", (name, state) => {
    expect(visit(caseUrl(name), open).group.state).toBe(state);
  });

  it("never gives the namesake's offer Drift Vale's group", () => {
    const e = found(
      examples.match.find((m) => m.case === "E"),
      "E",
    );
    const crossed = visit(`/games/drift-vale?offer=xbox:${e.productId}&region=us`, open);
    expect(crossed.offer?.state).toBe("not_listed");
    expect(crossed.group).toEqual({ state: "none" });
  });
});

describe("offers no opening the host did not approve", () => {
  const base = found(groups.states.open[0], "open listing");
  const at = caseUrl("A");

  it.each([
    ["an unapproved post", { ...base, hostApproved: false }],
    ["a closed post", { ...base, status: "closed" }],
    ["a link outside Discord", { ...base, destination: "https://example.test/lfg" }],
  ])("%s", (_, listing) => {
    expect(visit(at, { data: [listing] }).group).toEqual({ state: "none" });
  });

  it("never derives a place from online or member counts", () => {
    const counts = { memberCount: 900, onlineCount: 42, presenceCount: 42 };
    expect(visit(at, { data: [], ...counts }).group).toEqual({ state: "none" });
    const { places: _, taken: __, ...noSeats } = base;
    expect(visit(at, { data: [{ ...noSeats, ...counts }] }).group).toEqual({ state: "none" });
  });
});
