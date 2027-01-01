import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AccountGame } from "../src/games/account-lists";
import { recommendGames } from "../src/games/recommendations";

const game = (igdbId: number, slug: string): AccountGame => ({ igdbId, slug, name: slug });
const first = {
  memberId: "sample-a",
  authorized: true,
  wishlist: [game(3, "kestrel-run")],
  ignored: [game(4, "quiet-harbor")],
  owned: { complete: true as const, games: [game(5, "lantern-moor")] },
  hidden: [game(6, "ember-ward")],
};
const second = {
  memberId: "sample-b",
  authorized: true,
  wishlist: [game(7, "cloud-bridge")],
  ignored: [],
  owned: { complete: true as const, games: [] },
  hidden: [],
};
const observedAt = "2026-12-01T12:00:00.000Z";
const catalog = {
  observedAt: new Date(observedAt),
  genres: new Map([
    [3, ["Racing", "Arcade"]],
    [4, ["Racing", "Puzzle"]],
    [5, ["Racing", "Puzzle"]],
    [6, ["Arcade", "Puzzle"]],
    [7, ["Strategy"]],
    [8, ["Racing", "Racing"]],
    [9, ["Arcade", "Racing"]],
    [10, ["Puzzle"]],
    [11, ["Strategy"]],
  ]),
};

describe("private wishlist recommendations", () => {
  it("ranks new games by distinct wishlist genres and gives only the observed reasons", () => {
    expect(recommendGames(first.memberId, first, catalog)).toStrictEqual({
      evidence: "complete",
      observedAt,
      matches: [
        { igdbId: 9, sharedGenres: ["Arcade", "Racing"] },
        { igdbId: 8, sharedGenres: ["Racing"] },
      ],
    });
  });

  it("discards stale preferences on sign-out, account switch and withdrawal", () => {
    expect(recommendGames(first.memberId, first, catalog)?.matches).toHaveLength(2);
    const stale = {
      ...first,
      get wishlist(): AccountGame[] {
        throw new Error("Read a private wishlist without permission");
      },
    };
    expect(recommendGames(null, stale, catalog)).toBeNull();
    expect(recommendGames(second.memberId, stale, catalog)).toBeNull();
    expect(recommendGames(first.memberId, { ...first, authorized: false }, catalog)).toBeNull();
    expect(recommendGames(second.memberId, null, catalog)).toBeNull();
    expect(recommendGames(second.memberId, second, catalog)).toStrictEqual({
      evidence: "complete",
      observedAt,
      matches: [{ igdbId: 11, sharedGenres: ["Strategy"] }],
    });
  });

  it("keeps one member's lists out of the next member's answer from the same catalog", () => {
    const firstMatches = [
      { igdbId: 9, sharedGenres: ["Arcade", "Racing"] },
      { igdbId: 8, sharedGenres: ["Racing"] },
    ];
    // Games 3 to 6 are on the first member's lists, so a missing one would give those lists away.
    const next = { ...second, wishlist: [game(9, "copper-trail")] };
    const nextMatches = [
      { igdbId: 3, sharedGenres: ["Racing", "Arcade"] },
      { igdbId: 4, sharedGenres: ["Racing"] },
      { igdbId: 5, sharedGenres: ["Racing"] },
      { igdbId: 6, sharedGenres: ["Arcade"] },
      { igdbId: 8, sharedGenres: ["Racing"] },
    ];
    const unknown = { ...second, memberId: "sample-c", wishlist: [] };

    expect(recommendGames(first.memberId, first, catalog)?.matches).toStrictEqual(firstMatches);
    expect(recommendGames(null, first, catalog)).toBeNull();
    expect(recommendGames(next.memberId, next, catalog)?.matches).toStrictEqual(nextMatches);
    expect(recommendGames(unknown.memberId, unknown, catalog)).toStrictEqual({
      evidence: "unknown",
      matches: [],
    });
    expect(recommendGames(first.memberId, first, catalog)?.matches).toStrictEqual(firstMatches);
  });

  it("distinguishes known nonmatches from missing preferences or undated evidence", () => {
    const genres = new Map([
      [3, ["Racing"]],
      [10, ["Puzzle"]],
    ]);
    expect(recommendGames(first.memberId, first, { ...catalog, genres })).toStrictEqual({
      evidence: "complete",
      observedAt,
      matches: [],
    });
    const unknown = { evidence: "unknown", matches: [] };
    expect(recommendGames(first.memberId, first, null)).toStrictEqual(unknown);
    expect(
      recommendGames(first.memberId, first, { ...catalog, observedAt: new Date(NaN) }),
    ).toStrictEqual(unknown);
    expect(recommendGames(first.memberId, { ...first, wishlist: [] }, catalog)).toStrictEqual(
      unknown,
    );
    genres.delete(3);
    expect(recommendGames(first.memberId, first, { ...catalog, genres })).toStrictEqual(unknown);
  });

  it("keeps a supported match when another candidate lacks genre evidence", () => {
    const genres = new Map(catalog.genres);
    genres.set(9, []);
    expect(recommendGames(first.memberId, first, { ...catalog, genres })).toStrictEqual({
      evidence: "partial",
      observedAt,
      matches: [{ igdbId: 8, sharedGenres: ["Racing"] }],
    });
  });

  it("marks recommendations partial when the owned Steam list is cut off", () => {
    const cutOff = { ...first, owned: { complete: false as const, shown: first.owned.games } };
    expect(recommendGames(first.memberId, cutOff, catalog)).toStrictEqual({
      evidence: "partial",
      observedAt,
      matches: [
        { igdbId: 9, sharedGenres: ["Arcade", "Racing"] },
        { igdbId: 8, sharedGenres: ["Racing"] },
      ],
    });
  });

  it("explains the next member's matches only by their own wishlist genres", () => {
    // Games 4 to 6 also have a genre the first member wants, which must not appear as a reason.
    const next = { ...second, wishlist: [game(10, "puzzle-loft")] };

    expect(recommendGames(first.memberId, first, catalog)?.matches).toHaveLength(2);
    expect(recommendGames(next.memberId, next, catalog)?.matches).toStrictEqual([
      { igdbId: 4, sharedGenres: ["Puzzle"] },
      { igdbId: 5, sharedGenres: ["Puzzle"] },
      { igdbId: 6, sharedGenres: ["Puzzle"] },
    ]);
  });

  it("labels each member's evidence by their own wishlist", () => {
    // The catalog has no genres for game 12, so only the member who wants it has partial evidence.
    const missing = { ...first, wishlist: [...first.wishlist, game(12, "unlisted-game")] };

    expect(recommendGames(missing.memberId, missing, catalog)?.evidence).toBe("partial");
    expect(recommendGames(second.memberId, second, catalog)?.evidence).toBe("complete");
    expect(recommendGames(missing.memberId, missing, catalog)?.evidence).toBe("partial");
  });

  it("blocks wiring the first page caller without account-switch and cache-isolation tests", () => {
    const callers = globSync(["src/**/*.{ts,tsx,js,mjs}", "web/src/**/*.{ts,tsx,js,mjs,svelte}"])
      .filter((file) => file !== "src/games/recommendations.ts")
      .filter((file) => /\brecommendGames\b/.test(readFileSync(file, "utf8")));
    expect(
      callers,
      "The first page or route calling recommendGames must add tests proving (1) a late response for a previous member after account switch or sign-out is not shown, and (2) no shared or browser cache serves one member's response to another (see #3751).",
    ).toEqual([]);
  });
});
