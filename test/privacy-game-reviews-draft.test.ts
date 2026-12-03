// Pins the staged game-review privacy text (docs/privacy-drafts/game-reviews.md)
// to the code it describes, so the draft cannot drift before it is folded in.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  MIN_REVIEWS_FOR_SCORE,
  PUBLIC_REVIEWS_LIMIT,
  parseReviewInput,
  REVIEW_REPORT_REASONS,
} from "../src/games/reviews";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const draft = read("docs/privacy-drafts/game-reviews.md");
const migration = read("drizzle/1049_game-reviews.sql");
const text = draft.replace(/\s+/g, " ");

it("states the rating range, text cap and consent the write parser enforces", () => {
  expect(text).toContain("rate a game in our catalog from 1 to 5");
  expect(text).toContain("written review of up to 2,000 characters");
  expect(parseReviewInput({ rating: 5, body: "x".repeat(2000), consent: true })).not.toBeNull();
  expect(parseReviewInput({ rating: 5, body: "x".repeat(2001), consent: true })).toBeNull();
  expect(parseReviewInput({ rating: 0, consent: true })).toBeNull();
  expect(parseReviewInput({ rating: 6, consent: true })).toBeNull();
  expect(parseReviewInput({ rating: 3 })).toBeNull();
});

it("names exactly the report reasons the code accepts", () => {
  const listed = `(${REVIEW_REPORT_REASONS.slice(0, -1).join(", ")} or ${REVIEW_REPORT_REASONS.at(-1)})`;
  expect(text).toContain(`one fixed reason ${listed}`);
});

it("states the public feed size and the published-review threshold for the average", () => {
  expect(text).toContain(`can see the newest ${PUBLIC_REVIEWS_LIMIT} approved reviews`);
  expect(text).toContain(`Once at least ${MIN_REVIEWS_FOR_SCORE} reviews of a game are published`);
});

it("describes deletion the schema actually cascades", () => {
  // Each relationship the deletion text relies on must cascade, not just any four.
  for (const [table, column, target] of [
    ["game_review_reports", "review_id", '"game_reviews"("id")'],
    ["game_review_reports", "reporter_id", '"users"("id")'],
    ["game_reviews", "member_id", '"users"("id")'],
    ["game_reviews", "igdb_id", '"games"("igdb_id")'],
  ]) {
    const fk = migration
      .split("\n")
      .find((line) => line.startsWith(`ALTER TABLE "${table}"`) && line.includes(`("${column}")`));
    expect(fk, `${table}.${column}`).toContain(`REFERENCES "public".${target} ON DELETE cascade`);
  }
  expect(text).toContain("deleting it removes every report on it at once.");
});
