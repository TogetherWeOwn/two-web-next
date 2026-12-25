import { parseFragment } from "parse5";
import { describe, expect, it } from "vitest";
import { renderProfile } from "./helpers/profile-view";
import type { MemberView } from "../src/profiles/store";
import { attr, elements } from "./helpers/kit-edit-controls";

const BIO_HINT_ID = "profile-bio-hint";
const BIO_COUNT_ID = "profile-bio-count";
const GAMES_HINT_ID = "profile-games-text-hint";
const GAMES_COUNT_ID = "profile-games-text-count";
const BIO_HINT_COPY = "Up to 1000 characters.";
const GAMES_HINT_COPY =
  "Up to 20 games, one per line: 80 characters per game, 1700 characters total.";

const APP_URL = "https://next.example.test";

const openingTag = (html: string, id: string): string | null =>
  html.match(new RegExp(`<([a-z]+)\\b[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? null;

const describedBy = (html: string, id: string): string | null =>
  openingTag(html, id)?.match(/aria-describedby="([^"]*)"/)?.[1] ?? null;

const nodeText = (html: string, id: string): string | null =>
  html.match(new RegExp(`<p\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</p>`))?.[1] ?? null;

const expectHintPair = (
  html: string,
  hintId: string,
  countId: string,
  hintCopy: string,
  countText: string,
  fieldId: string,
) => {
  const nodes = elements(parseFragment(html));
  const hint = nodes.find((node) => attr(node, "id") === hintId);
  const count = nodes.find((node) => attr(node, "id") === countId);
  const label = nodes.find((node) => attr(node, "id") === fieldId)?.parentNode;
  if (
    !hint ||
    !count ||
    !label ||
    !("tagName" in label) ||
    label.tagName !== "label" ||
    !label.parentNode
  ) {
    throw new Error(`Expected ${hintId}, ${countId} and a label for ${fieldId}`);
  }
  expect(hint.tagName).toBe("p");
  expect(attr(hint, "class")?.split(/\s+/)).toContain("profile-hint");
  expect(nodeText(html, hintId)).toBe(hintCopy);
  expect(count.tagName).toBe("p");
  expect(attr(count, "aria-live")).toBeUndefined();
  expect(attr(count, "role")).toBeUndefined();
  expect(nodeText(html, countId)).toBe(countText);

  const siblings = label.parentNode.childNodes.filter((node) => "tagName" in node);
  const labelIndex = siblings.indexOf(label);
  const pair = siblings.slice(labelIndex + 1, labelIndex + 3);
  expect(pair.map((node) => attr(node, "id"))).toEqual([hintId, countId]);
};

const expectNoMaxlength = (html: string, id: string) => {
  expect(openingTag(html, id), `${id} renders`).not.toBeNull();
  expect(openingTag(html, id)).not.toMatch(/maxlength/i);
};

const expectLabelErrorAdjacency = (html: string, errorId: string) => {
  const nodes = elements(parseFragment(html));
  const error = nodes.find((node) => attr(node, "id") === errorId);
  expect(error?.tagName).toBe("p");
  const siblings = error?.parentNode?.childNodes.filter((node) => "tagName" in node) ?? [];
  expect(siblings[siblings.indexOf(error!) - 1]?.tagName).toBe("label");
};

const KIT_MEMBER: MemberView = {
  id: "100000000000000001",
  username: "alice",
  avatar: null,
  bio: "Alice bio",
  games: ["Chess"],
  timezone: "Europe/London",
  leaderboardOptOut: false,
} as MemberView;

const kitProps = (overrides: Record<string, unknown> = {}) => ({
  member: KIT_MEMBER,
  stats: null,
  isOwner: true,
  isModerator: false,
  appUrl: APP_URL,
  joinResult: null,
  ...overrides,
});

describe("Kit profile editor: composition hints and counts", () => {
  it("bio control carries hint+count association, exact copy, initial count, no maxlength", () => {
    const html = renderProfile(kitProps());
    expect(describedBy(html, "profile-bio")).toBe(`${BIO_HINT_ID} ${BIO_COUNT_ID}`);
    expectHintPair(
      html,
      BIO_HINT_ID,
      BIO_COUNT_ID,
      BIO_HINT_COPY,
      "9 of 1000 characters",
      "profile-bio",
    );
    expectNoMaxlength(html, "profile-bio");
  });

  it("games control carries hint+count association, exact copy, initial count, no maxlength", () => {
    const html = renderProfile(kitProps());
    expect(describedBy(html, "profile-games-text")).toBe(`${GAMES_HINT_ID} ${GAMES_COUNT_ID}`);
    expectHintPair(
      html,
      GAMES_HINT_ID,
      GAMES_COUNT_ID,
      GAMES_HINT_COPY,
      "1 of 20 games, 5 of 1700 characters",
      "profile-games-text",
    );
    expectNoMaxlength(html, "profile-games-text");
  });

  it("initial counts follow the submitted values: emoji is one code point, dupes collapse", () => {
    const html = renderProfile(
      kitProps({
        values: {
          bio: "hi 🎮",
          games_text: "Go\nGo\n\nChess",
          timezone: "UTC",
          leaderboard_opt_out: false,
        },
      }),
    );
    expect(nodeText(html, BIO_COUNT_ID)).toBe("4 of 1000 characters");
    expect(nodeText(html, GAMES_COUNT_ID)).toBe("2 of 20 games, 12 of 1700 characters");
  });

  it("boundary values show the at-limit state with no over wording", () => {
    const gamesAtLimit = Array.from({ length: 20 }, (_, i) => `game${i}`);
    const html = renderProfile(
      kitProps({
        values: {
          bio: "a".repeat(1000),
          games_text: gamesAtLimit.join("\n"),
          timezone: "UTC",
          leaderboard_opt_out: false,
        },
      }),
    );
    expect(nodeText(html, BIO_COUNT_ID)).toBe("1000 of 1000 characters");
    expect(nodeText(html, GAMES_COUNT_ID)).toBe("20 of 20 games, 129 of 1700 characters");
  });

  it("field errors append after hint+count tokens; error adjacency to the label is preserved", () => {
    const html = renderProfile(
      kitProps({
        errors: {
          bio: "Keep your bio to 1000 characters or fewer.",
          games: "Add no more than 20 games.",
          timezone: "Choose a valid IANA timezone, e.g. America/Chicago.",
        },
        values: {
          bio: "hi 🎮",
          games_text: "Go\nGo\n\nChess",
          timezone: "Mars/Olympus",
          leaderboard_opt_out: false,
        },
      }),
    );
    expect(describedBy(html, "profile-bio")).toBe(
      `${BIO_HINT_ID} ${BIO_COUNT_ID} profile-bio-error`,
    );
    expect(describedBy(html, "profile-games-text")).toBe(
      `${GAMES_HINT_ID} ${GAMES_COUNT_ID} profile-games-text-error`,
    );
    expect(describedBy(html, "profile-timezone")).toBe(
      "profile-timezone-help profile-timezone-error",
    );
    expect(nodeText(html, BIO_COUNT_ID)).toBe("4 of 1000 characters");
    expect(nodeText(html, GAMES_COUNT_ID)).toBe("2 of 20 games, 12 of 1700 characters");
    expectLabelErrorAdjacency(html, "profile-bio-error");
    expectLabelErrorAdjacency(html, "profile-games-text-error");
  });

  it("unknown errors keep hints with no fabricated error association", () => {
    const html = renderProfile(
      kitProps({
        errors: {
          fields: "Only your bio, games, timezone and leaderboard setting can be changed.",
        },
        values: { bio: "", games_text: "", timezone: "", leaderboard_opt_out: false },
      }),
    );
    expect(describedBy(html, "profile-bio")).toBe(`${BIO_HINT_ID} ${BIO_COUNT_ID}`);
    expect(describedBy(html, "profile-games-text")).toBe(`${GAMES_HINT_ID} ${GAMES_COUNT_ID}`);
    expect(nodeText(html, BIO_HINT_ID)).toBe(BIO_HINT_COPY);
    expect(nodeText(html, GAMES_HINT_ID)).toBe(GAMES_HINT_COPY);
    expect(html).not.toContain("aria-invalid");
  });

  it("count text for hostile values is a plain number string, never markup", () => {
    const html = renderProfile(
      kitProps({
        values: { bio: "<b>x</b>", games_text: "", timezone: "UTC", leaderboard_opt_out: false },
      }),
    );
    expect(nodeText(html, BIO_COUNT_ID)).toBe("8 of 1000 characters");
    expect(nodeText(html, BIO_COUNT_ID)).not.toContain("<");
  });

  it("every describedby token resolves to a node id, with no duplicate ids", () => {
    const html = renderProfile(
      kitProps({
        errors: {
          bio: "Bad bio.",
          games: "Bad games.",
          timezone: "Bad zone.",
          fields: "Global problem.",
        },
        values: { bio: "", games_text: "", timezone: "", leaderboard_opt_out: false },
      }),
    );
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(ids).size).toBe(ids.length);
    const tokens = [...html.matchAll(/aria-describedby="([^"]+)"/g)].flatMap((m) =>
      m[1]!.split(/\s+/),
    );
    for (const token of [
      BIO_HINT_ID,
      BIO_COUNT_ID,
      GAMES_HINT_ID,
      GAMES_COUNT_ID,
      "profile-bio-error",
      "profile-games-text-error",
      "profile-timezone-error",
    ])
      expect(tokens).toContain(token);
    for (const token of tokens) expect(ids, token).toContain(token);
  });

  it("timezone control and new-member CTA are unchanged", () => {
    const html = renderProfile(kitProps());
    expect(describedBy(html, "profile-timezone")).toBe("profile-timezone-help");
    expect(openingTag(html, "profile-timezone")).toContain('placeholder="America/Chicago"');
    expect(html).not.toContain("profile-timezone-hint");
    expect(html).not.toContain("profile-timezone-count");

    const fresh = renderProfile(
      kitProps({
        member: { ...KIT_MEMBER, username: "Newbie", bio: null, games: [], timezone: null },
      }),
    );
    expect(fresh).toContain('data-testid="profile-new-member-cta"');
    expect(fresh).toContain('href="#edit-heading"');
    expect(fresh).toContain("Add profile details");
    expect(nodeText(fresh, BIO_COUNT_ID)).toBe("0 of 1000 characters");
    expect(nodeText(fresh, GAMES_COUNT_ID)).toBe("0 of 20 games, 0 of 1700 characters");
  });
});
