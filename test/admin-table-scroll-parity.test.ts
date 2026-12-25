import { renderEvents, renderRoster, renderAttempts } from "./helpers/admin-pages";
import { describe, expect, it } from "vitest";
import type { EventRow } from "../src/admin/store";
import type { JoinAttemptRow, RosterEntry } from "../src/admin/reads";

const at = new Date("2026-09-30T20:00:00Z");
const eventRow: EventRow = {
  id: 1,
  eventKey: "01J0000000000000000000ABCD",
  title: "Friday games",
  game: null,
  description: null,
  startsAt: at,
  endsAt: new Date("2026-09-30T22:00:00Z"),
  timezone: "UTC",
  location: null,
  capacity: null,
  status: "published",
  discordEventId: null,
  discordSyncFailedAt: null,
  discordSyncFailureCode: null,
  agentGrantId: null,
  proofMarker: null,
  agentVersion: 1,
  recurrenceFrequency: null,
  recurrenceCount: null,
  recurrenceEndsOn: null,
  parentEventId: null,
  recurrenceIndex: null,
  icsSequence: 0n,
  syncRevision: 0,
  syncedRevision: 0,
  rsvpOpen: true,
  createdBy: null,
  createdAt: at,
  updatedAt: at,
};
const roster: RosterEntry[] = [
  { userId: "u1", username: "Alice", status: "going", answeredAt: at },
];
const attempt: JoinAttemptRow = {
  id: 7,
  outcome: "added",
  source: "join",
  requestId: "req-1",
  discordId: "123",
  createdAt: at,
};

const bareHeader = (html: string) => html.match(/<th\b(?![^>]*scope="col")/g);

describe("admin table scroll-region and header-scope parity", () => {
  it("keeps the events table in a named keyboard-focusable scroll region", async () => {
    const html = await renderEvents([{ ...eventRow, goingCount: 1 }]);
    expect(html).toContain(
      'class="admin-table-scroll" role="region" aria-label="Events list" aria-describedby="events-scroll-hint" tabindex="0"',
    );
    expect(html).toContain(
      'id="events-scroll-hint">Scroll horizontally to see all columns on smaller screens.',
    );
    expect(html).toContain('data-testid="events-table-scroll"');
    expect(html.indexOf('data-testid="events-table-scroll"')).toBeLessThan(
      html.indexOf('data-testid="events-table"'),
    );
    expect(bareHeader(html)).toBeNull();
  });

  it("keeps the RSVP roster in a named keyboard-focusable scroll region", async () => {
    const html = await renderRoster(roster);
    expect(html).toContain(
      'class="admin-table-scroll" role="region" aria-label="RSVP roster list" aria-describedby="roster-scroll-hint" tabindex="0"',
    );
    expect(html).toContain(
      'id="roster-scroll-hint">Scroll horizontally to see all columns on smaller screens.',
    );
    expect(html).toContain('data-testid="roster-table-scroll"');
    expect(html).toContain('data-testid="roster-table"');
    expect(html.indexOf('data-testid="roster-table-scroll"')).toBeLessThan(
      html.indexOf('data-testid="roster-table"'),
    );
    expect(bareHeader(html)).toBeNull();
  });

  it("keeps join attempts in a named keyboard-focusable scroll region with scoped headers", async () => {
    const html = await renderAttempts([attempt]);
    expect(html).toContain(
      'class="admin-table-scroll" role="region" aria-label="Join attempts list" aria-describedby="join-attempts-scroll-hint" tabindex="0"',
    );
    expect(html).toContain(
      'id="join-attempts-scroll-hint">Scroll horizontally to see all columns on smaller screens.',
    );
    expect(html).toContain('data-testid="join-attempts-table-scroll"');
    expect(html.indexOf('data-testid="join-attempts-table-scroll"')).toBeLessThan(
      html.indexOf('data-testid="join-attempts-table"'),
    );
    expect(html.match(/<th scope="col">/g)).toHaveLength(5);
    expect(bareHeader(html)).toBeNull();
  });

  it("keeps the native tables and empty states server-rendered inside the regions", async () => {
    const emptyEvents = await renderEvents([]);
    expect(emptyEvents).toContain('data-testid="events-table-scroll"');
    expect(emptyEvents).toContain('colspan="5" data-testid="events-empty"');
    const emptyRoster = await renderRoster([]);
    expect(emptyRoster).toContain('data-testid="roster-table-scroll"');
    expect(emptyRoster).toContain('data-testid="roster-empty"');
    const emptyAttempts = await renderAttempts([]);
    expect(emptyAttempts).toContain('data-testid="join-attempts-table-scroll"');
    expect(emptyAttempts).toContain('colspan="5" data-testid="join-attempts-empty"');
  });
});
