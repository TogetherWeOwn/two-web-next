// route-inventory: GET /events/past
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import {
  ARCHIVE_NOW,
  archiveReadFixture,
  archiveRow,
} from "./helpers/past-archive-search-acceptance";

const VENUE_KEY = "scope-past-venue";
const BARE_KEY = "scope-past-bare";
const PAST_TZ = "Europe/London";
const PAST_LOCATION = "The Brass Room";
const BARE_TZ = "America/New_York";

function venueRows() {
  return [
    archiveRow(201, {
      eventKey: VENUE_KEY,
      title: "Scope night with venue",
      timezone: PAST_TZ,
      location: PAST_LOCATION,
    }),
    archiveRow(202, {
      eventKey: BARE_KEY,
      title: "Scope night bare room",
      timezone: BARE_TZ,
      location: null,
    }),
  ];
}

const stripTags = (html: string): string =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function cardBlock(html: string, key: string): string {
  const anchor = html.indexOf(`data-event-key="${key}"`);
  expect(anchor, `card for ${key} is rendered`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<li", anchor), html.indexOf("</li>", anchor));
}

function timeParagraph(card: string): string {
  const match = card.match(/<p>([\s\S]*?)<\/p>/);
  expect(match, "card carries a time paragraph").not.toBeNull();
  return match![1]!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ARCHIVE_NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function pastHtml(): Promise<string> {
  const source = archiveReadFixture();
  source.replaceRows(venueRows());
  const url = "https://archive.example.test/events/past";
  const response = await app.request(new Request(url), {}, source.env);
  expect(response.status).toBe(200);
  return response.text();
}

describe("past-card separator pinned on the time paragraph", () => {
  it("bare time line ends with the zone and carries no separator", async () => {
    const time = stripTags(timeParagraph(cardBlock(await pastHtml(), BARE_KEY)));
    expect(time).toContain(BARE_TZ);
    expect(time.endsWith(BARE_TZ), "no trailing separator after the zone").toBe(true);
    expect(time, "bare line carries no middot at all").not.toContain("·");
    expect(time).not.toMatch(/·\s*·/);
    expect(time).not.toMatch(/·\s*$/);
  });

  it("venue time line keeps one separator between zone and location", async () => {
    const time = stripTags(timeParagraph(cardBlock(await pastHtml(), VENUE_KEY)));
    expect(time).toContain(PAST_TZ);
    expect(time).toContain(PAST_LOCATION);
    expect(time).toContain("·");
    expect(time.match(/·/g)).toHaveLength(1);
    expect(time.indexOf(PAST_TZ)).toBeLessThan(time.indexOf("·"));
    expect(time.indexOf("·")).toBeLessThan(time.indexOf(PAST_LOCATION));
  });
});
