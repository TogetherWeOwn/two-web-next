import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/index";
import {
  refusedEventEditorView,
  resolveKitEventEdit,
  type EventEditorView,
  type KitEventEditRosterRow,
  type KitEventEditRow,
} from "../src/admin/kit-event-edit";
import { attr, controlNamed, elements, submittedFields, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { parse } from "parse5";

const eventRow: KitEventEditRow = {
  eventKey: "EVTPAGE01",
  title: "Page night",
  game: null,
  description: null,
  startsAt: new Date("2026-07-01T19:00:00.000Z"),
  endsAt: new Date("2026-07-01T21:00:00.000Z"),
  timezone: "Europe/London",
  location: null,
  capacity: null,
  status: "draft",
  rsvpOpen: true,
  recurrenceFrequency: null,
};
const rosterRow: KitEventEditRosterRow = {
  username: "mod",
  status: "going",
  answeredAt: new Date("2026-06-01T12:00:00.000Z"),
};

let kit: Awaited<ReturnType<typeof createKitSsrRenderer>>;
beforeAll(async () => {
  kit = await createKitSsrRenderer("web/src/routes/admin/events/[key]/+page.svelte");
});
afterAll(() => kit?.cleanup());

async function editPage(
  rawQuery: Record<string, string> = {},
  list: { rows: KitEventEditRosterRow[]; total: number } = { rows: [], total: 0 },
  over: Partial<KitEventEditRow> = {},
): Promise<string> {
  const outcome = await resolveKitEventEdit(eventRow.eventKey, rawQuery, {
    db: {} as Db,
    get: async () => ({ ...eventRow, ...over }),
    list: async () => list,
    now: new Date("2026-06-15T12:00:00.000Z"),
  });
  if (outcome.kind !== "ok") throw new Error(`expected ok view, got ${outcome.kind}`);
  return kit.renderPage({ view: outcome.view });
}

const scripts = (html: string) =>
  [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map((m) => m[1]);
const labelled = (html: string, label: string) => {
  const section = elements(parse(html)).find(
    (el) => el.tagName === "section" && attr(el, "aria-label") === label,
  );
  return section && textOf(section).replace(/\s+/g, " ").trim();
};

const load = readFileSync("web/src/routes/admin/events/[key]/+page.server.ts", "utf8");

const FIELDS = [
  "title",
  "game",
  "description",
  "accessibility_notes",
  "starts_at",
  "ends_at",
  "timezone",
  "location",
  "organizer_name",
  "join_url",
  "join_instructions",
  "capacity",
];

describe("Kit event-edit page contract", () => {
  it("posts the edit form to the shared update URL with the editor guard", async () => {
    const html = await editPage();
    expect(html).toContain(
      '<form method="post" action="/admin/events/EVTPAGE01" data-event-editor="">',
    );
    expect(html).toMatch(/<button type="submit"[^>]*data-testid="save-event">Save<\/button>/);
    expect(html).toMatch(/<a [^>]*href="\/admin\/events">Cancel<\/a>/);
    expect(html).toContain("<title>Edit Page night — TWO admin</title>");
    expect(submittedFields(html).saved_baseline).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps every field name, id and label the E2E suite drives", async () => {
    const html = await editPage();
    for (const name of FIELDS) {
      expect(html).toContain(`id="f-${name.replaceAll("_", "-")}" name="${name}"`);
    }
    expect(html).toContain("Starts (local wall time, YYYY-MM-DD HH:mm)");
    expect(html).toContain("Ends (local wall time, YYYY-MM-DD HH:mm)");
    expect(html).toContain("The IANA zone the wall time above is typed in. Storage is UTC.");
    expect(html).toContain("Capacity (empty = unlimited)");
  });

  it("shows the series-move note instead of the create-only recurrence fieldset", async () => {
    expect(await editPage()).not.toContain('data-testid="series-info"');
    const html = await editPage({}, undefined, { recurrenceFrequency: "weekly" });
    expect(html).toMatch(/data-testid="series-info">Part of a weekly series\./);
    expect(html).not.toContain("recurrence_");
  });

  it("offers the saved-draft review only when the view asks for it", async () => {
    expect(await editPage()).not.toContain('data-testid="event-saved-review"');
    expect(await editPage({ saved: "1" })).toMatch(
      /<p class="notice" role="status" data-testid="event-saved-review">\s*Saved\. <a class="link" href="\/e\/EVTPAGE01\?review=1">Review the saved event before publishing<\/a>/,
    );
  });

  it("offers each status only the transitions it allows", async () => {
    const actions = (html: string) =>
      [...html.matchAll(/action="\/admin\/events\/EVTPAGE01\/([a-z-]+)"/g)].map((m) => m[1]);
    expect(actions(await editPage())).toEqual(["publish", "cancel", "duplicate"]);
    const published = await editPage({}, undefined, { status: "published" });
    expect(actions(published)).toEqual(["cancel", "duplicate", "rsvp-pause"]);
    expect(published).toContain('data-testid="rsvp-pause-review"');
    expect(
      actions(await editPage({}, undefined, { status: "published", rsvpOpen: false })),
    ).toEqual(["cancel", "duplicate", "rsvp-reopen"]);
    expect(actions(await editPage({}, undefined, { status: "cancelled" }))).toEqual(["duplicate"]);
    expect((await editPage()).toLowerCase()).not.toContain("delete");
  });

  it("keeps the roster section: search, sort, range, table and paging", async () => {
    const html = await editPage(
      { roster_page: "2" },
      { rows: Array.from({ length: 100 }, () => rosterRow), total: 250 },
    );
    expect(html).toContain('<section id="rsvp-roster" aria-label="RSVP roster"');
    expect(html).toContain("RSVPs (250)");
    expect(html).toContain("Showing 101-200 of 250 responses");
    expect(html).toContain("Save event changes before searching or sorting the roster.");
    expect(html).toContain('data-testid="roster-range"');
    expect(html).toContain('name="roster_q"');
    expect(html).toContain('name="roster_sort"');
    expect(html).toContain('name="roster_order"');
    expect(html).toContain("Search members");
    expect(html).toContain('data-testid="roster-table"');
    expect(html).toContain('aria-label="RSVP roster pages"');
    expect(html).toContain('rel="prev"');
    expect(html).toContain('rel="next"');
    const lastPage = await editPage(
      { roster_page: "2" },
      { rows: Array.from({ length: 50 }, () => rosterRow), total: 150 },
    );
    expect(lastPage).toContain("Showing 101-150 of 150 responses");
    expect(lastPage).toContain('rel="prev"');
    expect(lastPage).not.toContain('rel="next"');
    const empty = await editPage();
    expect(empty).toContain('data-testid="roster-empty"');
  });

  it("labels roster instants in UTC and keeps bad rows visible", async () => {
    const html = await editPage(
      {},
      {
        rows: [
          { ...rosterRow, status: "waitlisted", waitlistPosition: 3 },
          { username: "broken", status: "going", answeredAt: new Date(Number.NaN) },
        ],
        total: 2,
      },
    );
    expect(html).toContain("latest response update in UTC");
    expect(html).toContain('class="admin-chronology"');
    expect(html).toContain(
      '<time datetime="2026-06-01T12:00:00.000Z">2026-06-01 12:00:00 UTC</time>',
    );
    expect(html).toContain("broken");
    expect(html).toContain("Unrenderable time");
    expect(html).toContain("#3");
    expect(html.match(/>Not waitlisted</g) ?? []).toHaveLength(1);
    expect(html.match(/<time\b/g) ?? []).toHaveLength(1);
  });

  it("loads the session, text-limit, baseline and editor islands in that order", async () => {
    const html = await editPage();
    expect(scripts(html)).toEqual([
      "/islands/auth-status.js",
      "/islands/admin-event-text-limits.js",
      "/islands/admin-save-baseline.js",
      "/islands/admin-event-editor.js",
    ]);
    expect(html.match(/data-event-text-limit=/g)).toHaveLength(7);
    expect(html).not.toContain("data-event-draft");
    expect(html).not.toMatch(/\son[a-z]+=/);
  });

  it("binds the admitted form action and ships no hydration bundle", () => {
    expect(load).toContain("csr = false");
    expect(load).toContain("export const actions = adminFormActions");
    expect(load).toContain("resolveKitEventEdit");
    expect(load).toContain("params.key");
  });
});

describe("refused event edit", () => {
  const saved = { ...eventRow, updatedAt: new Date("2026-06-10T09:08:07.000Z") };
  const values = {
    saved_baseline: "a".repeat(64),
    title: 'Retained <draft> & "quotes"',
    starts_at: "nope",
    timezone: "Europe/London",
    description: "One\nTwo",
    location: 7,
  };
  const errors = { title: "Check title", starts_at: "Check start", timezone: "Check timezone" };
  const refuse = (page: Partial<Parameters<typeof refusedEventEditorView>[0]>): EventEditorView =>
    refusedEventEditorView({ row: saved, values, errors, ...page });
  const render = (view: EventEditorView) => kit.renderPage({ view });

  it("shows the submitted values and errors in the same form as the edit page", async () => {
    const html = render(refuse({ rosterHiddenNotice: true }));
    expect(submittedFields(html)).toMatchObject({
      saved_baseline: "a".repeat(64),
      title: 'Retained <draft> & "quotes"',
      starts_at: "nope",
      description: "One\r\nTwo",
      location: "",
      capacity: "",
    });
    expect(html).toContain('data-testid="form-errors"');
    expect(html).toContain('<a href="#f-starts-at">');
    expect(html).toContain('data-event-draft=""');
    expect(attr(controlNamed(html, "timezone")!, "aria-describedby")).toBe(
      "f-timezone-hint f-timezone-error",
    );
    expect(html).not.toContain("<draft>");
    const names = (source: string) => [...source.matchAll(/ name="([a-z_]+)"/g)].map((m) => m[1]);
    expect(names(html)).toEqual(names(await editPage()).filter((n) => !n!.startsWith("roster_")));
  });

  it("hides the roster after an invalid save and says how to see it again", () => {
    const html = render(refuse({ rosterHiddenNotice: true }));
    expect(html).not.toContain('id="rsvp-roster"');
    expect(html).toContain('data-testid="roster-hidden-notice"');
    expect(labelled(html, "RSVP roster")).toBe(
      "RSVPs The RSVP roster is hidden here because this save was refused. No RSVP data has changed — every response is still recorded. Reload the edit page to show the roster again. Reloading discards the unsaved edits currently shown, so fix the highlighted fields and save first if you want to keep them.",
    );
  });

  it("says nothing about the roster after a refused publish or duplicate", () => {
    const html = render(refuse({}));
    expect(html).toContain('data-testid="form-errors"');
    expect(labelled(html, "RSVP roster")).toBeUndefined();
  });

  it("watches the session only on a stale or unverified save", () => {
    const islands = [
      "/islands/admin-event-text-limits.js",
      "/islands/admin-save-baseline.js",
      "/islands/admin-event-editor.js",
    ];
    expect(scripts(render(refuse({})))).toEqual(islands);
    expect(scripts(render(refuse({ saveRefused: "stale" })))).toEqual([
      "/islands/auth-status.js",
      ...islands,
    ]);
  });

  it.each([
    ["stale", "Someone else saved this event after you opened it."],
    ["unverified", "This form’s saved version could not be verified."],
  ] as const)("explains a %s save, even when the fields are valid", (saveRefused, reason) => {
    const html = render(refuse({ saveRefused, errors: {}, rosterHiddenNotice: true }));
    expect(html).toContain(reason);
    expect(html).toContain('role="alert" tabindex="-1" data-testid="stale-save"');
    expect(html).toContain('data-event-draft=""');
    expect(html).toContain(
      '<time datetime="2026-06-10T09:08:07.000Z">2026-06-10T09:08:07.000Z</time>',
    );
    expect(html).not.toContain("Also fix before saving:");
    expect(html).not.toContain('data-testid="form-errors"');
    expect(html).toMatch(
      /<a href="\/admin\/events\/EVTPAGE01" target="_blank" rel="noopener" data-testid="stale-open-latest">/,
    );
    expect(html).toContain('<a href="/admin/events/EVTPAGE01" data-testid="stale-discard-draft">');
    expect(labelled(html, "RSVP roster")).toBe(
      "RSVPs The RSVP roster is hidden because this save was refused. No RSVP data has changed. Open the latest version to see the roster.",
    );
  });

  it("lists the field errors inside the stale notice and omits an unreadable save time", () => {
    const html = render(
      refuse({ saveRefused: "stale", row: { ...saved, updatedAt: new Date(Number.NaN) } }),
    );
    expect(html).toContain("Also fix before saving:");
    expect(html).toContain('<a href="#f-title">');
    expect(html).toContain('data-testid="error-title"');
    expect(html).not.toContain("Latest save:");
    expect(html.match(/data-admin-validation-summary/g)).toHaveLength(1);
  });
});
