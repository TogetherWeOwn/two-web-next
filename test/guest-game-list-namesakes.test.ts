import { parse } from "parse5";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type GuestGame, guestGameKey } from "../src/games/guest-games";
import { gameOfferHref } from "../src/games/offer-selection";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

// Saved games that read alike: each row, its Remove name and its copy choice carry the same
// detail, so a visitor can pick the intended game by what they see.
const game = (slug: string, productId: string, edition = "Standard"): GuestGame => ({
  store: "xbox",
  productId,
  region: "us",
  slug,
  name: "Drift Vale",
  edition,
  platform: "PC",
});
const A = game("drift-vale", "9NDRIFTVALEA");
const B = game("drift-vale", "9NDRIFTVALEB", "Deluxe");
const C = game("drift-vale", "9NDRIFTVALEC");
const E = game("drift-vale-2", "9NNAMESAKEE0");

let render: RenderPage;
let cleanup = () => {};
beforeAll(async () => {
  ({ renderPage: render, cleanup } = await createKitSsrRenderer(
    "web/src/lib/GuestGameList.svelte",
  ));
}, 120_000);
afterAll(() => cleanup());

type Node = Parameters<typeof elements>[0];
function one(root: Node, test: (el: ReturnType<typeof elements>[number]) => boolean) {
  const found = elements(root).find(test);
  if (!found) throw new Error("missing control");
  return found;
}

/** What a visitor can read and choose, keyed by the hidden offer each control carries. */
function controls(games: GuestGame[]) {
  const doc = parse(render({}, { games, persisted: true, member: true }));
  const rows = elements(doc)
    .filter((el) => el.tagName === "li")
    .map((li) => {
      const link = one(li, (el) => el.tagName === "a");
      const offer = one(li, (el) => attr(el, "name") === "offer");
      const remove = one(li, (el) => el.tagName === "button");
      return {
        offer: attr(offer, "value"),
        text: textOf(li)
          .replace(/\s+/g, " ")
          .replace(/ Remove$/, "")
          .trim(),
        href: attr(link, "href"),
        remove: attr(remove, "aria-label"),
      };
    });
  const choices = elements(doc)
    .filter((el) => el.tagName === "label")
    .map((label) => ({
      offer: attr(
        one(label, (el) => el.tagName === "input"),
        "value",
      ),
      text: textOf(label).replace(/\s+/g, " ").trim(),
    }));
  return { rows, choices };
}

describe("saved games that read alike", () => {
  it("keeps the ordinary labels when every game reads differently", () => {
    const { rows, choices } = controls([A, B]);
    expect(rows.map((r) => [r.text, r.remove])).toEqual([
      ["Drift Vale Standard · PC", "Remove Drift Vale Standard · PC"],
      ["Drift Vale Deluxe · PC", "Remove Drift Vale Deluxe · PC"],
    ]);
    expect(choices.map((c) => c.text)).toEqual([
      "Drift Vale (Standard · PC)",
      "Drift Vale (Deluxe · PC)",
    ]);
  });

  it("names each namesake's own game page in its row, Remove name and copy choice", () => {
    const { rows, choices } = controls([A, B, E]);
    for (const namesake of [A, E]) {
      const page = `/games/${namesake.slug}`;
      const detail = `Standard · PC · ${page}`;
      const row = rows.find((r) => r.offer === guestGameKey(namesake));
      expect(row).toEqual({
        offer: guestGameKey(namesake),
        text: `Drift Vale ${detail}`,
        href: gameOfferHref(namesake.slug, namesake),
        remove: `Remove Drift Vale ${detail}`,
      });
      expect(row?.href?.startsWith(`${page}?`)).toBe(true);
      expect(choices.find((c) => c.offer === guestGameKey(namesake))?.text).toBe(
        `Drift Vale (${detail})`,
      );
    }
    expect(rows.find((r) => r.offer === guestGameKey(B))?.text).toBe("Drift Vale Deluxe · PC");
    expect(new Set(choices.map((c) => c.text)).size).toBe(3);
    expect(new Set(rows.map((r) => r.remove)).size).toBe(3);
  });

  it("names the store and product when namesakes share a game page", () => {
    const { rows, choices } = controls([A, C]);
    expect(rows.map((r) => [r.offer, r.text, r.href])).toEqual([
      [guestGameKey(A), "Drift Vale Standard · PC · Xbox 9NDRIFTVALEA", gameOfferHref(A.slug, A)],
      [guestGameKey(C), "Drift Vale Standard · PC · Xbox 9NDRIFTVALEC", gameOfferHref(C.slug, C)],
    ]);
    expect(choices.map((c) => c.text)).toEqual([
      "Drift Vale (Standard · PC · Xbox 9NDRIFTVALEA)",
      "Drift Vale (Standard · PC · Xbox 9NDRIFTVALEC)",
    ]);
  });

  it("adds the region only to a product saved in more than one", () => {
    const uk = { ...A, region: "gb" };
    expect(controls([A, uk, B]).rows.map((r) => r.text)).toEqual([
      "Drift Vale Standard · PC · US",
      "Drift Vale Standard · PC · GB",
      "Drift Vale Deluxe · PC",
    ]);
    const { rows, choices } = controls([A, uk, C]);
    expect(rows.map((r) => r.text)).toEqual([
      "Drift Vale Standard · PC · Xbox 9NDRIFTVALEA · US",
      "Drift Vale Standard · PC · Xbox 9NDRIFTVALEA · GB",
      "Drift Vale Standard · PC · Xbox 9NDRIFTVALEC",
    ]);
    expect(new Set(rows.map((r) => r.remove)).size).toBe(3);
    expect(new Set(choices.map((c) => c.text)).size).toBe(3);
  });

  it("gives each game the same detail whatever the order", () => {
    const byOffer = (games: GuestGame[]) => {
      const { rows, choices } = controls(games);
      return Object.fromEntries(
        rows.map((r) => [
          r.offer,
          [r.text, r.remove, choices.find((c) => c.offer === r.offer)?.text],
        ]),
      );
    };
    expect(byOffer([E, C, B, A])).toEqual(byOffer([A, B, C, E]));
    const mixed = byOffer([A, C, E]);
    expect(mixed[guestGameKey(E)]?.[0]).toBe("Drift Vale Standard · PC · /games/drift-vale-2");
    expect(mixed[guestGameKey(A)]?.[0]).toBe("Drift Vale Standard · PC · Xbox 9NDRIFTVALEA");
    expect(mixed[guestGameKey(C)]?.[0]).toBe("Drift Vale Standard · PC · Xbox 9NDRIFTVALEC");
  });
});
