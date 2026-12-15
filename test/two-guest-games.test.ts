import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccountGameLists, GameListKind } from "../src/games/account-lists";
import {
  copyGuestGames,
  type GuestCopyAccount,
  type GuestGame,
  guestGames,
} from "../src/games/guest-games";
import { offerKey, selectedOffer } from "../src/games/offer-selection";
import examples from "./fixtures/two/examples.json";
import { htmlText } from "./helpers/html-text";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

// W5: a visitor keeps editions in this browser only; an account gets them only on request.
const views = process.env.W5_VIEWS_DIR;
const saved: string[] = [];
function save(file: string, body: string) {
  if (!views) return;
  mkdirSync(dirname(join(views, file)), { recursive: true });
  writeFileSync(join(views, file), body);
  saved.push(`${createHash("sha256").update(body).digest("hex")}  ${file}\n`);
}

const text = htmlText;

/** A1 case A or B as the game page would save it: W1's selected offer, keyed by offerKey. */
function edition(name: "A" | "B" | "E"): GuestGame {
  const s = examples.match.find((m) => m.case === name);
  const game = examples.games.find((g) => g.id === s?.gameId);
  if (!s || !game) throw new Error(`missing case ${name}`);
  const body = {
    data: {
      id: s.gameId,
      offers: [{ ...s, status: "priced", price: { currency: "USD", exponent: 2, finalMinor: 0 } }],
    },
  };
  const offer = selectedOffer(body, s);
  return {
    store: s.store,
    productId: s.productId,
    region: s.region,
    slug: game.slug,
    name: game.name,
    edition: offer?.edition ?? null,
    platform: offer?.platform ?? null,
  };
}
const [A, B, E] = [edition("A"), edition("B"), edition("E")];

/** One browser profile's site storage; `clear` is "clear site data". */
const profile = () => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    clear: () => items.clear(),
  };
};
const blocked = () => {
  throw new DOMException("The operation is insecure.", "SecurityError");
};
const full = () => ({
  getItem: () => null,
  setItem: () => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  },
});

/** A simulated account store with the real one's keys: one row per (member, game). */
function simulatedAccount(members: string[]) {
  const catalog = examples.games.map((g, i) => ({ igdbId: 9001 + i, slug: g.slug, name: g.name }));
  const users = new Set(members);
  const rows = new Map<string, { memberId: string; igdbId: number; list: GameListKind }>();
  const calls: unknown[][] = [];
  const byId = (id: number) => catalog.find((g) => g.igdbId === id);
  const lists = (memberId: string): Pick<AccountGameLists, GameListKind | "hidden"> => {
    const mine = [...rows.values()].filter((r) => r.memberId === memberId);
    const on = (list: GameListKind) =>
      mine.filter((r) => r.list === list).flatMap((r) => byId(r.igdbId) ?? []);
    return { wishlist: on("wishlist"), ignored: on("ignored"), hidden: [] };
  };
  const account: GuestCopyAccount = {
    read: async (memberId) => (calls.push(["read", memberId]), lists(memberId)),
    find: async (slug) => (
      calls.push(["find", slug]), catalog.find((g) => g.slug === slug)?.igdbId ?? null
    ),
    add: async (memberId, igdbId) => {
      calls.push(["add", memberId, igdbId]);
      if (!users.has(memberId) || !byId(igdbId)) return "refused";
      if (rows.has(`${memberId}:${igdbId}`)) return "kept";
      rows.set(`${memberId}:${igdbId}`, { memberId, igdbId, list: "wishlist" });
      return "added";
    },
  };
  const add = (memberId: string, slug: string, list: GameListKind) => {
    const game = catalog.find((g) => g.slug === slug);
    if (game) rows.set(`${memberId}:${game.igdbId}`, { memberId, igdbId: game.igdbId, list });
  };
  const state = () => ({
    users: [...users].sort(),
    rows: [...rows.values()].sort((a, b) => a.igdbId - b.igdbId),
  });
  const page = (memberId: string): AccountGameLists => ({
    ...lists(memberId),
    owned: [],
    alerts: {},
    unpriced: [],
  });
  return { account, calls, add, state, page };
}

const MEMBER = "synthetic-member-w5";
let guestView: RenderPage;
let accountView: RenderPage;
let cleanups: (() => void)[] = [];
const guest = (list: { games: readonly GuestGame[]; persisted: boolean }, member = false) =>
  guestView({}, { ...list, member });

beforeAll(async () => {
  const g = await createKitSsrRenderer("web/src/lib/GuestGameList.svelte");
  const a = await createKitSsrRenderer("web/src/lib/AccountGameLists.svelte");
  guestView = g.renderPage;
  accountView = a.renderPage;
  cleanups = [g.cleanup, a.cleanup];
});
afterAll(() => {
  for (const cleanup of cleanups) cleanup();
  if (views) writeFileSync(join(views, "SHA256SUMS"), saved.join(""));
});

describe("guest list in one browser profile", () => {
  it("keeps two editions of one game by offer, across close and reopen, and removes the right one", () => {
    const first = profile();
    expect(A.name).toBe(B.name);
    expect(guestGames(() => first).read()).toEqual({ games: [], persisted: true });
    save("guest/1-fresh.html", guest(guestGames(() => first).read()));

    const tab = guestGames(() => first);
    tab.save(A);
    const both = tab.save(B);
    expect(both.games.map(offerKey)).toEqual(["xbox:9NDRIFTVALEA", "xbox:9NDRIFTVALEB"]);
    expect(tab.save(A).games).toHaveLength(2);
    save("guest/2-two-editions.html", guest(both));

    const reopened = guestGames(() => first);
    expect(reopened.read()).toEqual(both);
    const html = guest(reopened.read());
    save("guest/3-reopened.html", html);
    expect(text(html)).toContain("Drift Vale Standard · PC Remove");
    expect(text(html)).toContain("Drift Vale Deluxe · PC Remove");
    expect(html).toContain('href="/games/drift-vale?offer=xbox%3A9NDRIFTVALEB&amp;region=us"');

    reopened.remove(offerKey(A));
    const after = guestGames(() => first).read();
    expect(after.games).toEqual([B]);
    const left = guest(after);
    save("guest/4-after-remove.html", left);
    expect(text(left)).toContain("Deluxe · PC");
    expect(text(left)).not.toContain("Standard");
  });

  it("starts empty in a second profile and after clearing site data", () => {
    const first = profile();
    guestGames(() => first).save(A);
    guestGames(() => first).save(E);
    const second = guestGames(() => profile()).read();
    expect(second).toEqual({ games: [], persisted: true });
    save("guest/5-second-profile.html", guest(second));

    first.clear();
    const cleared = guestGames(() => first).read();
    expect(cleared.games).toEqual([]);
    const html = guest(cleared);
    save("guest/6-cleared-site-data.html", html);
    expect(text(html)).toContain("No saved games in this browser.");
  });

  it.each([
    ["blocked", blocked],
    ["full", full],
  ])("stays usable and says the save did not persist when storage is %s", (name, storage) => {
    const tab = guestGames(storage);
    expect(tab.read()).toEqual({ games: [], persisted: name === "full" });
    const kept = tab.save(B);
    expect(kept).toEqual({ games: [], persisted: false });
    const html = guest(kept);
    save(`guest/7-storage-${name}.html`, html);
    expect(html).toContain('role="status"');
    expect(text(html)).toContain(
      "Your save did not persist, so nothing is saved in this browser. It may be blocking cookies for this site.",
    );
    expect(guestGames(storage).read().games).toEqual([]);
    expect(text(guest({ games: [B], persisted: true }))).not.toContain("did not persist");
  });

  it("never claims the list follows the visitor to other browsers or devices", () => {
    const shown = text(guest({ games: [A, B], persisted: true }, true));
    expect(shown).toContain(
      "Only this browser keeps this list. Other browsers and devices do not see it.",
    );
    expect(shown).not.toMatch(/\bsync|follows? you|across (all )?(your )?devices|any device/i);
  });
});

describe("copying the guest list to a simulated account", () => {
  const browser = () => {
    const storage = profile();
    const tab = guestGames(() => storage);
    for (const game of [A, B, E]) tab.save(game);
    return tab;
  };

  it("offers the copy on sign-in with nothing chosen and changes nothing until asked", () => {
    const sim = simulatedAccount([MEMBER]);
    const html = guest(browser().read(), true);
    save("account/1-sign-in-offer.html", html);
    expect(text(html)).toContain("Copy to your account?");
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(sim.calls).toEqual([]);
    expect(text(guest(browser().read()))).not.toContain("Copy to your account?");
  });

  it("copies each chosen game once, even when accepted twice in separate runs", async () => {
    const sim = simulatedAccount([MEMBER]);
    sim.add(MEMBER, "kestrel-run", "ignored");
    const before = sim.state();
    const chosen = new Set([offerKey(A), offerKey(B), offerKey(E)]);

    const run1 = await copyGuestGames(sim.account, MEMBER, browser().read().games, chosen);
    expect(run1).toEqual({ copied: ["drift-vale", "drift-vale-2"], kept: [], failed: [] });
    const afterRun1 = sim.state();
    const run2 = await copyGuestGames(sim.account, MEMBER, browser().read().games, chosen);
    expect(run2).toEqual({ copied: [], kept: [], failed: [] });
    const afterRun2 = sim.state();
    expect(afterRun2).toEqual(afterRun1);
    expect(afterRun2.rows).toEqual([
      { memberId: MEMBER, igdbId: 9001, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9002, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9003, list: "ignored" },
    ]);
    expect(afterRun2.users).toEqual(before.users);
    expect(sim.calls.filter(([op]) => op === "add")).toEqual([
      ["add", MEMBER, 9001],
      ["add", MEMBER, 9002],
    ]);
    expect(new Set(sim.calls.map(([op]) => op))).toEqual(new Set(["read", "find", "add"]));
    save(
      "account/2-accept-twice.json",
      `${JSON.stringify({ chosen: [...chosen], before, run1, afterRun1, run2, afterRun2, calls: sim.calls }, null, 2)}\n`,
    );
  });

  it("copies only the chosen edition's game", async () => {
    const sim = simulatedAccount([MEMBER]);
    const result = await copyGuestGames(
      sim.account,
      MEMBER,
      browser().read().games,
      new Set([offerKey(B)]),
    );
    expect(result.copied).toEqual(["drift-vale"]);
    expect(sim.state().rows).toEqual([{ memberId: MEMBER, igdbId: 9001, list: "wishlist" }]);
  });

  it("changes nothing on refusal", async () => {
    const sim = simulatedAccount([MEMBER]);
    sim.add(MEMBER, "kestrel-run", "wishlist");
    const tab = browser();
    const [account, list] = [sim.state(), tab.read()];
    expect(await copyGuestGames(sim.account, MEMBER, list.games, new Set())).toEqual({
      copied: [],
      kept: [],
      failed: [],
    });
    expect(sim.state()).toEqual(account);
    expect(sim.calls).toEqual([]);
    expect(tab.read()).toEqual(list);
    save(
      "account/3-refusal.json",
      `${JSON.stringify({ before: account, after: sim.state(), calls: sim.calls }, null, 2)}\n`,
    );
  });

  it("creates no account for an unknown member", async () => {
    const sim = simulatedAccount([MEMBER]);
    const all = new Set([offerKey(A), offerKey(E)]);
    const result = await copyGuestGames(sim.account, "no-such-member", browser().read().games, all);
    expect(result).toEqual({ copied: [], kept: [], failed: ["drift-vale", "drift-vale-2"] });
    expect(sim.state()).toEqual({ users: [MEMBER], rows: [] });
  });

  it("hides account-only games after sign-out", async () => {
    const sim = simulatedAccount([MEMBER]);
    const tab = browser();
    tab.remove(offerKey(E));
    await copyGuestGames(sim.account, MEMBER, tab.read().games, new Set([offerKey(A)]));
    sim.add(MEMBER, "kestrel-run", "wishlist");

    const signedIn =
      accountView({}, { lists: sim.page(MEMBER), notSaved: false }) + guest(tab.read(), true);
    save("account/4-signed-in.html", signedIn);
    expect(text(signedIn)).toContain("Kestrel Run");

    const signedOut = guest(tab.read());
    save("account/5-signed-out.html", signedOut);
    expect(text(signedOut)).not.toContain("Kestrel Run");
    expect(text(signedOut)).not.toContain("Copy to your account?");
    expect(text(signedOut)).toContain("Drift Vale Standard · PC");
    expect(text(signedOut)).toContain("Drift Vale Deluxe · PC");
  });
});
