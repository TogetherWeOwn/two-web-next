import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/index";
import { resolveKitEventEdit, type KitEventEditRow } from "../src/admin/kit-event-edit";
import { EventFormFields } from "../src/admin/pages/event-form-fields";
import { renderSitePage } from "../src/site-page";
import { eventRow } from "./helpers/admin-validation-correction";
import { attr, controlNamed, submittedFields } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

const values = {
  accessibility_notes: '</textarea><script>alert("notes")</script>',
  organizer_name: 'Sam " & <host>',
  join_url: 'https://example.test/?a=1&b="two"',
  join_instructions: "<img src=x onerror=alert(1)>",
};
let renderPage: RenderPage;
let cleanup: () => void;
beforeAll(async () => {
  ({ renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/admin/events/[key]/+page.svelte",
  ));
});
afterAll(() => cleanup?.());

describe("shared event public fields", () => {
  it("uses the same escaped fields in Hono and the Kit view, at the same form positions", async () => {
    const row: KitEventEditRow = {
      eventKey: "PUBLIC01",
      title: "Public fields",
      game: null,
      description: null,
      accessibilityNotes: values.accessibility_notes,
      organizer_name: values.organizer_name,
      join_url: values.join_url,
      join_instructions: values.join_instructions,
      startsAt: new Date("2026-07-01T19:00:00Z"),
      endsAt: new Date("2026-07-01T20:00:00Z"),
      timezone: "Europe/London",
      location: null,
      capacity: null,
      status: "draft",
      rsvpOpen: true,
      recurrenceFrequency: null,
    };
    const result = await resolveKitEventEdit(
      row.eventKey,
      {},
      {
        db: {} as Db,
        get: async () => row,
        list: async () => ({ rows: [], total: 0 }),
      },
    );
    if (result.kind !== "ok") throw new Error("expected edit view");
    const kit = renderPage({ view: result.view });
    const hono = String(
      EventFormFields({ mode: "edit", values, errors: {}, action: "/admin/events/PUBLIC01" }),
    );
    for (const html of [kit, hono]) {
      expect(submittedFields(html)).toMatchObject(values);
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain('<script>alert("notes")');
      const form = html.slice(html.indexOf("<form"));
      const order = [...form.matchAll(/ name="([a-z_]+)"/g)].map((m) => m[1]);
      expect(order.slice(0, 13)).toEqual([
        "saved_baseline",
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
      ]);
    }
  });

  it.each([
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
  ])("shares retained %s values and error associations without active markup", async (name) => {
    const retained = { [name]: '</textarea><script>alert("draft")</script>' };
    const errors = { [name]: "Correct <this>" };
    const kit = await renderSitePage({
      kind: "admin-event-edit",
      row: eventRow,
      values: retained,
      errors,
    });
    const hono = String(
      EventFormFields({ mode: "edit", values: retained, errors, action: "/admin/events/PUBLIC01" }),
    );
    const id = `f-${name.replaceAll("_", "-")}`;
    const hinted = !["title", "game", "description", "location", "capacity"].includes(name);
    for (const html of [kit, hono]) {
      const control = controlNamed(html, name)!;
      expect(submittedFields(html)[name]).toBe(retained[name]);
      expect(attr(control, "id")).toBe(id);
      expect(attr(control, "aria-invalid")).toBe("true");
      expect(attr(control, "aria-describedby")).toBe(
        hinted && !name.endsWith("_at") ? `${id}-hint ${id}-error` : `${id}-error`,
      );
      expect(html).toContain(`data-testid="error-${name}"`);
      expect(html).toContain("Correct &lt;this");
      expect(html).not.toContain('<script>alert("draft")');
    }
  });
});
