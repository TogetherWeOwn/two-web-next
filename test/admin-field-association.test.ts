import { describe, expect, it } from "vitest";
import { renderAdminPage } from "./helpers/admin-pages";
import type { EventRow, FeaturedRow } from "../src/admin/store";

const eventRow: EventRow = {
  id: 1,
  eventKey: "01J0000000000000000000ABCD",
  title: "Game night",
  game: "Chess",
  description: null,
  location: "Discord",
  capacity: null,
  timezone: "Europe/London",
  startsAt: new Date("2030-01-01T18:00:00Z"),
  endsAt: new Date("2030-01-01T19:00:00Z"),
  discordEventId: null,
  discordSyncFailedAt: null,
  discordSyncFailureCode: null,
  agentGrantId: null,
  proofMarker: null,
  agentVersion: 1,
  recurrenceFrequency: "weekly",
  recurrenceCount: 4,
  recurrenceEndsOn: null,
  parentEventId: null,
  recurrenceIndex: null,
  icsSequence: 0n,
  syncRevision: 0,
  syncedRevision: 0,
  status: "draft",
  rsvpOpen: true,
  createdBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const featuredRow: FeaturedRow = {
  id: 1,
  legacyId: null,
  title: "Friday games",
  body: "Bring a friend.",
  url: "https://example.test/games",
  imageUrl: "https://cdn.discordapp.com/photo.jpg",
  imageAlt: "Friends playing together",
  isPublished: true,
  position: 0,
  startsAt: null,
  endsAt: null,
  createdBy: "moderator",
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const appUrl = "https://next.example.test";
const values = {
  title: "Game night",
  game: "Chess",
  description: "Boards out",
  location: "Discord",
  capacity: "",
  starts_at: "2030-01-01 18:00",
  ends_at: "2030-01-01 19:00",
  timezone: "Europe/London",
  recurrence_frequency: "weekly",
  recurrence_count: "4",
  recurrence_ends_on: "",
};

const eventNew = (errors: Record<string, string> = {}) =>
  renderAdminPage({ kind: "admin-event-new", values, errors });
const eventEdit = (errors: Record<string, string> = {}) =>
  renderAdminPage({ kind: "admin-event-edit", row: eventRow, values, errors });
const featuredNew = (errors: Record<string, string> = {}) =>
  renderAdminPage({ kind: "featured-form", values, errors, appUrl });
const featuredEdit = (errors: Record<string, string> = {}) =>
  renderAdminPage({
    kind: "featured-form",
    row: { ...featuredRow, startsAtText: null, endsAtText: null },
    values,
    errors,
    appUrl,
  });

describe("event + featured form association", () => {
  it.each([
    ["event new", eventNew({ timezone: "Unknown timezone: Unknown/Zone." })],
    ["event edit", eventEdit({ starts_at: "Not a date and time (want YYYY-MM-DD HH:mm): bad" })],
    ["featured new", featuredNew({ image_alt: "Describe the image for screen-reader visitors." })],
    ["featured edit", featuredEdit({ url: "Use http(s).", starts_at: "Not a date." })],
  ])("%s: every describedby token resolves to a node id, with no duplicate ids", (_label, html) => {
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(ids).size).toBe(ids.length);
    const tokens = [...html.matchAll(/aria-describedby="([^"]+)"/g)].flatMap((m) =>
      m[1]!.split(/\s+/),
    );
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) {
      expect(ids, token).toContain(token);
    }
  });

  it("timezone hint copy and wall-field copy are untouched, error included", () => {
    const html = eventNew({ timezone: "Unknown timezone: Unknown/Zone." });
    expect(html).toContain(
      '<p id="f-timezone-hint" class="hint">The IANA zone the wall time above is typed in. Storage is UTC.</p>',
    );
    expect(html).toContain('aria-describedby="f-timezone-hint f-timezone-error"');
    expect(html).toContain("Starts (local wall time, YYYY-MM-DD HH:mm)");
    expect(html).toContain("Ends (local wall time, YYYY-MM-DD HH:mm)");
  });

  it("clean renders carry no invalid markers; hint fields stay associated", () => {
    for (const html of [eventNew(), eventEdit(), featuredNew(), featuredEdit()]) {
      expect(html).not.toContain("aria-invalid");
      expect(html).not.toContain('-error"');
    }
    expect(eventNew()).toContain('aria-describedby="f-timezone-hint"');
    expect(featuredNew()).toContain('aria-describedby="f-image-url-hint"');
    expect(featuredNew()).toContain('aria-describedby="f-image-alt-hint"');
  });

  it("edit series copy keeps its own untouched paragraph outside Field", () => {
    const html = eventEdit();
    expect(html).toContain('data-testid="series-info"');
    expect(html).toContain("Part of a weekly series.");
  });
});
