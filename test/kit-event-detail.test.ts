// route-inventory: GET /e/:key
// SvelteKit migration card 25/43: the live /e/:key detail (published, past
// and moderator draft reads) shares the framework-free model in
// src/events/kit-detail.ts. Hono keeps serving — the manifest entry stays
// disabled until the RSVP companion (card 26/43) passes — so this suite pins
// the read contract the future Kit load binds: gate order, member-only
// attendee disclosure with audited subjects, and the metadata/timezone/copy
// surface the Svelte presentation renders.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { jsx } from "hono/jsx";
import { serializeSigned } from "hono/utils/cookie";
import { parse } from "parse5";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import app from "./app";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { memberReadResponse } from "../src/member-reads";
import type { KitRequestSession } from "../src/kit-session";
import type { JoinResult } from "../src/return-journey";
import { events } from "../src/db/admin-schema";
import type {
  EventAttendee,
  EventLink,
  EventNeighbors,
  PublicEvent,
  ViewerRsvp,
} from "../src/events/reads";
import type { SuggestedEvent } from "../src/events/suggestions";
import {
  dispatchEventDetailRequest,
  eventDetailConsumesFlash,
  eventDetailErrorPayload,
  kitEventFacts,
  resolveKitEventDetail,
  type KitEventDetailStore,
} from "../src/events/kit-detail";
import { EventMetadata, withEventDetailHtml } from "../src/events/detail-leaves";
import { RSVP_COPY } from "../src/islands/contracts";
import { ROUTE_MANIFEST, resolveRouteOwner } from "../src/route-ownership";

const APP_URL = "https://next.example.test";
const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MEMBER_ID = "100000000000000001";
const MOD_ID = "100000000000000002";

function row(over: Partial<typeof events.$inferSelect> = {}): typeof events.$inferSelect {
  const start = new Date("2030-01-10T20:00:00Z");
  return {
    id: 7,
    icsSequence: 4n,
    eventKey: KEY,
    title: "Chess night",
    game: "Chess",
    description: "Bring a friend & a board.",
    startsAt: start,
    endsAt: new Date("2030-01-10T22:00:00Z"),
    timezone: "UTC",
    location: "The lobby",
    capacity: 10,
    status: "published",
    rsvpOpen: true,
    discordEventId: null,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    syncRevision: 1,
    syncedRevision: 0,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: start,
    updatedAt: start,
    ...over,
  };
}

const NEIGHBORS: EventNeighbors = {
  previous: null,
  next: {
    id: 9,
    eventKey: "01ARZ3NDEKTSV4RRFFQ69G5FAC",
    title: "Chess finals",
    startsAt: new Date("2030-02-01T19:00:00Z"),
    endsAt: new Date("2030-02-01T21:00:00Z"),
    timezone: "UTC",
    location: "The lobby",
    game: null,
    rsvpOpen: true,
  },
};

const RELATED: EventLink[] = [NEIGHBORS.next!];

const ATTENDEES: EventAttendee[] = [
  { id: "100000000000000003", name: "ann" },
  { id: "100000000000000004", name: "bob" },
];

const ANSWER: ViewerRsvp = { status: "going", syncedToDiscordAt: null };

const SUGGESTIONS: SuggestedEvent[] = [
  {
    key: "01ARZ3NDEKTSV4RRFFQ69G5FAD",
    title: "Game night",
    startsAt: new Date("2030-03-01T19:00:00Z"),
    location: "Voice channel",
  },
];

const GUEST: KitRequestSession = { status: "guest", session: null };
const UNKNOWN: KitRequestSession = { status: "unknown", session: null };
const memberSession = (userId = MEMBER_ID, moderator = false): KitRequestSession => ({
  status: "authenticated",
  session: { userId, username: "member", avatar: null, member: true, moderator },
});

// Hermetic store: in-memory fakes behind the same seams the Kit load binds to
// the real reads. Published by default; override per case.
function fakeStore(
  over: Partial<{
    event: PublicEvent | null;
    eventError: Error;
    neighbors: EventNeighbors;
    related: EventLink[];
    attendees: EventAttendee[];
    answer: ViewerRsvp | null;
    waitlist: number | null;
    suggestions: SuggestedEvent[];
    db: Db | null;
    dbError: Error;
  }> = {},
): KitEventDetailStore {
  const event = { ...row(), goingCount: 3 } as PublicEvent;
  return {
    dbForFn: async () => {
      if (over.dbError) throw over.dbError;
      return over.db === undefined ? ({} as Db) : over.db;
    },
    getEventFn: async () => {
      if (over.eventError) throw over.eventError;
      return over.event === undefined ? event : over.event;
    },
    neighborsFn: async () => over.neighbors ?? NEIGHBORS,
    relatedFn: async () => over.related ?? RELATED,
    attendeesFn: async () => over.attendees ?? ATTENDEES,
    // Explicit null is "no answer" (a member who never answered); only an
    // absent key falls back to the default going answer.
    viewerRsvpFn: async () => (over.answer !== undefined ? over.answer : ANSWER),
    waitlistFn: async () => over.waitlist ?? null,
    suggestionsFn: async () => over.suggestions ?? SUGGESTIONS,
  };
}

const env = { APP_URL } as unknown as Env;

async function resolve(
  key: string,
  store: KitEventDetailStore,
  session: KitRequestSession = GUEST,
  joinResult: JoinResult | null = null,
  search = "",
  now?: Date,
) {
  const seen: Record<string, string>[] = [];
  const outcome = await resolveKitEventDetail({
    key,
    search,
    now,
    path: `/e/${key}`,
    env,
    session,
    joinResult,
    setHeaders: (headers) => seen.push(headers),
    store,
  });
  return { outcome, seen };
}

describe("event-detail route ownership", () => {
  it("declares the disabled member-read entry so Hono keeps serving", () => {
    const entry = ROUTE_MANIFEST.find(
      (candidate) => candidate.method === "GET" && candidate.path === "/e/:key",
    );
    expect(entry).toMatchObject({
      enabled: false,
      reads: { resource: "member", action: "list", route: "events.page" },
    });
    expect(resolveRouteOwner({ method: "GET", path: `/e/${KEY}` })).toBe("hono");
    expect(resolveRouteOwner({ method: "HEAD", path: `/e/${KEY}` })).toBe("hono");
    expect(resolveRouteOwner({ method: "GET", path: `/e/${KEY.toLowerCase()}` })).toBe("hono");
  });

  it("disables hydration at the layout so the 410/404 error pages ship no script", () => {
    // SvelteKit error pages inherit csr from the layouts above the failing
    // page, not from +page.server.ts: without this layout the branded 410/404
    // responses carry an inline bootstrap script the CSP (script-src 'self')
    // blocks, while the Hono 410/404 pages carry none.
    const layout = readFileSync(
      new URL("../web/src/routes/e/[key]/+layout.server.ts", import.meta.url),
      "utf8",
    );
    // Anchored: a commented-out export must fail too.
    expect(layout).toMatch(/^export const csr = false;/m);
  });

  it("disables hydration at the event page so navigation loads a fresh document", () => {
    // The device-timezone comparison is document-scoped island state: with
    // csr=false every /e/:key navigation is a full document load, so a
    // previous event's converted time can never linger under the next event's
    // host schedule. Re-enabling hydration must fail here, not ship silently.
    const page = readFileSync(
      new URL("../web/src/routes/e/[key]/+page.server.ts", import.meta.url),
      "utf8",
    );
    // Anchored: a commented-out export must fail too.
    expect(page).toMatch(/^export const csr = false;/m);
  });

  it("wires the load through the branded error payloads and the flash rule", () => {
    // Deleting the error-payload mapping or the flash delete must fail: a
    // refactor back to a bare error(410, "...") or a dropped delete would
    // otherwise go unnoticed.
    const load = readFileSync(
      new URL("../web/src/routes/e/[key]/+page.server.ts", import.meta.url),
      "utf8",
    );
    expect(load).toContain("eventDetailErrorPayload(outcome)");
    expect(load).toContain("cookies.delete(JOIN_RESULT_COOKIE");
  });
});

describe("member-detail review mode", () => {
  it.each(["draft", "published", "cancelled"])(
    "admits only moderators for %s review",
    async (status) => {
      const store = fakeStore({ event: { ...row({ status }), goingCount: 0, goingOccupancy: 0 } });
      for (const session of [GUEST, memberSession(), UNKNOWN]) {
        const { outcome } = await resolve(KEY, store, session, null, "?review=1");
        expect(outcome.kind).toBe(session === UNKNOWN ? "unavailable" : "forbidden");
      }
      const { outcome } = await resolve(KEY, store, memberSession(MOD_ID, true), null, "?review=1");
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") throw new Error(outcome.kind);
      expect(outcome.headers["x-robots-tag"]).toBe("noindex, nofollow");
      const { renderDetail } = await buildKitEventDetailBundle();
      const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      expect(html).toContain('data-testid="event-review"');
      expect(html).toContain("RSVP is disabled in preview.");
      expect(html).not.toContain("data-rsvp-form");
      expect(html.indexOf('data-testid="event-review-actions"')).toBeGreaterThan(
        html.indexOf('class="event-discovery"'),
      );
      if (status !== "draft") expect(html).not.toContain("Fix these before publishing");
    },
  );

  it("carries publish_error and unsaved into escaped shared chrome with a live publish form", async () => {
    const event = {
      ...row({ status: "draft", title: '<b>Chess</b> "night"' }),
      goingCount: 0,
      goingOccupancy: 0,
    };
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event }),
      memberSession(MOD_ID, true),
      null,
      "?review=1&publish_error=stale&unsaved=1",
    );
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const { banner, actions } = outcome.model.review!;
    expect(banner).toContain('data-testid="event-review-error"');
    expect(banner).toContain("This draft changed after you opened review.");
    expect(banner).toContain('data-testid="event-review-unsaved"');
    expect(actions).toContain(`action="/admin/events/${KEY}/publish"`);
    expect(actions).toContain(
      `name="reviewed_updated_at" value="${event.updatedAt.toISOString()}"`,
    );
    expect(actions).not.toMatch(/disabled=""[^>]*data-testid="publish-reviewed-event"/);
    expect(actions).not.toContain("<b>Chess</b>");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-review-error"');
    expect(html).not.toContain("<b>Chess</b>");
  });

  it("offers the published notice only to moderators on a published, non-review view", async () => {
    const event = { ...row({ status: "published" }), goingCount: 0, goingOccupancy: 0 };
    const store = fakeStore({ event });
    const mod = memberSession(MOD_ID, true);
    const ok = await resolve(KEY, store, mod, null, "?published=1");
    if (ok.outcome.kind !== "ok") throw new Error(ok.outcome.kind);
    expect(ok.outcome.model.publishedNotice).toContain('data-testid="event-published"');
    expect(ok.outcome.model.review).toBeUndefined();
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(ok.outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-published"');
    expect(html).not.toContain('data-testid="event-review"');
    for (const session of [GUEST, memberSession()]) {
      const res = await resolve(KEY, store, session, null, "?published=1");
      if (res.outcome.kind !== "ok") throw new Error(res.outcome.kind);
      expect(res.outcome.model.publishedNotice).toBeUndefined();
    }
    for (const [search, status] of [
      ["", "published"],
      ["?published=1", "draft"],
      ["?review=1&published=1", "published"],
    ] as const) {
      const res = await resolve(
        KEY,
        fakeStore({ event: { ...row({ status }), goingCount: 0, goingOccupancy: 0 } }),
        mod,
        null,
        search,
      );
      if (res.outcome.kind !== "ok") throw new Error(res.outcome.kind);
      expect(res.outcome.model.publishedNotice).toBeUndefined();
    }
  });

  it("keeps unreadable dates renderable without inventing JSON-LD instants", async () => {
    const event = {
      ...row({ status: "draft", startsAt: new Date(NaN), endsAt: new Date(NaN) }),
      goingCount: 0,
      goingOccupancy: 0,
    };
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event }),
      memberSession(MOD_ID, true),
      null,
      "?review=1",
    );
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.model.review?.banner).toContain("Fix these before publishing");
    expect(outcome.model.whenText).toBe("Time unavailable");
    expect(outcome.model.endsWhenText).toBe("Time unavailable");
    expect(JSON.parse(outcome.model.jsonLd)).not.toHaveProperty("startDate");
    expect(JSON.parse(outcome.model.jsonLd)).not.toHaveProperty("endDate");
    const { renderDetail } = await buildKitEventDetailBundle();
    expect(renderDetail(outcome.model as unknown as Record<string, unknown>)).toContain(
      "Time unavailable",
    );
  });

  it("keeps elapsed review in the ended state when the start date is unreadable", async () => {
    const event = {
      ...row({
        status: "published",
        startsAt: new Date(NaN),
        endsAt: new Date("2020-01-02T00:00:00Z"),
        recurrenceIndex: 1,
      }),
      goingCount: 0,
      goingOccupancy: 0,
    };
    const upcoming = NEIGHBORS.next!;
    const unrelated = { ...upcoming, id: 10, eventKey: SUGGESTIONS[0]!.key };
    const { outcome } = await resolve(
      KEY,
      {
        ...fakeStore({ event, related: [upcoming, unrelated] }),
        seriesFn: async () => ({
          hosts: [],
          previous: upcoming,
          next: null,
          upcoming,
          memberIds: [event.id, upcoming.id],
        }),
      },
      memberSession(MOD_ID, true),
      null,
      "?review=1",
      new Date("2029-12-31T00:00:00Z"),
    );
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const { model } = outcome;
    expect(model.lifecycle).toBeNull();
    expect(model.detailHtml.share).toContain("Share this event");
    expect(model.detailHtml.share).not.toContain("Add to calendar");
    expect(model.detailHtml.metadata).toContain("listed sign-ups");
    expect(model.detailHtml.roster).not.toContain('data-island="attendees-live"');
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(model as unknown as Record<string, unknown>);
    expect(html).toContain("Time unavailable");
    expect(html).toContain('aria-labelledby="signup-record-heading"');
    expect(html).toContain(`href="/e/${upcoming.eventKey}">Next one: Fri 1 Feb</a>`);
    expect(html.split(`href="/e/${upcoming.eventKey}"`)).toHaveLength(2);
    expect(html).toContain(`href="/e/${unrelated.eventKey}"`);
  });
});

describe("event-detail gate order", () => {
  it("301s a lowercase ULID to the canonical key before any read, keeping the query", async () => {
    const store = fakeStore();
    const dbForFn = vi.fn(store.dbForFn);
    const { outcome, seen } = await resolve(
      KEY.toLowerCase(),
      { ...store, dbForFn },
      GUEST,
      null,
      "?tab=about",
    );
    expect(outcome).toEqual({ kind: "redirect", location: `/e/${KEY}?tab=about` });
    expect(dbForFn).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("maps a forged key to missing without a database read", async () => {
    const store = fakeStore();
    const dbForFn = vi.fn(store.dbForFn);
    const { outcome, seen } = await resolve("nope!!", { ...store, dbForFn });
    expect(outcome.kind).toBe("missing");
    expect(dbForFn).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    if (outcome.kind !== "missing") throw new Error("unreachable");
    expect(outcome.status).toBe(404);
    expect(outcome.headers).toEqual({
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    });
    expect(outcome.model.suggestions).toHaveLength(1);
  });

  it("maps a database outage to 503 before any event read", async () => {
    const store = fakeStore({ db: null });
    const getEventFn = vi.fn(store.getEventFn);
    const { outcome, seen } = await resolve(KEY, { ...store, getEventFn });
    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind !== "unavailable") throw new Error("unreachable");
    expect(outcome.status).toBe(503);
    expect(outcome.headers).toEqual({ "cache-control": "private, no-store" });
    expect(getEventFn).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("maps a thrown event read to 503, never a 500", async () => {
    const { outcome } = await resolve(KEY, fakeStore({ eventError: new Error("boom") }));
    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind !== "unavailable") throw new Error("unreachable");
    expect(outcome.status).toBe(503);
  });

  it("maps a thrown database binding to 503 before any event read", async () => {
    const store = fakeStore({ dbError: new Error("pool down") });
    const getEventFn = vi.fn(store.getEventFn);
    const { outcome, seen } = await resolve(KEY, { ...store, getEventFn });
    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind !== "unavailable") throw new Error("unreachable");
    expect(outcome.status).toBe(503);
    expect(outcome.headers).toEqual({ "cache-control": "private, no-store" });
    expect(getEventFn).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("maps a valid key with no row to missing with cached suggestions", async () => {
    const { outcome, seen } = await resolve(KEY, fakeStore({ event: null }));
    expect(outcome.kind).toBe("missing");
    if (outcome.kind !== "missing") throw new Error("unreachable");
    expect(outcome.status).toBe(404);
    expect(outcome.headers).toEqual({
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    });
    expect(outcome.model.suggestions).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it("maps a suggestions outage to missing with no suggestions", async () => {
    const store = fakeStore({ event: null });
    const { outcome } = await resolve(KEY, {
      ...store,
      suggestionsFn: async () => {
        throw new Error("suggestions down");
      },
    });
    expect(outcome.kind).toBe("missing");
    if (outcome.kind !== "missing") throw new Error("unreachable");
    expect(outcome.status).toBe(404);
    expect(outcome.model.suggestions).toEqual([]);
  });

  it("refuses an indeterminate session as unavailable after the public lookup", async () => {
    // Mirrors the served handler: the event read and the cancelled branch run
    // before the session read, so an outage there is a 503, never a logout
    // and never a guest render of member state.
    const store = fakeStore();
    const getEventFn = vi.fn(store.getEventFn);
    const attendeesFn = vi.fn(store.attendeesFn);
    const { outcome } = await resolve(KEY, { ...store, getEventFn, attendeesFn }, UNKNOWN);
    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind !== "unavailable") throw new Error("unreachable");
    expect(outcome.status).toBe(503);
    expect(getEventFn).toHaveBeenCalled();
    expect(attendeesFn).not.toHaveBeenCalled();
  });

  it("answers cancelled 410 before any session-gated read", async () => {
    const store = fakeStore({
      event: { ...row({ status: "cancelled" }), goingCount: 3 } as PublicEvent,
    });
    const attendeesFn = vi.fn(store.attendeesFn);
    const viewerRsvpFn = vi.fn(store.viewerRsvpFn);
    const { outcome, seen } = await resolve(
      KEY,
      { ...store, attendeesFn, viewerRsvpFn },
      memberSession(),
    );
    expect(outcome.kind).toBe("gone");
    if (outcome.kind !== "gone") throw new Error("unreachable");
    expect(outcome.status).toBe(410);
    expect(outcome.headers).toEqual({
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    });
    expect(attendeesFn).not.toHaveBeenCalled();
    expect(viewerRsvpFn).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("keeps drafts forbidden to guests and non-moderator members", async () => {
    const draft = { ...row({ status: "draft" }), goingCount: 0 } as PublicEvent;
    for (const session of [GUEST, memberSession()]) {
      const { outcome, seen } = await resolve(KEY, fakeStore({ event: draft }), session);
      expect(outcome.kind).toBe("forbidden");
      if (outcome.kind !== "forbidden") throw new Error("unreachable");
      expect(outcome.status).toBe(403);
      expect(seen).toHaveLength(1);
    }
  });
});

describe("event-detail guest reads", () => {
  it("renders the published contract with no attendee or viewer data", async () => {
    const store = fakeStore();
    const attendeesFn = vi.fn(store.attendeesFn);
    const viewerRsvpFn = vi.fn(store.viewerRsvpFn);
    const waitlistFn = vi.fn(store.waitlistFn);
    const { outcome, seen } = await resolve(
      KEY,
      { ...store, attendeesFn, viewerRsvpFn, waitlistFn },
      GUEST,
      "added",
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(seen).toHaveLength(1);
    const model = outcome.model;
    expect(model.eventKey).toBe(KEY);
    expect(model.title).toBe("Chess night");
    expect(model.canonical).toBe(`${APP_URL}/e/${KEY}`);
    expect(model.path).toBe(`/e/${KEY}`);
    expect(model.robots).toBeNull();
    expect(model.markdownAlternate).toBe(`/e/${KEY}.md`);
    expect(model.icsUrl).toBe(`/events/${KEY}.ics`);
    // Member-only projections never reach an anonymous model.
    expect(model.attendees).toEqual([]);
    expect(model.answer).toBeNull();
    expect(model.waitlistPosition).toBeNull();
    expect(attendeesFn).not.toHaveBeenCalled();
    expect(viewerRsvpFn).not.toHaveBeenCalled();
    expect(waitlistFn).not.toHaveBeenCalled();
    // Guest-only join pitch with this page as the return destination.
    expect(model.showJoinPitch).toBe(true);
    expect(model.joinReturnTo).toBe(`/e/${KEY}`);
    expect(model.joinResult).toBe("added");
    // Discovery + share surface.
    expect(model.related).toHaveLength(1);
    expect(model.related[0]).toMatchObject({ key: RELATED[0]!.eventKey, title: "Chess finals" });
    expect(model.related[0]!.whenText).toBe("Fri 1 Feb, 19:00 UTC");
    // The sign-in return preserves the query string, as served.
    const queried = await resolve(KEY, fakeStore(), GUEST, null, "?tab=about");
    expect(queried.outcome.kind).toBe("ok");
    if (queried.outcome.kind !== "ok") throw new Error("unreachable");
    expect(queried.outcome.model.joinReturnTo).toBe(`/e/${KEY}`);
    expect(model.neighbors.next?.key).toBe(RELATED[0]!.eventKey);
    expect(model.copyLink).toBe(`${APP_URL}/e/${KEY}`);
    expect(model.jsonLd).toContain("https://schema.org/EventScheduled");
    expect(model.siteJsonLd).toContain("Together We Own");
    // Private, cookie-varying HTML: never a public cache entry.
    expect(outcome.headers["cache-control"]).toBe("private, no-store");
    expect(outcome.headers["vary"]).toBe("Cookie");
    expect(outcome.headers["x-robots-tag"]).toBeUndefined();
  });

  it("links both neighbors through the compact discovery format", async () => {
    const previous = {
      id: 6,
      eventKey: "01ARZ3NDEKTSV4RRFFQ69G5FAA",
      title: "Chess prelims",
      startsAt: new Date("2030-01-01T19:00:00Z"),
      endsAt: new Date("2030-01-01T21:00:00Z"),
      timezone: "UTC",
      location: "The lobby",
      game: null,
      rsvpOpen: true,
    };
    const { outcome } = await resolve(
      KEY,
      fakeStore({ neighbors: { previous, next: NEIGHBORS.next } }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.neighbors.previous?.key).toBe(previous.eventKey);
    expect(outcome.model.neighbors.previous?.whenText).toBe("Tue 1 Jan, 19:00 UTC");
    const lonely = await resolve(KEY, fakeStore({ neighbors: { previous: null, next: null } }));
    expect(lonely.outcome.kind).toBe("ok");
    if (lonely.outcome.kind !== "ok") throw new Error("unreachable");
    expect(lonely.outcome.model.neighbors).toEqual({ previous: null, next: null });
  });

  it("marks past rows noindex while keeping their share surface", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "past" }), goingCount: 3 } as PublicEvent }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.isPast).toBe(true);
    expect(outcome.model.robots).toBe("noindex, nofollow");
    expect(outcome.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(outcome.model.markdownAlternate).toBe(`/e/${KEY}.md`);
    expect(outcome.model.copyLink).toBe(`${APP_URL}/e/${KEY}`);
  });

  it("nulls the Google Calendar model link for non-wire years but keeps the Kit page contract", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({
            startsAt: new Date("+010000-01-10T20:00:00Z"),
            endsAt: new Date("+010000-01-10T22:00:00Z"),
          }),
          goingCount: 3,
        } as PublicEvent,
      }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.googleCalendarUrl).toBeNull();
    expect(outcome.model.icsUrl).toBe(`/events/${KEY}.ics`);
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-ics"');
    expect(html).not.toContain('data-testid="event-google-calendar"');
  });

  it.each([
    ["expanded endsAt only", "2030-01-10T20:00:00Z", "+010000-01-10T22:00:00Z"],
    ["negative startsAt only", "-000001-01-10T20:00:00Z", "2030-01-10T22:00:00Z"],
  ])("omits only the Google Calendar link for %s", async (_label, startsAt, endsAt) => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({ startsAt: new Date(startsAt), endsAt: new Date(endsAt) }),
          goingCount: 3,
        } as PublicEvent,
      }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.googleCalendarUrl).toBeNull();
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-ics"');
    expect(html).not.toContain('data-testid="event-google-calendar"');
  });

  it("renders a moderator draft with noindex and no Markdown alternate", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "draft" }), goingCount: 0 } as PublicEvent }),
      memberSession(MOD_ID, true),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.isDraft).toBe(true);
    expect(outcome.model.robots).toBe("noindex, nofollow");
    expect(outcome.model.markdownAlternate).toBeUndefined();
  });
});

describe("event-detail member reads", () => {
  it("discloses attendees only to members, with the viewer's own answer", async () => {
    const { outcome } = await resolve(KEY, fakeStore(), memberSession());
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.attendees).toEqual(ATTENDEES);
    expect(outcome.model.showJoinPitch).toBe(false);
    expect(outcome.model.answer).toEqual(ANSWER);
  });

  it("audits the disclosed attendee subjects before the bytes release", async () => {
    const writes: { subjectUserIds: string[]; viewerDiscordId: string }[] = [];
    const response = await memberReadResponse(
      { method: "GET", route: "/e/[key]" },
      () => ({ viewer: MEMBER_ID, resource: "member", action: "list", route: "events.page" }),
      async (entry) => {
        writes.push({
          subjectUserIds: [...entry.subjectUserIds],
          viewerDiscordId: entry.viewerDiscordId,
        });
        return true;
      },
      async () => {
        const { outcome } = await resolve(KEY, fakeStore(), memberSession());
        if (outcome.kind !== "ok") throw new Error("unreachable");
        return new Response(JSON.stringify(outcome.model.attendees), {
          headers: { "content-type": "application/json" },
        });
      },
    );
    expect(response.status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.viewerDiscordId).toBe(MEMBER_ID);
    expect(writes[0]!.subjectUserIds).toEqual(["100000000000000003", "100000000000000004"]);
  });

  it("releases an anonymous render with no audit write and no subjects", async () => {
    const writes: unknown[] = [];
    const response = await memberReadResponse(
      { method: "GET", route: "/e/[key]" },
      () => ({ viewer: null, resource: "member", action: "list", route: "events.page" }),
      async (entry) => {
        writes.push(entry);
        return true;
      },
      async () => {
        const { outcome } = await resolve(KEY, fakeStore(), GUEST);
        if (outcome.kind !== "ok") throw new Error("unreachable");
        return new Response(JSON.stringify(outcome.model.attendees), {
          headers: { "content-type": "application/json" },
        });
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("refuses the bytes with 503 when the audit write fails", async () => {
    const response = await memberReadResponse(
      { method: "GET", route: "/e/[key]" },
      () => ({ viewer: MEMBER_ID, resource: "member", action: "list", route: "events.page" }),
      async () => {
        throw new Error("audit store down");
      },
      async () => {
        const { outcome } = await resolve(KEY, fakeStore(), memberSession());
        if (outcome.kind !== "ok") throw new Error("unreachable");
        // The model is fully buffered before the boundary decides, exactly as
        // the served page buffers its HTML before the audit releases it.
        return new Response(JSON.stringify(outcome.model), {
          headers: { "content-type": "application/json" },
        });
      },
    );
    expect(response.status).toBe(503);
  });

  it("links a page far past the end back to page one, never to another empty page", async () => {
    // An empty page read two or more pages past the last real page must return
    // to the bare page-one URL: page N-1 (?attendees=9) is empty too.
    const { outcome } = await resolve(
      KEY,
      fakeStore({ attendees: [] }),
      memberSession(),
      null,
      "?attendees=10",
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.attendees).toEqual([]);
    expect(outcome.model.attendeesPaging).toEqual({
      page: 10,
      prevHref: `/e/${KEY}`,
      nextHref: null,
    });
  });
});

describe("event-detail metadata safety", () => {
  it("falls back to the served share description when the event has none", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ description: null }), goingCount: 1 } as PublicEvent }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    // The fallback feeds meta/share tags only: the body keeps the raw null
    // so no About section renders, exactly as served.
    expect(outcome.model.description).toBeNull();
    expect(outcome.model.shareDescription).toBe("An event at Together We Own.");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).not.toContain("event-description");
    expect(html).toContain('content="An event at Together We Own."');
  });

  it("escapes JSON-LD so a hostile title cannot break out of the data block", async () => {
    const hostile = '</script><script>alert("xss")</script>';
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: { ...row({ title: hostile }), goingCount: 1 } as PublicEvent,
      }),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.title).toBe(hostile);
    expect(outcome.model.jsonLd).not.toContain("</script");
    expect(outcome.model.jsonLd).not.toContain("<!--");
    // Every replacement stays a valid JSON string escape: parsing recovers
    // the original title byte-for-byte.
    expect(JSON.parse(outcome.model.jsonLd).name).toBe(hostile);
  });

  it("keeps the served no-JS RSVP contract: a plain form posting to the Hono action", async () => {
    // The mutation stays Hono-owned (card 26/43); the Kit view renders the
    // same state machine as a native form so no-JS submission works through
    // the unchanged controller. The island only enhances it.
    const { outcome } = await resolve(KEY, fakeStore(), memberSession());
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.path).toBe(`/e/${KEY}`);
    expect(outcome.model.answer?.status).toBe("going");
  });
});

// svelte lives in the web workspace only; the root workspace never sees its
// types, so the compiler is typed structurally.
const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile: (
    source: string,
    options: { generate: string; dev: boolean; filename: string },
  ) => { js: { code: string } };
};

// The real Kit presentation, SSR-compiled with the web workspace's own
// svelte/compiler and bundled by esbuild (same shape as the event-states
// parity bundle: #lib/* resolves through the web alias).
async function buildKitEventDetailBundle(): Promise<{
  renderDetail: (model: Record<string, unknown>) => string;
  renderGone: (model: Record<string, unknown>) => string;
  renderMissing: (model: Record<string, unknown>) => string;
}> {
  const worktree = fileURLToPath(new URL("../", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "kit-event-detail-"));
  try {
    const entry = join(scratch, "kit-event-detail-entry.mjs");
    writeFileSync(
      entry,
      `
import { render } from "svelte/server";
import Detail from ${JSON.stringify(join(worktree, "web/src/lib/EventDetail.svelte"))};
import Gone from ${JSON.stringify(join(worktree, "web/src/lib/EventGone.svelte"))};
import Missing from ${JSON.stringify(join(worktree, "web/src/lib/EventMissing.svelte"))};
export function renderDetail(model) {
  const { head, body } = render(Detail, { props: { model } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
export function renderGone(model) {
  const { head, body } = render(Gone, { props: { model } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
export function renderMissing(model) {
  const { head, body } = render(Missing, { props: { model } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
`,
    );
    const outfile = join(scratch, "kit-event-detail.mjs");
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      logLevel: "warning",
      absWorkingDir: worktree,
      nodePaths: [join(worktree, "web/node_modules"), join(worktree, "node_modules")],
      alias: { "#lib": fileURLToPath(new URL("../web/src/lib/", import.meta.url)) },
      plugins: [
        {
          name: "kit-event-detail-svelte-ssr",
          setup(plugin) {
            plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, "utf8");
              const { js } = compile(source, {
                generate: "server",
                dev: false,
                filename: args.path,
              });
              return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
            });
          },
        },
      ],
    });
    void result;
    const { renderDetail, renderGone, renderMissing } = (await import(
      pathToFileURL(outfile).href
    )) as {
      renderDetail: (model: Record<string, unknown>) => string;
      renderGone: (model: Record<string, unknown>) => string;
      renderMissing: (model: Record<string, unknown>) => string;
    };
    return { renderDetail, renderGone, renderMissing };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function guestHtml(): Promise<string> {
  const { outcome } = await resolve(KEY, fakeStore(), GUEST);
  if (outcome.kind !== "ok") throw new Error("unreachable");
  const { renderDetail } = await buildKitEventDetailBundle();
  return renderDetail(outcome.model as unknown as Record<string, unknown>);
}

async function memberHtml(): Promise<string> {
  const { outcome } = await resolve(KEY, fakeStore(), memberSession());
  if (outcome.kind !== "ok") throw new Error("unreachable");
  const { renderDetail } = await buildKitEventDetailBundle();
  return renderDetail(outcome.model as unknown as Record<string, unknown>);
}

describe("Kit detail presentation", () => {
  afterEach(() => vi.useRealTimers());

  it("preserves Facebook event attribution on guest join and sign-in links", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row(), goingCount: 3, goingOccupancy: 3 } }),
      GUEST,
      null,
      "?source=fb_page_event&next=https://example.com",
      new Date("2029-12-31"),
    );
    if (outcome.kind !== "ok") throw new Error("Expected event fixture");
    const { renderDetail } = await buildKitEventDetailBundle();
    const nodes = elements(
      parse(renderDetail(outcome.model as unknown as Record<string, unknown>)),
    );
    const query = `next=${encodeURIComponent(`/e/${KEY}`)}&source=fb_page_event`;
    for (const id of ["discord-join", "event-related-join"]) {
      const link = nodes.find((node) => attr(node, "data-testid") === id);
      expect(link && attr(link, "href")).toBe(`/join?${query}`);
    }
    expect(nodes.filter((node) => attr(node, "href") === `/join/discord?${query}`)).toHaveLength(3);
    expect(outcome.model.canonical).toBe(`${APP_URL}/e/${KEY}`);
  });

  it("keeps suggestion links native with their scoped scroll clearance", async () => {
    const { renderDetail, renderGone } = await buildKitEventDetailBundle();
    const { outcome: detail } = await resolve(
      KEY,
      fakeStore(),
      GUEST,
      null,
      "",
      new Date("2029-12-31"),
    );
    const { outcome: gone } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "cancelled" }), goingCount: 3, goingOccupancy: 3 } }),
    );
    if (detail.kind !== "ok" || gone.kind !== "gone") throw new Error("Expected event fixtures");

    const documents = [
      [
        renderDetail(detail.model as unknown as Record<string, unknown>),
        [
          ["event-related-link", `/e/${RELATED[0]!.eventKey}`, "discovery-link"],
          ["event-related-join", `/join?next=${encodeURIComponent(`/e/${KEY}`)}`, "discovery-link"],
        ],
      ],
      [
        renderGone(gone.model as unknown as Record<string, unknown>),
        [["event-cancelled-alternative", `/e/${RELATED[0]!.eventKey}`, "alternative-link"]],
      ],
    ] as const;
    for (const [html, expected] of documents) {
      const nodes = elements(parse(html));
      for (const [id, href, selector] of expected) {
        const matches = nodes.filter((node) => attr(node, "data-testid") === id);
        expect(matches).toHaveLength(1);
        const link = matches[0]!;
        expect(link.tagName).toBe("a");
        expect(attr(link, "href")).toBe(href);
        expect(attr(link, "tabindex")).toBeUndefined();
        expect(attr(link, "class")?.split(/\s+/)).toContain(selector);
      }
    }
  });

  it("renders identical Kit HTML at different wall times with an explicit display snapshot", async () => {
    const { renderDetail } = await buildKitEventDetailBundle();
    const html: string[] = [];
    for (const wall of ["2026-11-05T12:00:00Z", "2110-06-01T09:00:00Z"]) {
      vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date(wall));
      const outcome = await resolveKitEventDetail({
        key: KEY,
        path: `/e/${KEY}`,
        search: "",
        env,
        session: GUEST,
        joinResult: null,
        setHeaders: () => {},
        store: fakeStore({
          event: {
            ...row(),
            goingCount: 3,
            startsAt: new Date("-000001-12-31T19:00:00Z"),
            endsAt: new Date("2098-12-31T21:00:00Z"),
          } as PublicEvent,
        }),
        now: new Date("2098-12-31T20:00:00Z"),
      });
      if (outcome.kind !== "ok") throw new Error("Expected a rendered fixture");
      html.push(renderDetail(outcome.model as unknown as Record<string, unknown>));
      expect(Date.now()).toBe(new Date(wall).getTime());
    }
    expect(html[0]).toContain('id="kit-live-refresh"');
    expect(html[0]).toContain('data-as-of="2098-12-31T20:00:00.000Z"');
    expect(html[0]).toContain('data-stale-at="2098-12-31T20:05:00.000Z"');
    expect(html[0]).toBe(html[1]);
  });

  it("shows live timing in published review without enabling RSVP", async () => {
    const endsAt = new Date("2026-10-25T01:15:00.001Z");
    const event = {
      ...row({ timezone: "Europe/London", startsAt: new Date("2026-10-25T00:45:00Z"), endsAt }),
      goingCount: 0,
      goingOccupancy: 0,
    };
    const render = () =>
      resolve(KEY, fakeStore({ event }), memberSession(MOD_ID, true), null, "?review=1");
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date(+event.endsAt - 1));
    const { outcome: last } = await render();
    expect(last.kind).toBe("ok");
    if (last.kind !== "ok") throw new Error(last.kind);
    expect(last.model.liveTime).toMatchObject({
      staleAt: event.endsAt.toISOString(),
      asOf: new Date(+endsAt - 1).toISOString(),
    });
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(last.model as unknown as Record<string, unknown>);
    expect(html).toContain("since 01:45 GMT+1");
    const asOf = /<time datetime="2026-10-25T01:15:00\.000Z">01:15 GMT(?:\+0)?<\/time>/;
    expect(html.replace(/<!---->/g, "")).toMatch(asOf);
    expect(last.model.review?.actions).toContain("Back to edit");
    expect(last.model.detailHtml.rsvp).toContain("disabled");
    expect(last.model.lifecycle).toBeNull();
    vi.setSystemTime(event.endsAt);
    const { outcome: end } = await render();
    expect(end.kind).toBe("ok");
    if (end.kind !== "ok") throw new Error(end.kind);
    expect(end.model.liveTime).toBeUndefined();
    expect(end.model.lifecycle).toMatchObject({ date: "25 Oct 2026", endTime: "01:15" });
    expect(end.model.rsvpClosed).toBe("past");
  });

  function freezeRosterClock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-10T21:00:00Z"));
  }

  it("emits one event block and one site block, byte-identical for guest and member", async () => {
    const jsonLdBlocks = (html: string) =>
      [
        ...html.matchAll(
          /<script type="application\/ld\+json" data-testid="([^"]+)">([\s\S]*?)<\/script>/g,
        ),
      ].map((m) => ({ testid: m[1], payload: JSON.parse(m[2]!) }));
    const guest = jsonLdBlocks(await guestHtml());
    expect(guest.map((b) => b.testid)).toEqual(["event-jsonld", "site-jsonld"]);
    expect(guest[0]!.payload["@type"]).toBe("Event");
    expect(guest[1]!.payload["@graph"]).toHaveLength(2);
    expect(jsonLdBlocks(await memberHtml())).toEqual(guest);
  });

  it("serves the device-timezone action hidden with an empty result region", async () => {
    // A fresh server render never shows a focusable dead button (no-JS keeps
    // the host presentation) and never carries a previous event's conversion:
    // the island unhides the action only after it binds, and fills the result
    // only on activation. Removing `hidden` or pre-filling the region must
    // fail here.
    const html = await guestHtml();
    const mount = html.slice(html.indexOf("data-event-device-timezone"));
    expect(mount).toMatch(
      /<button type="button" hidden[^>]*>\s*Show in my device timezone\s*<\/button>/,
    );
    expect(mount).toContain(
      '<p role="status" aria-live="polite" data-testid="event-device-timezone-starts-status"></p>',
    );
  });

  it("renders the guest contract: pitch, share, discovery, metadata, never attendees", async () => {
    const html = await guestHtml();
    expect(html).toContain('data-testid="event-join-pitch"');
    expect(html).toContain('data-testid="event-copy-link"');
    expect(html).toContain(`href="${APP_URL}/e/${KEY}"`);
    expect(html).toContain('data-testid="event-copy-toast"');
    expect(html).toContain('data-testid="event-pagination"');
    expect(html).toContain('data-testid="event-related"');
    expect(html).toContain('data-testid="event-jsonld"');
    expect(html).toContain('data-testid="site-jsonld"');
    expect(html).toContain('rel="canonical"');
    expect(html).toContain('data-testid="event-ics"');
    expect(html).toContain('data-testid="event-venue"');
    expect(html).toContain("The lobby");
    expect(html).toContain("Chess finals");
    expect(html).toContain('class="event-related-location"');
    expect(html).not.toContain('data-testid="event-attendees"');
    expect(html).not.toContain(">ann<");
    expect(html).not.toContain(">bob<");
    // Published rows carry no robots restriction.
    expect(html).not.toContain('name="robots"');
  });

  it("shows the signed-in join path for a non-member with an empty username", async () => {
    const session: KitRequestSession = {
      status: "authenticated",
      session: { userId: MEMBER_ID, username: "", avatar: null, member: false, moderator: false },
    };
    const { outcome } = await resolve(KEY, fakeStore(), session);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-roster-members-only"');
    expect(html).toContain(`href="/join?next=${encodeURIComponent(`/e/${KEY}`)}"`);
    expect(html).not.toContain('data-testid="event-roster-guest-nudge"');
    expect(html).not.toContain("sign in to see who's in");
    expect(html).not.toContain(">ann<");
  });

  it("renders the guest zero-named-going nudge line, never a 0-going line", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row(), goingCount: 0 } as PublicEvent }),
      GUEST,
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-roster-guest-nudge"');
    // The roster lists named going rows only: an empty list never claims
    // there are no RSVP responses, and never promises a first going seat.
    expect(html).toContain("No one is listed as going yet.");
    expect(html).not.toMatch(/No RSVPs(\.| yet)/);
    expect(html).not.toContain("sign in to be the first");
    expect(html).toContain(`href="/join/discord?next=${encodeURIComponent(`/e/${KEY}`)}"`);
    // The old nudge line is gone; the lineup's "0 of 10 going" stays.
    expect(html).not.toContain("0 going —");
  });

  it.each([
    ["past status", { status: "past" }, "This one has been and gone", false],
    [
      "ended event",
      { startsAt: new Date("2020-01-10T20:00:00Z"), endsAt: new Date("2020-01-10T22:00:00Z") },
      /<h2 id="signup-record-heading"[^>]*>Sign-up record<\/h2>/,
      false,
    ],
    ["paused RSVPs", { rsvpOpen: false }, "RSVPs are paused for this event", false],
    ["draft", { status: "draft" }, "Not published yet", true],
  ])(
    "renders a plain member empty line on %s, never an RSVP invitation",
    async (_label, over, verdict, moderator) => {
      if (_label === "paused RSVPs") freezeRosterClock();
      // Hono parity: past, paused and draft events keep a plain honest empty
      // line because the RSVP block on the same page already says no seat
      // can be taken.
      const { outcome } = await resolve(
        KEY,
        fakeStore({
          event: { ...row(over), goingCount: 0 } as PublicEvent,
          attendees: [],
          answer: null,
        }),
        moderator ? memberSession(MOD_ID, true) : memberSession(),
      );
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") throw new Error("unreachable");
      const { renderDetail } = await buildKitEventDetailBundle();
      const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
      if (typeof verdict === "string") expect(html).toContain(verdict);
      else expect(html).toMatch(verdict);
      expect(html).toContain('data-testid="event-roster-empty"');
      expect(html).toContain(
        _label === "ended event" ? "No sign-ups are listed." : "No one is listed as going yet.",
      );
      expect(html).not.toMatch(/No RSVPs(\.| yet)/);
      expect(html).not.toContain("RSVP to start the list");
    },
  );

  it.each([
    ["past status", { status: "past" }, "This one has been and gone"],
    [
      "ended event",
      { startsAt: new Date("2020-01-10T20:00:00Z"), endsAt: new Date("2020-01-10T22:00:00Z") },
      /<h2 id="signup-record-heading"[^>]*>Sign-up record<\/h2>/,
    ],
    ["paused RSVPs", { rsvpOpen: false }, "Log in with Discord"],
  ])(
    "renders a plain guest zero-named-going line on %s, never a be-the-first nudge",
    async (_label, over, rsvpCopy) => {
      if (_label === "paused RSVPs") freezeRosterClock();
      // Drafts 403 for non-moderators, so the draft guest has no roster
      // surface to pin.
      const { outcome } = await resolve(
        KEY,
        fakeStore({
          event: { ...row(over), goingCount: 0 } as PublicEvent,
          attendees: [],
        }),
        GUEST,
      );
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") throw new Error("unreachable");
      const { renderDetail } = await buildKitEventDetailBundle();
      const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
      if (typeof rsvpCopy === "string") expect(html).toContain(rsvpCopy);
      else expect(html).toMatch(rsvpCopy);
      expect(html).toContain('data-testid="event-roster-guest-nudge"');
      expect(html).toContain(
        _label === "ended event" ? "No sign-ups are listed." : "No one is listed as going yet.",
      );
      expect(html).not.toMatch(/No RSVPs(\.| yet)/);
      expect(html).not.toContain("sign in to be the first");
    },
  );

  it("keeps the guest sign-in nudge on a past event with RSVPs they can still see", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "past" }), goingCount: 2 } as PublicEvent }),
      GUEST,
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain("This one has been and gone");
    expect(html).toContain('data-testid="event-roster-guest-nudge"');
    expect(html).toContain("2 going");
    expect(html).toContain("sign in to see who&#39;s in");
  });

  it("renders the member contract: attendees with profile links, no join pitch", async () => {
    const html = await memberHtml();
    expect(html).toContain('data-testid="event-attendees"');
    expect(html).toContain("Who&#39;s going (2)");
    expect(html).toContain(">ann<");
    expect(html).toContain('href="/members/100000000000000003"');
    expect(html).toContain('data-testid="event-attendees-refresh"');
    expect(html).not.toContain('data-testid="event-join-pitch"');
    // Signed-in header chrome mirrors the served sign-out form.
    expect(html).toContain('class="who">member<');
    expect(html).toContain('action="/logout"');
  });

  it("drives full and the waitlist CTA from seat occupancy, not the named count", async () => {
    // Nameless-seat regression pin: one named going row of a cap of two.
    // The label reads the attributable count while full, spots-left and the
    // CTA read occupancy — the same split the Hono page serves, so the Kit
    // page can never offer a seat the write path refuses.
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: { ...row({ capacity: 2 }), goingCount: 1, goingOccupancy: 2 } as PublicEvent,
        answer: null,
      }),
      memberSession(),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.goingCount).toBe(1);
    expect(outcome.model.goingOccupancy).toBe(2);
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-full="true"');
    expect(html).toContain('data-testid="waitlist-join"');
    expect(html).not.toContain('data-testid="rsvp-going"');
    // The lineup spots line reads occupancy too, not the named count.
    expect(html).toContain('data-testid="event-spots-left"');
    expect(html).toContain(">Full<");
  });

  it.each([
    ["maybe", "maybe", /down as a maybe/i],
    ["waitlisted", "waitlisted", /on the waitlist/i],
  ])(
    "member with a current %s answer and no listed going sees no listed going, never 'no RSVPs'",
    async (_label, status, answerCopy) => {
      freezeRosterClock();
      // Correction: the roster lists named going rows only, so an existing
      // maybe/waitlisted answer beside an empty roster must not be
      // contradicted by a "no RSVP responses" claim.
      const { outcome } = await resolve(
        KEY,
        fakeStore({
          event: { ...row(), goingCount: 0 } as PublicEvent,
          attendees: [],
          answer: { status, syncedToDiscordAt: null },
        }),
        memberSession(),
      );
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") throw new Error("unreachable");
      const { renderDetail } = await buildKitEventDetailBundle();
      const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
      expect(html).toMatch(answerCopy);
      expect(html).toContain('data-testid="event-roster-empty"');
      expect(html).toContain("No one is listed as going yet.");
      expect(html).not.toMatch(/No RSVPs(\.| yet)/);
      expect(html).not.toContain("RSVP to start the list");
    },
  );

  it("full by a nameless seat: waitlist CTA beside a neutral empty roster, never a first-going invite", async () => {
    freezeRosterClock();
    // Correction: capacity 1, goingOccupancy 1, named goingCount 0 and an
    // empty named roster — the divergent fixture shape from the
    // going-count/roster agreement contract. The page offers only the
    // waitlist, so roster copy must not invite a going RSVP.
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: { ...row({ capacity: 1 }), goingCount: 0, goingOccupancy: 1 } as PublicEvent,
        attendees: [],
        answer: null,
      }),
      memberSession(),
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.goingCount).toBe(0);
    expect(outcome.model.goingOccupancy).toBe(1);
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain("0 of 1 going");
    expect(html).toContain('data-testid="waitlist-join"');
    expect(html).not.toContain('data-testid="rsvp-going"');
    expect(html).toContain('data-testid="event-roster-empty"');
    expect(html).toContain("No one is listed as going yet.");
    expect(html).not.toMatch(/No RSVPs(\.| yet)|RSVP to start the list|sign in to be the first/);
  });

  it("renders draft and past states with their notices and noindex", async () => {
    const { renderDetail } = await buildKitEventDetailBundle();
    const draft = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "draft" }), goingCount: 0 } as PublicEvent }),
      memberSession(MOD_ID, true),
    );
    if (draft.outcome.kind !== "ok") throw new Error("unreachable");
    const draftHtml = renderDetail(draft.outcome.model as unknown as Record<string, unknown>);
    expect(draftHtml).toContain('data-testid="event-draft"');
    expect(draftHtml).toContain('name="robots" content="noindex, nofollow"');
    expect(draftHtml).not.toContain("text/markdown");
    const past = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "past" }), goingCount: 3 } as PublicEvent }),
    );
    if (past.outcome.kind !== "ok") throw new Error("unreachable");
    const pastHtml = renderDetail(past.outcome.model as unknown as Record<string, unknown>);
    expect(pastHtml).toContain('data-testid="event-past"');
    expect(pastHtml).toContain("text/markdown");
    // An ended past row still closes RSVP for members, but shows the sign-up record.
    const pastMember = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({
            status: "past",
            startsAt: new Date("2020-01-01T20:00:00Z"),
            endsAt: new Date("2020-01-01T22:00:00Z"),
          }),
          goingCount: 3,
        } as PublicEvent,
      }),
      memberSession(),
    );
    if (pastMember.outcome.kind !== "ok") throw new Error("unreachable");
    const pastMemberHtml = renderDetail(
      pastMember.outcome.model as unknown as Record<string, unknown>,
    );
    expect(pastMemberHtml).toContain("No Echo for this one. 3 listed sign-ups.");
    expect(pastMemberHtml).not.toContain(`action="/e/${KEY}/rsvp"`);
    expect(pastMemberHtml).not.toContain("Next one:");
  });

  // The host/join fields are independently optional, so each one renders on
  // its own: Hosted-by never waits on a joining link, and How-to-join opens
  // for instructions alone. Rendering all three together (the acceptance
  // fixtures) cannot catch a gate narrowed to a single field.
  it("renders Hosted by for an organizer with no joining details", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({ organizer_name: "Solo host", join_url: null, join_instructions: null }),
          goingCount: 3,
        } as PublicEvent,
      }),
    );
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.organizerName).toBe("Solo host");
    expect(outcome.model.joinUrl).toBeNull();
    expect(outcome.model.joinInstructions).toBeNull();
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toMatch(/data-testid="event-organizer"[^>]*>Solo host/);
    expect(html).not.toContain('data-testid="event-join-details"');
  });

  it("renders How to join for instructions with no joining link or organizer", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({
            organizer_name: null,
            join_url: null,
            join_instructions: "Ask at the desk for the room key.",
          }),
          goingCount: 3,
        } as PublicEvent,
      }),
    );
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.organizerName).toBeNull();
    expect(outcome.model.joinUrl).toBeNull();
    expect(outcome.model.joinInstructions).toBe("Ask at the desk for the room key.");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-join-details"');
    expect(html).toContain(
      'data-testid="event-join-instructions">Ask at the desk for the room key.',
    );
    expect(html).not.toContain('data-testid="event-public-join-link"');
    expect(html).not.toContain('data-testid="event-organizer"');
  });

  it("renders How to join for a joining link with no instructions or organizer", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({
            organizer_name: null,
            join_url: "https://meet.example.test/solo-room",
            join_instructions: null,
          }),
          goingCount: 3,
        } as PublicEvent,
      }),
    );
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.organizerName).toBeNull();
    expect(outcome.model.joinUrl).toBe("https://meet.example.test/solo-room");
    expect(outcome.model.joinInstructions).toBeNull();
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-join-details"');
    expect(html).toContain(
      '<a href="https://meet.example.test/solo-room" data-testid="event-public-join-link">',
    );
    expect(html).not.toContain('data-testid="event-join-instructions"');
    expect(html).not.toContain('data-testid="event-organizer"');
  });

  it("keeps a hostile title inside the data block on both renderers", async () => {
    const hostile = '</script><script>alert("xss")</script>';
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ title: hostile }), goingCount: 1 } as PublicEvent }),
    );
    if (outcome.kind !== "ok") throw new Error("unreachable");
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(outcome.model as unknown as Record<string, unknown>);
    // Svelte escapes the title text; the JSON-LD block is pre-escaped.
    expect(html).not.toContain("</script><script>");
    expect(html).toContain("alert(");
  });

  it.each([
    [1, KEY, `/e/${KEY}/rsvp`],
    [2, KEY, `/e/${KEY}/rsvp?attendees=2`],
    [3, "a/b%c d-é", "/e/a%2Fb%25c%20d-%C3%A9/rsvp?attendees=3"],
  ])("preserves page %i on the native RSVP action for %s", async (page, key, action) => {
    const { outcome } = await resolve(
      KEY,
      fakeStore(),
      memberSession(),
      null,
      `?attendees=${page}`,
    );
    if (outcome.kind !== "ok") throw new Error("unreachable");
    expect(outcome.model.attendeesPaging.page).toBe(page);
    const { renderDetail } = await buildKitEventDetailBundle();
    const html = renderDetail(withEventDetailHtml({ ...outcome.model, eventKey: key }));
    expect(html.match(/<form[^>]*action="([^"]*)"[^>]*data-rsvp-form/)?.[1]).toBe(action);
  });

  it("works without JavaScript: the RSVP state posts to the Hono controller", async () => {
    const html = await memberHtml();
    expect(html).toContain(`action="/e/${KEY}/rsvp"`);
    expect(html).toContain('data-testid="rsvp-confirmed"');
    expect(html).toContain('data-testid="rsvp-withdraw"');
    // Progressive enhancement only: the islands load after the form works.
    expect(html).toContain("/islands/rsvp-button.js");
    expect(html).toContain("/islands/copy-link.js");
    expect(html).toContain("/islands/going-count.js");
  });

  it("serves the live contract this port mirrors: roles, privacy and outage", async () => {
    const PUB = "01ARZ3NDEKTSV4RRFFQ69G5FAA";
    const PAST = "01ARZ3NDEKTSV4RRFFQ69G5FAB";
    const DRAFT = "01ARZ3NDEKTSV4RRFFQ69G5FAC";
    const SECRET = "test-session-secret-at-least-32-bytes-long";
    const byKey = new Map([
      [PUB, { ...row({ id: 7, eventKey: PUB, status: "published" }), goingCount: 2 }],
      [
        PAST,
        {
          ...row({
            id: 8,
            eventKey: PAST,
            status: "past",
            startsAt: new Date("2020-01-10T20:00:00Z"),
            endsAt: new Date("2020-01-10T22:00:00Z"),
          }),
          goingCount: 1,
        },
      ],
      [DRAFT, { ...row({ id: 9, eventKey: DRAFT, status: "draft" }), goingCount: 0 }],
    ]);
    const columns = Object.keys(getTableColumns(events)) as (keyof ReturnType<typeof row>)[];
    const toRow = (r: ReturnType<typeof row>) =>
      columns.map((key) => (r[key] instanceof Date ? (r[key] as Date).toISOString() : r[key]));
    const auditQueries: { sql: string; params: unknown[] }[] = [];
    const db = drizzle(async (sql, params) => {
      if (sql.includes("set_config(") || sql.startsWith('insert into "member_data_access_logs"')) {
        auditQueries.push({ sql, params });
        return { rows: [] };
      }
      if (sql.includes("row_number()")) return { rows: [] };
      if (sql.includes('from "rsvps"') && sql.includes("count(")) {
        return {
          rows: [
            [7, 2],
            [8, 1],
            [9, 0],
          ],
        };
      }
      if (sql.includes('"users"')) {
        return {
          rows: [
            [MEMBER_ID, "member"],
            ["100000000000000003", "ann"],
            ["100000000000000004", "bob"],
          ],
        };
      }
      if (sql.includes('from "rsvps"')) {
        if (Array.isArray(params) && params.includes("100000000000000002")) return { rows: [] };
        return { rows: [[MEMBER_ID, "going", null]] };
      }
      if (sql.includes('"event_key" =')) {
        const found = [...byKey.values()].find((r) => (params as unknown[]).includes(r.eventKey));
        return { rows: found ? [toRow(found)] : [] };
      }
      return { rows: [] };
    });
    // pg-proxy cannot open transactions. Keep the real audit recorder on the
    // local SQL fixture, including its transaction-scoped timeout setup.
    const transaction = vi.fn(async (run: (tx: Db) => Promise<unknown>) =>
      run(db as unknown as Db),
    );
    Object.assign(db, { transaction });
    const sessionStore = createMemorySessionStore();
    const honoEnv = {
      APP_URL: `${APP_URL}/`,
      SESSION_SECRET: SECRET,
      SESSION_STORE: sessionStore,
      ADMIN_DB: db as unknown as Db,
    } as unknown as Env;
    const cookieFor = async (userId: string, moderator: boolean) => {
      const token = newSessionToken();
      await sessionStore.create({
        tokenHash: await hashToken(token),
        userId,
        username: userId === MEMBER_ID ? "member" : "mod",
        avatar: null,
        member: true,
        moderator,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      return (
        await serializeSigned("__Host-two_session", token, SECRET, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        })
      ).split(";")[0]!;
    };
    const request = (cookie?: string, path = `/e/${PUB}`) =>
      app.request(path, cookie ? { headers: { cookie } } : {}, honoEnv);

    const guest = await request();
    expect(guest.status).toBe(200);
    const guestHtml = await guest.text();
    expect(guestHtml).toContain('data-testid="event-join-pitch"');
    expect(guestHtml).toContain('data-testid="event-copy-link"');
    expect(guestHtml).toContain('data-testid="event-jsonld"');
    expect(guestHtml).toContain('rel="canonical"');
    expect(guestHtml).not.toContain('data-testid="event-attendees"');
    expect(guestHtml).not.toContain(">ann<");
    expect(guest.headers.get("cache-control")).toBe("private, no-store");
    expect(guest.headers.get("vary")).toContain("Cookie");
    expect(transaction).not.toHaveBeenCalled();
    expect(auditQueries).toEqual([]);

    const member = await request(await cookieFor(MEMBER_ID, false));
    expect(member.status).toBe(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(auditQueries).toHaveLength(2);
    expect(auditQueries[0]!.sql).toBe(
      "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
    );
    expect(auditQueries[0]!.params).toEqual(["2000ms", "2000ms"]);
    expect(auditQueries[1]!.sql).toMatch(/^insert into "member_data_access_logs"/);
    expect(auditQueries[1]!.params).toContain(JSON.stringify(ATTENDEES.map((user) => user.id)));
    const memberHtml = await member.text();
    expect(memberHtml).toContain('data-testid="event-attendees"');
    expect(memberHtml).toContain("Who&#39;s going (3)");
    expect(memberHtml).toContain(">ann<");
    expect(memberHtml).not.toContain('data-testid="event-join-pitch"');

    expect((await request(undefined, `/e/${DRAFT}`)).status).toBe(403);
    const draftMod = await request(await cookieFor("100000000000000002", true), `/e/${DRAFT}`);
    expect(draftMod.status).toBe(200);
    expect(await draftMod.text()).toContain('data-testid="event-draft"');

    const past = await request(undefined, `/e/${PAST}`);
    expect(past.status).toBe(200);
    expect(past.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await past.text()).toContain('data-testid="event-past"');
  });

  it("formats wall time in the event zone and falls back for an unknown zone", async () => {
    const zoned = await resolve(
      KEY,
      fakeStore({
        event: {
          ...row({ timezone: "America/New_York" }),
          goingCount: 1,
        } as PublicEvent,
      }),
    );
    expect(zoned.outcome.kind).toBe("ok");
    if (zoned.outcome.kind !== "ok") throw new Error("unreachable");
    expect(zoned.outcome.model.zoneLabel).toBe("America/New_York");
    expect(zoned.outcome.model.whenText).toContain("January");
    expect(zoned.outcome.model.timeDatetime).toBe("2030-01-10T20:00:00.000Z");
    const broken = await resolve(
      KEY,
      fakeStore({ event: { ...row({ timezone: "Mars/Olympus" }), goingCount: 1 } as PublicEvent }),
    );
    expect(broken.outcome.kind).toBe("ok");
    if (broken.outcome.kind !== "ok") throw new Error("unreachable");
    expect(broken.outcome.model.zoneLabel).toBe("UTC");
    expect(broken.outcome.model.neighbors.next).toMatchObject({
      whenText: "Fri 1 Feb, 19:00 UTC",
      datetime: "2030-02-01T19:00:00.000Z",
    });
    expect(broken.outcome.model.whenText).toBe("2030-01-10T20:00:00.000Z");
  });
});

describe("event-detail gone presentation", () => {
  it("carries the branded gone model: alternatives, ICS entry and structured data", async () => {
    const startsAt = new Date("2030-02-01T19:00:00.456Z");
    const store = fakeStore({
      event: { ...row({ status: "cancelled" }), goingCount: 3 } as PublicEvent,
      related: [{ ...RELATED[0]!, startsAt }],
    });
    const attendeesFn = vi.fn(store.attendeesFn);
    const viewerRsvpFn = vi.fn(store.viewerRsvpFn);
    const { outcome } = await resolve(
      KEY,
      { ...store, attendeesFn, viewerRsvpFn },
      memberSession(),
    );
    expect(outcome.kind).toBe("gone");
    if (outcome.kind !== "gone") throw new Error("unreachable");
    expect(outcome.status).toBe(410);
    const model = outcome.model;
    expect(model.title).toBe("Chess night");
    expect(model.game).toBe("Chess");
    expect(model.eventKey).toBe(KEY);
    expect(model.icsUrl).toBe(`/events/${KEY}.ics`);
    expect(model.markdownAlternate).toBe(`/e/${KEY}.md`);
    expect(model.upcomingUrl).toBe("/events");
    expect(model.related).toHaveLength(1);
    expect(model.related[0]).toMatchObject({
      key: RELATED[0]!.eventKey,
      title: "Chess finals",
      location: "The lobby",
    });
    expect(model.related[0]!.whenText).toContain("2030");
    expect(model.related[0]!.datetime).toBe("2030-02-01T19:00:00.456Z");
    expect(model.jsonLd).toContain("https://schema.org/EventCancelled");
    expect(model.jsonLd).toContain("Chess night");
    expect(model.siteJsonLd).toContain("Together We Own");
    // Viewer-independent: no session-gated read runs for the static page.
    expect(attendeesFn).not.toHaveBeenCalled();
    expect(viewerRsvpFn).not.toHaveBeenCalled();
  });

  it.each(["relatedFn", "seriesFn"] as const)("keeps the 410 when %s fails", async (read) => {
    const store = fakeStore({
      event: { ...row({ status: "cancelled", recurrenceIndex: 1 }), goingCount: 3 } as PublicEvent,
    });
    const fail = vi.fn().mockRejectedValue(new Error("optional read down"));
    const upcoming = RELATED[0]!;
    const { outcome } = await resolve(KEY, {
      ...store,
      seriesFn: async () => ({ hosts: [], previous: null, next: null, upcoming }),
      [read]: fail,
    });
    expect(fail).toHaveBeenCalledOnce();
    expect(outcome.kind).toBe("gone");
    if (outcome.kind !== "gone") throw new Error("unreachable");
    expect(outcome.status).toBe(410);
    expect(outcome.headers["cache-control"]).toBe("private, no-store");
    expect(outcome.model.related.map(({ key }) => key)).toEqual(
      read === "relatedFn" ? [] : RELATED.map(({ eventKey }) => eventKey),
    );
    const nextHref = read === "relatedFn" ? `/e/${upcoming.eventKey}` : undefined;
    expect(outcome.model.nextDate?.href).toBe(nextHref);
    expect(outcome.model.title).toBe("Chess night");
  });

  it("renders the branded cancellation with a native next-date link", async () => {
    const upcoming = RELATED[0]!;
    const { outcome } = await resolve(KEY, {
      ...fakeStore({
        event: {
          ...row({ status: "cancelled", recurrenceIndex: 1 }),
          goingCount: 3,
        } as PublicEvent,
      }),
      seriesFn: async () => ({ hosts: [], previous: null, next: null, upcoming }),
    });
    if (outcome.kind !== "gone") throw new Error("unreachable");
    const { renderGone } = await buildKitEventDetailBundle();
    const html = renderGone(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="event-cancelled"');
    expect(html).toContain('data-testid="event-cancelled-alternatives"');
    expect(html).toContain("Chess finals");
    expect(html).toContain('data-testid="event-cancelled-ics"');
    expect(html).toContain('data-testid="event-jsonld"');
    expect(html).not.toContain('data-testid="event-attendees"');
    expect(html).not.toContain('data-testid="join-result"');
    const nextDateLinks = elements(parse(html))
      .filter((link) => link.tagName === "a" && textOf(link).trim() === "See the next date")
      .map((link) => attr(link, "href"));
    expect(nextDateLinks).toEqual([`/e/${upcoming.eventKey}`]);
  });

  it("maps the gone outcome onto the 410 branded error payload", async () => {
    const { outcome } = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "cancelled" }), goingCount: 3 } as PublicEvent }),
    );
    if (outcome.kind !== "gone") throw new Error("unreachable");
    const payload = eventDetailErrorPayload(outcome);
    expect(payload.status).toBe(410);
    expect(payload.body.message).toBe("This event was cancelled.");
    expect(payload.body.gone).toBe(outcome.model);
    expect(payload.body.missing).toBeUndefined();
  });
});

describe("event-detail missing presentation", () => {
  it("carries suggestion locations for the branded recovery section", async () => {
    const { outcome } = await resolve(KEY, fakeStore({ event: null }));
    expect(outcome.kind).toBe("missing");
    if (outcome.kind !== "missing") throw new Error("unreachable");
    expect(outcome.model.suggestions).toHaveLength(1);
    expect(outcome.model.suggestions[0]).toMatchObject({
      key: SUGGESTIONS[0]!.key,
      title: "Game night",
      location: "Voice channel",
    });
    expect(outcome.model.suggestions[0]!.datetime).toBe("2030-03-01T19:00:00.000Z");
  });

  it("renders the branded recovery with suggestion locations", async () => {
    const { outcome } = await resolve(KEY, fakeStore({ event: null }));
    if (outcome.kind !== "missing") throw new Error("unreachable");
    const { renderMissing } = await buildKitEventDetailBundle();
    const html = renderMissing(outcome.model as unknown as Record<string, unknown>);
    expect(html).toContain('data-testid="error-event-suggestions"');
    expect(html).toContain("Game night");
    expect(html).toContain("Voice channel");
  });

  it("maps the missing outcome onto the 404 branded error payload", async () => {
    const { outcome } = await resolve(KEY, fakeStore({ event: null }));
    if (outcome.kind !== "missing") throw new Error("unreachable");
    const payload = eventDetailErrorPayload(outcome);
    expect(payload.status).toBe(404);
    expect(payload.body.message).toBe("Not found");
    expect(payload.body.missing).toBe(outcome.model);
    expect(payload.body.gone).toBeUndefined();
  });
});

describe("event-detail join flash consumption", () => {
  it("deletes the cookie only on the GET that renders the banner", async () => {
    const flashed = await resolve(KEY, fakeStore(), GUEST, "added");
    if (flashed.outcome.kind !== "ok") throw new Error("unreachable");
    // The banner renders, so this GET consumes the one-shot flash.
    expect(eventDetailConsumesFlash(flashed.outcome, "GET")).toBe(true);
    // A repeat navigation no longer renders the banner: the bridge peek finds
    // no cookie, so the model carries no flash and nothing is consumed again.
    const replayed = await resolve(KEY, fakeStore(), GUEST, null);
    if (replayed.outcome.kind !== "ok") throw new Error("unreachable");
    expect(eventDetailConsumesFlash(replayed.outcome, "GET")).toBe(false);
    // Non-rendering requests never consume, even with a pending flash.
    expect(eventDetailConsumesFlash(flashed.outcome, "HEAD")).toBe(false);
    expect(eventDetailConsumesFlash(flashed.outcome, "POST")).toBe(false);
  });

  it("never consumes the flash on non-ok outcomes", async () => {
    const gone = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "cancelled" }), goingCount: 3 } as PublicEvent }),
      GUEST,
      "added",
    );
    expect(eventDetailConsumesFlash(gone.outcome, "GET")).toBe(false);
    const missing = await resolve(KEY, fakeStore({ event: null }), GUEST, "added");
    expect(eventDetailConsumesFlash(missing.outcome, "GET")).toBe(false);
    const forbidden = await resolve(
      KEY,
      fakeStore({ event: { ...row({ status: "draft" }), goingCount: 0 } as PublicEvent }),
      GUEST,
      "added",
    );
    expect(eventDetailConsumesFlash(forbidden.outcome, "GET")).toBe(false);
  });
});

describe("event-detail read throttle", () => {
  const requestFor = (path = `/e/${KEY}`) =>
    new Request(new URL(path, APP_URL).href, {
      method: "GET",
      headers: { host: "next.example.test" },
    });
  const testEnv = { APP_URL } as unknown as Env;

  it("runs the shared public-read budget before the render", async () => {
    const order: string[] = [];
    const guard = vi.fn(async () => {
      order.push("guard");
      return null;
    });
    const render = vi.fn(async () => {
      order.push("render");
      return new Response("kit");
    });
    const res = await dispatchEventDetailRequest(requestFor(), testEnv, render, guard);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("kit");
    expect(guard).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["guard", "render"]);
  });

  it("returns the 429 with its no-store, private headers and never renders", async () => {
    const render = vi.fn(async () => new Response("kit"));
    const limited = new Response("slow down", {
      status: 429,
      headers: { "cache-control": "no-store, private" },
    });
    const guard = vi.fn(async () => limited);
    const res = await dispatchEventDetailRequest(requestFor(), testEnv, render, guard);
    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(await res.text()).toBe("slow down");
    expect(render).not.toHaveBeenCalled();
  });
});

describe("Kit seat card derivation", () => {
  const PAUSED = { tone: "warn", text: "Paused" };
  const seatCard = async (
    over: Partial<typeof events.$inferSelect>,
    session: KitRequestSession,
    store: Partial<Parameters<typeof fakeStore>[0]> = {},
    search = "",
  ) => {
    const event = { ...row(over), goingCount: 3, goingOccupancy: 3 } as PublicEvent;
    const { outcome } = await resolve(KEY, fakeStore({ event, ...store }), session, null, search);
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    return outcome.model.seatCard;
  };

  it.each([
    ["open guest", {}, GUEST, "Log in to RSVP", null, "You'll come straight back here."],
    ["paused guest", { rsvpOpen: false }, GUEST, "Log in to RSVP", PAUSED, RSVP_COPY.paused],
    ["open member", {}, memberSession(), "Your RSVP", null, null],
    ["paused member", { rsvpOpen: false }, memberSession(), "Your RSVP", PAUSED, null],
  ] as const)("%s", async (_name, over, session, heading, tag, note) => {
    expect(await seatCard(over, session)).toEqual({ heading, tag, note });
  });

  it.each([
    ["past status", { status: "past" }],
    ["ended published", { endsAt: new Date("2020-01-01T00:00:00Z") }],
  ] as const)("closed %s hides the pause tag and note for guests and members", async (_n, over) => {
    for (const rsvpOpen of [true, false]) {
      for (const session of [GUEST, memberSession()]) {
        expect(await seatCard({ ...over, rsvpOpen }, session)).toEqual({
          heading: "RSVPs closed",
          tag: null,
          note: null,
        });
      }
    }
  });

  it("shows a closed card for a draft visible to a moderator", async () => {
    for (const rsvpOpen of [true, false]) {
      expect(await seatCard({ status: "draft", rsvpOpen }, memberSession(MOD_ID, true))).toEqual({
        heading: "RSVPs closed",
        tag: null,
        note: null,
      });
    }
  });

  it.each(["draft", "published"])("review mode clears every field for %s", async (status) => {
    for (const rsvpOpen of [true, false]) {
      expect(
        await seatCard({ status, rsvpOpen }, memberSession(MOD_ID, true), {}, "?review=1"),
      ).toEqual({ heading: null, tag: null, note: null });
    }
  });

  it("ignores answer, position, occupancy and capacity", async () => {
    const answers: (ViewerRsvp | null)[] = [
      null,
      { status: "going", syncedToDiscordAt: null },
      { status: "maybe", syncedToDiscordAt: null },
      { status: "waitlisted", syncedToDiscordAt: null },
    ];
    for (const rsvpOpen of [true, false]) {
      for (const session of [GUEST, memberSession()]) {
        const baseline = await seatCard({ rsvpOpen }, session, { answer: null });
        for (const answer of answers) {
          for (const waitlist of [null, 1, 5]) {
            for (const [goingOccupancy, capacity] of [
              [0, 10],
              [10, 10],
              [99, 10],
              [3, null],
            ] as const) {
              const event = {
                ...row({ rsvpOpen, capacity }),
                goingCount: goingOccupancy,
                goingOccupancy,
              } as PublicEvent;
              const { outcome } = await resolve(
                KEY,
                fakeStore({ event, answer, waitlist }),
                session,
              );
              if (outcome.kind !== "ok") throw new Error(outcome.kind);
              expect(outcome.model.seatCard).toEqual(baseline);
            }
          }
        }
      }
    }
  });
});

describe("Kit event facts list (C6)", () => {
  it("lists Host then Game in kit order from real model data", () => {
    expect(kitEventFacts({ organizerName: "Vexa", game: "Chess" })).toEqual([
      { key: "Host", value: "Vexa" },
      { key: "Game", value: "Chess" },
    ]);
  });

  it.each([
    [{ organizerName: null, game: "Chess" }, [{ key: "Game", value: "Chess" }]],
    [{ organizerName: "Vexa", game: null }, [{ key: "Host", value: "Vexa" }]],
    [{ organizerName: "  ", game: "" }, []],
    [{ organizerName: null, game: null }, []],
  ] as const)("omits unavailable data: %j", (input, expected) => {
    expect(kitEventFacts({ ...input })).toEqual(expected);
  });

  it("never invents Room, Repeats, Talk or Share rows", async () => {
    const facts = kitEventFacts({ organizerName: "Vexa", game: "Chess" });
    expect(facts.map((fact) => fact.key)).not.toContain("Room");
    expect(facts.map((fact) => fact.key)).not.toContain("Repeats");
    expect(facts.map((fact) => fact.key)).not.toContain("Talk");
    expect(facts.map((fact) => fact.key)).not.toContain("Share");
  });

  const hosted = (organizer_name: string | null, game: string | null) =>
    fakeStore({
      event: { ...row({ organizer_name, game }), goingCount: 3 } as PublicEvent,
    });
  const renderFor = async (store: KitEventDetailStore, session: KitRequestSession) => {
    const { outcome } = await resolve(KEY, store, session);
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const { renderDetail } = await buildKitEventDetailBundle();
    return renderDetail(outcome.model as unknown as Record<string, unknown>);
  };

  it.each([
    ["guest", GUEST],
    ["member", memberSession()],
  ] as const)(
    "renders the facts box once in the rail for a %s, with Host not duplicated",
    async (_n, session) => {
      const html = await renderFor(hosted("Vexa", "Chess"), session);
      const box =
        html.match(/<section class="[^"]*event-facts[^"]*"[\s\S]*?<\/section>/)?.[0] ?? "";
      expect(box).toContain('data-testid="kit-event-facts"');
      expect(box).toContain('aria-label="Event facts"');
      expect(box.match(/<dt\b[^>]*>Host<\/dt>/)?.index).toBeTypeOf("number");
      expect(box.match(/<dt\b[^>]*>Host<\/dt>/)?.index ?? -1).toBeLessThan(
        box.match(/<dt\b[^>]*>Game<\/dt>/)?.index ?? -1,
      );
      expect(box).toMatch(/data-testid="event-organizer"[^>]*>Vexa<\/p>/);
      expect(box).toContain("Chess");
      expect(box).not.toMatch(/<dt\b[^>]*>Room<\/dt>/);
      expect(box).not.toMatch(/<dt\b[^>]*>Repeats<\/dt>/);
      expect(box).not.toMatch(/<dt\b[^>]*>Talk<\/dt>/);
      expect(box).not.toMatch(/<dt\b[^>]*>Share<\/dt>/);
      // Host appears once: the metadata list no longer renders its own row.
      expect(html.match(/data-testid="event-organizer"/g)).toHaveLength(1);
      expect(html).not.toContain("<dt>Hosted by</dt>");
      // The box sits in the rail ahead of the shared share leaf, which keeps the
      // only copy-link/share hooks.
      expect(html.indexOf('data-testid="kit-event-facts"')).toBeLessThan(
        html.indexOf('data-testid="event-link-url"'),
      );
      expect(html.match(/data-testid="event-copy-link"/g)).toHaveLength(1);
      expect(html).toContain("<dt>Where</dt>");
    },
  );

  it("adds no member data to the facts for guests", async () => {
    const html = await renderFor(hosted("Vexa", "Chess"), GUEST);
    const box = html.match(/<section class="[^"]*event-facts[^"]*"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(box).not.toContain("/members/");
    expect(box).not.toContain("<a ");
    expect(html).not.toContain('data-testid="event-attendees"');
    expect(html).not.toContain(">ann<");
  });

  it("omits the box, and keeps the metadata untouched, when nothing is available", async () => {
    const html = await renderFor(hosted(null, null), GUEST);
    expect(html).not.toContain('data-testid="kit-event-facts"');
    expect(html).not.toContain('data-testid="event-organizer"');
    expect(html).toContain("<dt>Where</dt>");
  });

  it("renders only Game when there is no host", async () => {
    const html = await renderFor(hosted(null, "Chess"), GUEST);
    expect(html).toContain('data-testid="kit-event-facts"');
    expect(html).toMatch(/<dt\b[^>]*>Game<\/dt>/);
    expect(html).not.toMatch(/<dt\b[^>]*>Host<\/dt>/);
  });

  it("leaves the shared Hono metadata host row unchanged by default", () => {
    const model = {
      eventKey: KEY,
      status: "published",
      whenText: "w",
      endsWhenText: "e",
      timeDatetime: "",
      endsAt: "",
      zoneLabel: "UTC",
      location: null,
      directionsUrl: null,
      organizerName: "Vexa",
      goingCount: 0,
      goingOccupancy: 0,
      capacity: null,
    };
    const props = { model, showTimeFromNow: true, showSpotsLeft: true };
    const hono = jsx(EventMetadata, props).toString();
    expect(hono).toContain("<dt>Hosted by</dt>");
    expect(hono).toContain('data-testid="event-organizer">Vexa</p>');
    const kit = jsx(EventMetadata, { ...props, omitHost: true }).toString();
    expect(kit).not.toContain("Hosted by");
    expect(kit).not.toContain("event-organizer");
  });
});
