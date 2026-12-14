import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type GroupOpening, groupOpening, LISTING_FRESH_MS } from "../src/games/group-opening";
import { offerFromUrl, offerKey, selectedOffer } from "../src/games/offer-selection";
import examples from "./fixtures/two/examples.json";
import friday from "./fixtures/two/friday.json";
import groups from "./fixtures/two/groups.json";
import { htmlText } from "./helpers/html-text";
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
// W2's page visits happen just after B1's joins were checked.
const W2_NOW = new Date("2026-12-01T12:05:00.000Z");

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
function visit(url: string, feed: unknown, now = W2_NOW) {
  const parsed = new URL(url, WEB);
  const game = found(gameBySlug.get(parsed.pathname.replace(/^\/games\//, "")), url);
  const selection = found(offerFromUrl(parsed, game.id) ?? undefined, url);
  const prices = recorded.find((r) => r.path === `/v1/games/${game.id}/prices?region=us`)?.body;
  const offer = selectedOffer(prices, selection, labels);
  return { game, offer, group: groupOpening(feed, game.id, offer, now) };
}

let renderOffer: (props: Record<string, unknown>) => string;
let renderGroup: (props: Record<string, unknown>) => string;
const cleanups: Array<() => void> = [];
const views = process.env.W2_VIEWS_DIR;
const sums: string[] = [];
const returnViews = process.env.W3_VIEWS_DIR;
const returnSums: string[] = [];

async function page(url: string, feed: unknown, now = W2_NOW) {
  const { game, offer, group } = visit(url, feed, now);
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
  if (returnViews) writeFileSync(join(returnViews, "SHA256SUMS"), returnSums.join(""));
});

const text = (html: string) => htmlText(html).replace(/ ([.,:)])/g, "$1");

function writeView(dir: string, into: string[], name: string, html: string, record: unknown) {
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of [
    [`${name}.html`, html],
    [`${name}.json`, JSON.stringify(record, null, 2)],
  ] as const) {
    writeFileSync(join(dir, file), body);
    into.push(`${createHash("sha256").update(body).digest("hex")}  ${file}\n`);
  }
}

function save(state: State, html: string, expected: string, group: GroupOpening, shown: string) {
  if (views) writeView(views, sums, state, html, { expected, group, shown });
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

describe("W3 Friday return to Drift Vale after Tuesday's group closed", () => {
  // Alex saved the PC game page on Tuesday; every Friday visit reopens that same link.
  const tuesdayLink = caseUrl("A");
  const tuesday = friday.tuesday;
  type Case = keyof typeof friday.cases;

  /** Each case starts from its own feed: Tuesday's closed group, the decoys, then the case's groups. */
  async function returnVisit(name: Case, index = 0) {
    const step = found(friday.cases[name].visits[index], `${name} visit ${index}`);
    const feed = { data: [tuesday, ...friday.decoys, ...step.groups] };
    const now = new Date(step.at);
    const result = await page(tuesdayLink, feed, now);
    return { ...result, now };
  }

  function promise(group: GroupOpening) {
    if (group.state === "open")
      return `${group.open} of ${group.places} places open, link to ${group.destination}`;
    if (group.state === "full") return "full, no place promised, no link";
    return "no group listed, no place promised";
  }

  function saveReturn(
    name: string,
    story: string,
    expected: string,
    visited: Awaited<ReturnType<typeof returnVisit>>,
  ) {
    if (!returnViews) return;
    const { group, html, shown, now } = visited;
    writeView(returnViews, returnSums, name, html, {
      story,
      url: tuesdayLink,
      at: now.toISOString(),
      displayedGame: html.match(/Players for ([^<]+)<\/h2>/)?.[1] ?? null,
      groupId: group.state === "none" ? null : group.id,
      expected,
      actual: promise(group),
      group,
      shown,
    });
  }

  /** Nothing a Friday page shows may name a player, Tuesday's group, a private group or another game. */
  function discloses(html: string) {
    return /Alex|Jo\b|Sam|Tuesday run|lfg-w3-tue|invite-only|namesake|9000000000000000(40|41|42)/.exec(
      html,
    )?.[0];
  }

  it("Jo has a new open group: the current game and a working link", async () => {
    const visited = await returnVisit("jo-open");
    const expected = "Drift Vale, lfg-w3-fri-jo, 3 of 4 places open, link to its Discord post";
    saveReturn("jo-open", friday.cases["jo-open"].story, expected, visited);
    expect(visited.group).toMatchObject({
      state: "open",
      id: "lfg-w3-fri-jo",
      open: 3,
      destination:
        "https://discord.com/channels/900000000000000001/900000000000000002/900000000000000050",
    });
    expect(visited.shown).toContain(
      "Players for Drift Vale Drift Vale Friday run: a PC group for Drift Vale",
    );
    expect(visited.html).toContain(
      'href="https://discord.com/channels/900000000000000001/900000000000000002/900000000000000050"',
    );
    expect(discloses(visited.html)).toBeUndefined();
  });

  it("Sam has a new open group: the same game although the players differ", async () => {
    const visited = await returnVisit("sam-open");
    const expected = "Drift Vale, lfg-w3-fri-sam, 2 of 3 places open, link to its Discord post";
    saveReturn("sam-open", friday.cases["sam-open"].story, expected, visited);
    expect(visited.group).toMatchObject({
      state: "open",
      id: "lfg-w3-fri-sam",
      open: 2,
      places: 3,
    });
    expect(visited.shown).toContain("Drift Vale late crew: a PC group for Drift Vale");
    expect(discloses(visited.html)).toBeUndefined();
  });

  it("the group fills after Alex opens the page: the next visit shows it full", async () => {
    const first = await returnVisit("fills", 0);
    const next = await returnVisit("fills", 1);
    saveReturn(
      "fills-first",
      friday.cases.fills.story,
      "Drift Vale, lfg-w3-fri-jo, 1 of 2 open, no place held",
      first,
    );
    saveReturn(
      "fills-next",
      friday.cases.fills.story,
      "Drift Vale, lfg-w3-fri-jo, full, no link",
      next,
    );
    expect(first.group).toMatchObject({ state: "open", id: "lfg-w3-fri-jo", open: 1 });
    expect(first.shown).toContain(
      "The site holds no place. Discord confirms or refuses your place",
    );
    expect(next.group).toMatchObject({ state: "full", id: "lfg-w3-fri-jo" });
    expect(next.html).not.toContain("discord.com/channels");
    expect(discloses(first.html + next.html)).toBeUndefined();
  });

  it("Alex reopens Tuesday's link: no promise of an open place", async () => {
    const visited = await returnVisit("tuesday-link");
    saveReturn(
      "tuesday-link",
      friday.cases["tuesday-link"].story,
      "Drift Vale, no group, no place promised",
      visited,
    );
    expect(visited.group).toEqual({ state: "none" });
    expect(visited.shown).toBe("Players for Drift Vale No open group is listed for Drift Vale.");
    expect(discloses(visited.html)).toBeUndefined();
  });

  it("Friday's only session is cancelled: no available group", async () => {
    const visited = await returnVisit("cancelled");
    saveReturn(
      "cancelled",
      friday.cases.cancelled.story,
      "Drift Vale, no group, no place promised (P2a open)",
      visited,
    );
    expect(visited.group).toEqual({ state: "none" });
    expect(visited.html).not.toContain("discord.com/channels");
    expect(discloses(visited.html)).toBeUndefined();
  });
});

describe("W3 freshness: a stale link or listing promises no place", () => {
  const at = caseUrl("A");
  const now = new Date("2026-12-11T18:00:00.000Z");
  const jo = found(friday.cases["jo-open"].visits[0]?.groups[0], "Jo's listing");
  const ms = (offset: number) => new Date(now.getTime() + offset).toISOString();

  it("Tuesday's link with Tuesday's group still marked open after it started", () => {
    const leftOpen = { ...friday.tuesday, status: "open", taken: 1, checkedAt: ms(-60_000) };
    expect(visit(at, { data: [leftOpen] }, now).group).toEqual({ state: "none" });
  });

  it.each([
    ["checked exactly at the limit", ms(-LISTING_FRESH_MS), ms(3_600_000), "open"],
    ["checked just past the limit", ms(-LISTING_FRESH_MS - 1), ms(3_600_000), "none"],
    ["checked this instant", ms(0), ms(3_600_000), "open"],
    ["checked a moment from now", ms(1), ms(3_600_000), "none"],
    ["starting this instant", ms(-60_000), ms(0), "none"],
    ["starting a moment from now", ms(-60_000), ms(1), "open"],
    ["with an unreadable check time", "soon", ms(3_600_000), "none"],
  ])("a listing %s", (_, checkedAt, startsAt, state) => {
    expect(visit(at, { data: [{ ...jo, checkedAt, startsAt }] }, now).group.state).toBe(state);
  });

  it("picks the earliest start by instant, whatever the offset", () => {
    const earlier = { ...jo, id: "lfg-w3-offset", startsAt: "2026-12-11T21:00:00+02:00" };
    expect(visit(at, { data: [jo, earlier] }, now).group).toMatchObject({ id: "lfg-w3-offset" });
  });

  it("skips a stale listing for the next fresh one", () => {
    const stale = { ...jo, id: "lfg-w3-stale", checkedAt: ms(-LISTING_FRESH_MS - 1) };
    const later = { ...jo, startsAt: ms(7_200_000) };
    expect(visit(at, { data: [stale, later] }, now).group).toMatchObject({
      state: "open",
      id: "lfg-w3-fri-jo",
    });
  });
});
