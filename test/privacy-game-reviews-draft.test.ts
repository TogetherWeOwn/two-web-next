// Pins the staged game-review privacy text (docs/privacy-drafts/game-reviews.md)
// to the code it describes, so the draft cannot drift before it is folded in.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  MIN_REVIEWS_FOR_SCORE,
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

it("states the published-review threshold for the average rating", () => {
  expect(text).toContain(`only once at least ${MIN_REVIEWS_FOR_SCORE} reviews are published`);
});

it("describes deletion the schema actually cascades", () => {
  expect(migration.match(/ON DELETE cascade/g)).toHaveLength(4);
  expect(text).toContain("Deleting a review removes it and every report on it at once.");
});
