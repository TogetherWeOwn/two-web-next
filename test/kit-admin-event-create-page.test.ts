import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildEventCreateView } from "../src/admin/kit-event-create";
import { renderSitePage } from "../src/site-page";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { attr, controlNamed, submittedFields } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

let kit: Awaited<ReturnType<typeof createKitSsrRenderer>>;
let page = "";
beforeAll(async () => {
  kit = await createKitSsrRenderer("web/src/routes/admin/events/new/+page.svelte");
  page = kit.renderPage(buildEventCreateView());
});
afterAll(() => kit?.cleanup());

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
  "recurrence_frequency",
  "recurrence_count",
  "recurrence_ends_on",
];
const scripts = (html: string) =>
  [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map((m) => m[1]);

describe("Kit event-create page contract", () => {
  it("posts a draft-first form to the create endpoint", () => {
    expect(page).toMatch(/<form method="post" action="\/admin\/events" data-event-editor="">/);
    expect(page).toMatch(
      /<button type="submit"[^>]*data-testid="save-event">Create draft<\/button>/,
    );
    expect(page).toContain('<a href="/admin/events">Cancel</a>');
    expect(page).toContain("<title>New event — TWO admin</title>");
  });

  it("keeps every field name, id and recurrence control the E2E suite drives", () => {
    for (const name of FIELDS) {
      expect(page).toContain(`id="f-${name.replaceAll("_", "-")}" name="${name}"`);
    }
    expect(page).toContain("Does not repeat");
    expect(page).toContain('value="weekly"');
    expect(page).toContain("Occurrences (including the first, max 52)");
    expect(page).toContain("Repeat until (YYYY-MM-DD)");
    expect(attr(controlNamed(page, "timezone")!, "value")).toBe("America/Chicago");
  });

  it("starts clean and watches the session", () => {
    expect(page).not.toContain("data-event-draft");
    expect(page).not.toContain("aria-invalid");
    expect(page).not.toContain('data-testid="form-errors"');
    expect(scripts(page)).toEqual([
      "/islands/auth-status.js",
      "/islands/admin-event-text-limits.js",
      "/islands/admin-event-editor.js",
    ]);
    expect(page.match(/data-event-text-limit=/g)).toHaveLength(7);
    expect(page).not.toMatch(/\son[a-z]+=/);
  });

  it("ships no hydration bundle", () => {
    const load = readFileSync("web/src/routes/admin/events/new/+page.server.ts", "utf8");
    expect(load).toContain("csr = false");
  });
});

describe("refused event create", () => {
  const values = {
    title: '<b>"Night"</b> & more',
    description: 'Line one\nLine <two> & "three"',
    starts_at: '<bad&time>"',
    ends_at: "2030-01-01 19:00",
    timezone: "",
    location: "Hall\nB",
    recurrence_frequency: "weekly",
    recurrence_count: "99",
  };
  const errors = {
    starts_at: 'Not a date and time: <bad&time>"',
    location: "Check the location.",
    recurrence_count: "Pick 52 or fewer.",
    form: "Something else is wrong.",
  };
  const refuse = () => renderSitePage({ kind: "admin-event-new", values, errors });

  it("returns every submitted value in the form the page shows", async () => {
    const html = await refuse();
    const { recurrence_frequency: _select, ...typed } = values;
    expect(submittedFields(html)).toMatchObject({
      ...typed,
      description: 'Line one\r\nLine <two> & "three"',
      location: "Hall\r\nB",
      timezone: "America/Chicago",
      game: "",
    });
    expect(html).toMatch(/<option value="weekly" selected="">/);
    expect(html).not.toContain("<b>");
    const names = (source: string) =>
      [...source.slice(source.indexOf("<form")).matchAll(/ name="([a-z_]+)"/g)].map((m) => m[1]);
    expect(names(html)).toEqual(names(page));
  });

  it("links the summary to each invalid field and marks the form as a draft", async () => {
    const html = await refuse();
    expect(html).toContain('role="alert" tabindex="-1" data-testid="form-errors"');
    expect(html).toContain('data-event-draft=""');
    for (const name of ["starts_at", "location", "recurrence_count"] as const) {
      const id = `f-${name.replaceAll("_", "-")}`;
      expect(html).toContain(`<a href="#${id}">`);
      expect(html).toContain(`data-testid="error-${name}"`);
      expect(attr(controlNamed(html, name)!, "aria-invalid")).toBe("true");
      expect(attr(controlNamed(html, name)!, "aria-describedby")).toBe(`${id}-error`);
    }
    expect(withoutSvelteMarkers(html)).toContain("<li>Something else is wrong.</li>");
    expect(attr(controlNamed(html, "title")!, "aria-invalid")).toBeUndefined();
  });

  it("does not watch the session, because the page is the answer to a POST", async () => {
    expect(scripts(await refuse())).toEqual([
      "/islands/admin-event-text-limits.js",
      "/islands/admin-event-editor.js",
    ]);
  });
});
