// Run after npm run build --prefix web. Actual Kit Server/respond, root layout,
// leaf components and generated styles; only hooks and data loads are fixtures.
// Admin intentionally has csr=false: the shipped islands still execute.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { build } from "esbuild";
import { chromium } from "playwright";
import { eventRow, featuredRow } from "../test/helpers/admin-validation-correction.ts";
import { parseEventListQuery } from "../src/admin/event-list.ts";
import { featuredListUrl, parseFeaturedListQuery } from "../src/admin/featured-list-query.ts";
import { buildEventCreateView } from "../src/admin/kit-event-create.ts";
import { resolveKitEventEdit } from "../src/admin/kit-event-edit.ts";
import { buildEventListView } from "../src/admin/kit-events.ts";
import { resolveKitFeaturedEdit } from "../src/admin/kit-featured-edit.ts";
import { EventFormPage, FeaturedFormPage } from "../src/admin/pages.tsx";
import { EventEditableFields } from "../src/admin/pages/event-editable-fields.tsx";
import { parseRecurrenceForm } from "../src/admin/recurrence.ts";
import { parseJoinAttemptsQuery } from "../src/admin/table-list.ts";
import { parseHumanEventForm, ValidationError } from "../src/admin/validation.ts";

const output = resolve("web/.svelte-kit/output");
const evidence = process.env.KIT_ADMIN_CONTRAST_EVIDENCE_DIR;
const origin = "http://kit-admin.test";
const createDetails = {
  organizer_name: "Riley & friends",
  join_url: "https://example.com/lobby",
  join_instructions: "Use the public lobby.\nAsk the host for the next game.",
};
// Rejected submissions: the shipped parsers decide the errors, so the
// invalid fixtures render what a moderator sees after a real 422.
const createRejected = {
  title: "Game night",
  starts_at: "2026-11-04 20:00",
  ends_at: "2026-11-04 22:00",
  timezone: "Europe/London",
  accessibility_notes: "Step-free entrance. ".repeat(55).trim(),
  organizer_name: "Riley & friends ".repeat(35).trim(),
  join_url: "lobby.example.com/join",
  join_instructions: "Use the public lobby. ".repeat(240).trim(),
  recurrence_frequency: "weekly",
  recurrence_count: "53",
};
const editRejectedTitle = "Game night moved to the big room ".repeat(4).trim();

/** Field errors from the shipped parsers, merged as the create route does. */
function rejectedFields(values, ...parsers) {
  const fields = {};
  for (const parse of parsers) {
    try {
      parse(values);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      Object.assign(fields, err.fields);
    }
  }
  return fields;
}
const createErrors = rejectedFields(createRejected, parseHumanEventForm, parseRecurrenceForm);
assert.deepEqual(
  Object.keys(createErrors).sort(),
  ["accessibility_notes", "join_instructions", "join_url", "organizer_name", "recurrence_count"],
  "the rejected create submission fails exactly the fields the fixture exercises",
);
let scratch;
let browser;
let server;
let fixtures;

async function assertAdminNavigation(page, currentHref) {
  const nav = page.getByRole("navigation", { name: "Administration", exact: true });
  const destinations = [
    ["Events", "/admin/events"],
    ["Featured", "/admin/featured"],
    ["Join attempts", "/admin/join-attempts"],
    ["Activity log", "/admin/activity-log"],
    ["Site", "/"],
  ];
  assert.deepEqual(
    await nav
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) => [
          link.textContent.trim(),
          link.getAttribute("href"),
          link.getAttribute("aria-current"),
        ]),
      ),
    destinations.map(([name, href]) => [name, href, href === currentHref ? "page" : null]),
    page.url(),
  );
  return nav;
}

async function focusOutlineColor(locator) {
  const outline = await locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      focused: el === document.activeElement && el.matches(":focus-visible"),
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth),
      color: style.outlineColor,
    };
  });
  assert.ok(outline.focused, `${locator} has visible keyboard focus`);
  assert.equal(outline.style, "solid", `${locator} has a solid outline`);
  assert.ok(outline.width > 0, `${locator} has a nonzero outline`);
  return outline.color;
}

async function captureEditor(page, anchor, name, width) {
  if (!evidence) return;
  // The added editor class is the only anchor for the new CSS.
  const editor = page.locator("main > section").first();
  for (const phase of ["before", "after"]) {
    await editor.evaluate(
      (el, enabled) => el.classList.toggle("event-editor", enabled),
      phase === "after",
    );
    await anchor.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: join(evidence, `editor-${name}-${width}-${phase}.png`) });
  }
}

async function assertEditorAction(locator, background) {
  await locator.focus();
  assert.equal(await focusOutlineColor(locator), "rgb(255, 156, 54)");
  assert.equal(await locator.evaluate((el) => getComputedStyle(el).backgroundColor), background);
  assert.ok((await locator.boundingBox()).height >= 44, "action has a 44px target");
}

async function assertEditorStatus(page, name, width) {
  const status = page.getByRole("region", { name: "Status", exact: true });
  const surface = "rgb(28, 22, 20)";
  const accent = "rgb(255, 156, 54)";
  const danger = "rgb(58, 26, 22)";
  await assertEditorAction(page.getByTestId("save-event"), accent);
  await assertEditorAction(status.getByTestId("cancel-event"), danger);
  if (name === "event-edit") {
    const save = page.getByTestId("save-event");
    await save.focus();
    await captureEditor(page, save, "save", width);
    await assertEditorAction(status.getByTestId("publish-event"), accent);
    const review = status.getByTestId("review-event");
    await assertEditorAction(review, surface);
    // The browser may report the attribute resolved against the page origin.
    assert.equal(
      await review.evaluate((el) => {
        const url = new URL(el.getAttribute("href"), location.href);
        return url.pathname + url.search;
      }),
      `/e/${eventRow.eventKey}?review=1`,
    );
  } else if (name === "event-edit-published") {
    assert.equal(await status.getByTestId("publish-event").count(), 0);
    await assertEditorAction(status.getByTestId("rsvp-reopen"), surface);
  } else {
    const review = status.getByTestId("rsvp-pause-review");
    const trigger = review.locator("summary");
    const pause = review.getByTestId("rsvp-pause");
    await assertEditorAction(trigger, surface);
    assert.equal(await pause.isVisible(), false);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await captureEditor(page, status, "rsvp-review-closed", width);
    await page.keyboard.press("Enter");
    assert.equal(await pause.isVisible(), true);
    await page.keyboard.press("Tab");
    assert.equal(await focusOutlineColor(pause), accent);
    assert.equal(await pause.evaluate((el) => getComputedStyle(el).backgroundColor), danger);
  }
  await captureEditor(page, status, name, width);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

async function assertSingleServerError(page, id, message) {
  const control = page.locator(`#${id}`);
  assert.deepEqual(
    (await control.getAttribute("aria-describedby"))
      .split(/\s+/)
      .filter((id) => id.endsWith("-error")),
    [`${id}-error`],
  );
  const errors = await page.locator(`.field:has(#${id}) .error:visible`).allTextContents();
  assert.deepEqual(
    errors.map((text) => text.trim()),
    [message],
  );
  assert.equal(await control.evaluate((el) => el.validationMessage), message);
}

before(async () => {
  scratch = await mkdtemp(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "kit-admin-contrast-"),
  );
  const event = await resolveKitEventEdit(
    eventRow.eventKey,
    {},
    {
      db: {},
      get: async () => eventRow,
      list: async () => ({ rows: [], total: 0 }),
      now: new Date("2026-10-23T12:00:00Z"),
    },
  );
  const featured = await resolveKitFeaturedEdit("7", {
    db: {},
    get: async () => featuredRow,
    now: new Date("2026-10-23T12:00:00Z"),
  });
  assert.equal(event.kind, "ok");
  assert.equal(featured.kind, "ok");
  const populatedEvent = await resolveKitEventEdit(
    eventRow.eventKey,
    {},
    {
      db: {},
      get: async () => ({
        ...eventRow,
        accessibilityNotes: "Step-free side door; hearing loop fitted",
        organizer_name: "Jordan",
        join_url: "https://example.com/lobby",
        join_instructions: "Ask for the community table on level two",
      }),
      list: async () => ({ rows: [], total: 0 }),
    },
  );
  assert.equal(populatedEvent.kind, "ok");
  const publishedEdits = await Promise.all(
    [false, true].map(async (rsvpOpen) => {
      const outcome = await resolveKitEventEdit(
        eventRow.eventKey,
        {},
        {
          db: {},
          get: async () => ({ ...eventRow, status: "published", rsvpOpen }),
          list: async () => ({ rows: [], total: 0 }),
          now: new Date("2026-10-23T12:00:00Z"),
        },
      );
      assert.equal(outcome.kind, "ok");
      return {
        name: rsvpOpen ? "event-edit-rsvp-review" : "event-edit-published",
        path: `/admin/events/${eventRow.eventKey}`,
        data: { view: outcome.view },
      };
    }),
  );
  // The rejected edit keeps the saved heading; the form echoes the submission.
  const editRejected = { ...event.view.values, title: editRejectedTitle };
  const editErrors = rejectedFields(editRejected, parseHumanEventForm);
  assert.deepEqual(Object.keys(editErrors), ["title"], "only the title is rejected");
  const featuredQuery = parseFeaturedListQuery({});
  fixtures = [
    { name: "event-new", path: "/admin/events/new", data: buildEventCreateView() },
    {
      name: "event-new-populated",
      path: "/admin/events/new",
      data: buildEventCreateView({ accessibility_notes: "Step-free entrance.", ...createDetails }),
    },
    {
      name: "event-new-invalid",
      path: "/admin/events/new",
      data: buildEventCreateView(createRejected, createErrors),
    },
    {
      name: "event-edit-populated",
      path: `/admin/events/${eventRow.eventKey}`,
      data: { view: populatedEvent.view },
    },
    {
      name: "event-edit-errors",
      path: `/admin/events/${eventRow.eventKey}`,
      data: {
        view: {
          ...populatedEvent.view,
          hasErrors: true,
          errors: {
            accessibility_notes: "Keep accessibility notes to 1000 characters.",
            organizer_name: "Keep the organizer name to 500 characters.",
            join_url: "Enter a valid public HTTP or HTTPS link without sign-in credentials.",
            join_instructions: "Keep joining instructions to 5000 characters.",
          },
        },
      },
    },
    {
      name: "event-edit-invalid",
      path: `/admin/events/${eventRow.eventKey}`,
      data: {
        view: {
          ...event.view,
          values: editRejected,
          errors: editErrors,
          hasErrors: true,
          fieldsHtml: String(EventEditableFields({ values: editRejected, errors: editErrors })),
        },
      },
    },
    { name: "event-edit", path: `/admin/events/${eventRow.eventKey}`, data: { view: event.view } },
    ...publishedEdits,
    { name: "featured-new", path: "/admin/featured/new", data: {} },
    { name: "featured-edit", path: "/admin/featured/7", data: { view: featured.view } },
    // Degraded-widget dashboard: no database, both analytics sections omitted.
    // The actor comes from the page data because the fixture stubs the layout
    // guard; the resource cards and footer are the real AdminShell output.
    {
      name: "dashboard",
      path: "/admin",
      data: {
        actor: { username: "Moderator" },
        funnel: undefined,
        zeroSearches: undefined,
        retentionDays: 30,
      },
    },
    {
      name: "events-list",
      path: "/admin/events",
      currentHref: "/admin/events",
      data: buildEventListView(parseEventListQuery({}), []),
    },
    {
      name: "featured-list",
      path: "/admin/featured",
      currentHref: "/admin/featured",
      data: {
        query: featuredQuery,
        rows: [],
        emptyText: "No featured content yet.",
        positionHeader: {
          href: featuredListUrl(featuredQuery, { order: "desc" }),
          ariaSort: "ascending",
          ariaLabel: "Sort by position descending",
          text: "Position ↑",
        },
        updatedHeader: {
          href: featuredListUrl(featuredQuery, { sort: "updated_at" }),
          ariaSort: "none",
          ariaLabel: "Sort by last changed ascending",
          text: "Last changed",
        },
      },
    },
    {
      name: "join-attempts-list",
      path: "/admin/join-attempts",
      currentHref: "/admin/join-attempts",
      data: { query: parseJoinAttemptsQuery({}), outcomes: [], rows: [], retentionDays: 30 },
    },
    {
      name: "activity-log",
      path: "/admin/activity-log",
      currentHref: "/admin/activity-log",
      data: { rows: [], query: { subject: "", causer: "", page: 1 }, hasNext: false },
    },
    {
      name: "activity-log-filtered",
      path: "/admin/activity-log?subject=event&page=2",
      currentHref: "/admin/activity-log",
      data: { rows: [], query: { subject: "event", causer: "", page: 2 }, hasNext: false },
    },
  ];
  const entry = join(scratch, "server.mjs");
  await build({
    stdin: {
      contents: `import { Server } from ${JSON.stringify(join(output, "server/index.js"))};
        import { manifest } from ${JSON.stringify(join(output, "server/manifest.js"))};
        export function fixtureServer(data) {
          const nodes = manifest.nodes.map(load => async () => {
            const node = await load();
            return node.server ? {...node, server: {csr: false, load: () => node.server_id.includes('+layout') ? {} : data()}} : node;
          });
          return new Server({...manifest, nodes});
        }`,
      resolveDir: process.cwd(),
    },
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    nodePaths: [resolve("web/node_modules"), resolve("node_modules")],
    plugins: [
      {
        name: "offline-kit-admin-data",
        setup(plugin) {
          plugin.onLoad({ filter: /[/\\]entries[/\\]hooks\.server\.js$/ }, () => ({
            contents: "export const handle = ({event, resolve}) => resolve(event);",
          }));
          plugin.onLoad({ filter: /[/\\]entries[/\\]pages[/\\].*server\.ts\.js$/ }, () => ({
            contents: "export const csr = false; export const load = () => ({});",
          }));
          plugin.onLoad({ filter: /[/\\]entries[/\\]endpoints[/\\]/ }, () => ({
            contents: "export const GET = () => { throw new Error('Endpoint outside fixture'); };",
          }));
        },
      },
    ],
    logLevel: "silent",
  });
  let data;
  const { fixtureServer } = await import(pathToFileURL(entry).href);
  server = fixtureServer(() => data);
  await server.init({ env: {}, read: (file) => readFile(join(output, "client", file)) });
  for (const f of fixtures) {
    data = f.data;
    const response = await server.respond(new Request(origin + f.path), {
      getClientAddress: () => "127.0.0.1",
    });
    assert.equal(response.status, 200, f.path);
    f.html = await response.text();
    assert.match(f.html, /_app\/immutable\/assets\/0\.[^\"]+\.css/, "real root stylesheet linked");
    assert.doesNotMatch(f.html, /type="module"[^>]*>\s*import/, "admin stays server rendered");
    if (f.currentHref) {
      assert.ok(f.html.includes(`<a href="${f.currentHref}" aria-current="page">`), f.path);
    }
  }
  browser = await chromium.launch({ headless: true });
  if (evidence) await mkdir(evidence, { recursive: true });
});

after(async () => {
  await browser?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

// Named suite: the executed-count verifier admits only cases under this title.
describe("Kit admin contrast", () => {
  for (const width of [1280, 390]) {
    for (const name of [
      "event-new",
      "event-new-populated",
      "event-new-invalid",
      "event-new-text-limit",
      "event-edit",
      "event-edit-populated",
      "event-edit-errors",
      "event-edit-invalid",
      "event-edit-published",
      "event-edit-rsvp-review",
      "featured-new",
      "featured-edit",
      "dashboard",
    ]) {
      test(`Kit admin contrast: ${name} at ${width}`, async () => {
        const isTextLimit = name === "event-new-text-limit";
        const f = fixtures.find((fixture) => fixture.name === (isTextLimit ? "event-new" : name));
        const isDashboard = name === "dashboard";
        const isInvalid = name.endsWith("-invalid");
        const navigationPages = isDashboard
          ? fixtures.filter(({ currentHref }) => currentHref)
          : [];
        const documents = [f, ...navigationPages];
        const viewport = { width, height: width === 390 ? 844 : 800 };
        const context = await browser.newContext({ viewport });
        const unexpected = [];
        const errors = [];
        try {
          const fulfillFixture = async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== origin || route.request().method() !== "GET") {
              unexpected.push(url.pathname);
              return route.abort();
            }
            const document = documents.find(({ path }) => path === url.pathname + url.search);
            if (document) return route.fulfill({ contentType: "text/html", body: document.html });
            const directory = url.pathname.startsWith("/_app/")
              ? join(output, "client")
              : resolve("public");
            const asset = resolve(directory, url.pathname.slice(1));
            if (asset.startsWith(directory + "/") && /\.(css|js|woff2)$/.test(asset)) {
              return route.fulfill({
                contentType: asset.endsWith(".css")
                  ? "text/css"
                  : asset.endsWith(".js")
                    ? "text/javascript"
                    : "font/woff2",
                body: await readFile(asset),
              });
            }
            unexpected.push(url.pathname);
            return route.abort();
          };
          await context.route("**/*", fulfillFixture);
          const page = await context.newPage();
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(origin + f.path);
          await assertAdminNavigation(page, null);
          if (isDashboard) {
            await page.locator('[data-testid="admin-actor"]').first().waitFor();
          } else {
            await page.locator("[data-event-editor]").first().waitFor();
          }
          if (isDashboard) {
            assert.equal(
              await page.locator(".card p").count(),
              4,
              "four resource-card descriptions are actually present",
            );
          } else {
            assert.equal(
              (await page.locator(".hint").count()) > 0,
              true,
              "help text is actually present",
            );
          }
          if (name.startsWith("event-new")) {
            assert.equal(await page.locator("fieldset label").count(), 3);
            const notes = page.locator("#f-accessibility-notes");
            assert.equal(await notes.count(), 1);
            const submitted = name === "event-new-invalid" ? createRejected : createDetails;
            assert.equal(
              await notes.inputValue(),
              name === "event-new" || isTextLimit
                ? ""
                : name === "event-new-invalid"
                  ? createRejected.accessibility_notes
                  : "Step-free entrance.",
            );
            if (isTextLimit) {
              const error = page.locator("#f-accessibility-notes-limit-error");
              await error.waitFor({ state: "attached" });
              assert.equal(await error.isVisible(), false);
              await notes.fill("🎮".repeat(1001));
              await page.keyboard.press("Shift+Tab");
              await page.keyboard.press("Tab");
              assert.equal(await focusOutlineColor(notes), "rgb(255, 156, 54)");
              assert.equal(await error.isVisible(), true);
              assert.equal(await notes.getAttribute("aria-invalid"), "true");
            }
            for (const field of Object.keys(createDetails)) {
              const id = `f-${field.replaceAll("_", "-")}`;
              const control = page.locator(`#${id}`);
              assert.equal(
                await control.inputValue(),
                name === "event-new" || isTextLimit ? "" : submitted[field],
              );
              if (isTextLimit) {
                await control.press("Shift+Tab");
                await page.keyboard.press("Tab");
                assert.equal(await focusOutlineColor(control), "rgb(255, 156, 54)");
              }
              if (name === "event-new-invalid") {
                assert.equal(await control.getAttribute("aria-invalid"), "true");
                assert.equal(
                  await page.locator(`[data-admin-validation-summary] a[href="#${id}"]`).count(),
                  1,
                );
                assert.equal(
                  (await page.locator(`#${id}-error`).textContent()).trim(),
                  createErrors[field],
                );
              }
            }
            if (name === "event-new-invalid") {
              assert.equal(await notes.getAttribute("aria-invalid"), "true");
              assert.equal(
                await page
                  .locator('[data-testid="form-errors"] a[href="#f-accessibility-notes"]')
                  .count(),
                1,
              );
              assert.equal(
                (await page.locator("#f-accessibility-notes-error").textContent()).trim(),
                createErrors.accessibility_notes,
              );
              assert.equal(
                await page.locator("#f-recurrence-count").inputValue(),
                createRejected.recurrence_count,
              );
              assert.equal(await page.locator("fieldset #f-recurrence-count-error").count(), 1);
              for (const field of ["accessibility_notes", "organizer_name", "join_instructions"]) {
                await assertSingleServerError(
                  page,
                  `f-${field.replaceAll("_", "-")}`,
                  createErrors[field],
                );
              }
            }
          }
          const summary = page.locator("[data-admin-validation-summary]");
          const summaryLink = summary.locator("a").first();
          const checkEditorStatus = [
            "event-edit",
            "event-edit-published",
            "event-edit-rsvp-review",
          ].includes(name);
          if (checkEditorStatus) await assertEditorStatus(page, name, width);
          if (name === "event-edit-invalid") {
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            assert.equal(await page.locator("#f-title-error").count(), 1);
            await assertSingleServerError(page, "f-title", "Keep the title to 100 characters.");
            assert.equal(await summary.locator('a[href="#f-title"]').count(), 1);
            assert.equal(await page.locator("#f-title").inputValue(), editRejectedTitle);
            assert.equal(
              (await page.locator("#f-title-error").textContent()).trim(),
              "Keep the title to 100 characters.",
            );
            assert.equal(
              await page.getByRole("heading", { level: 1, name: "Edit Saved game night" }).count(),
              1,
              "the heading keeps the saved title",
            );
          }
          if (isInvalid) {
            assert.equal(await summary.evaluate((el) => el === document.activeElement), true);
            assert.equal(await focusOutlineColor(summary), "rgb(255, 156, 54)");
            if (evidence) {
              await page.screenshot({
                path: join(evidence, `${name}-${width}-summary-focus.png`),
                fullPage: true,
              });
            }
            await page.keyboard.press("Tab");
            assert.deepEqual(
              await summaryLink.evaluate((el) => {
                const style = getComputedStyle(el);
                return [el.matches(":focus-visible"), style.outlineStyle, style.outlineColor];
              }),
              [true, "solid", "rgb(255, 156, 54)"],
              "the focused summary link uses the lobby focus token, not the light-theme outline",
            );
            assert.match(
              await summaryLink.evaluate((el) => getComputedStyle(el).textDecorationLine),
              /underline/,
            );
            if (name === "event-edit-invalid") await captureEditor(page, summary, name, width);
          }
          const axe = new AxeBuilder({ page });
          if (isDashboard) {
            // Card descriptions and footer only: the card heading links carry
            // the UA dark-scheme link color with no author rule, which fails on
            // the light cards on pristine main too. That pre-existing defect is
            // recorded in docs/evidence/kit-admin-contrast/README.md, not
            // guarded here; this suite owns the surfaces the slice restyles.
            axe.include(".card p").include("footer");
          } else {
            axe.include(".hint").include("footer").include("fieldset");
          }
          const summarySelector = "[data-admin-validation-summary]";
          const fieldErrorSelector = ".field .error";
          if (isInvalid) axe.include(summarySelector);
          if (checkEditorStatus) axe.include(".editor-status").include(".editor-actions");
          if (isInvalid || isTextLimit) axe.include(fieldErrorSelector);
          const result = await axe.withRules(["color-contrast"]).analyze();
          const measured = await page
            .locator(
              isDashboard
                ? ".card p, footer"
                : `.hint, footer, fieldset label, fieldset legend, ${summarySelector} p, ${summarySelector} a, ${fieldErrorSelector}`,
            )
            .evaluateAll(
              (elements, cardContainer) =>
                elements.map((el) => ({
                  text: el.textContent.trim(),
                  color: getComputedStyle(el).color,
                  background: getComputedStyle(el.closest(cardContainer) ?? document.body)
                    .backgroundColor,
                })),
              isDashboard ? ".card" : ".notice, fieldset",
            );
          if (isTextLimit) {
            assert.ok(
              measured.some(({ text }) => text === "Keep accessibility notes to 1000 characters."),
            );
          }
          if (isInvalid) {
            const texts = measured.map((item) => item.text);
            assert.ok(texts.includes("Check the highlighted fields and try again."));
            for (const message of name === "event-new-invalid"
              ? Object.values(createErrors)
              : ["Keep the title to 100 characters."]) {
              assert.ok(texts.includes(message), `${message} is included in the contrast evidence`);
            }
          }
          if (evidence) {
            await page.screenshot({ path: join(evidence, `${name}-${width}.png`), fullPage: true });
            await writeFile(
              join(evidence, `${name}-${width}.json`),
              JSON.stringify(
                { violations: result.violations, incomplete: result.incomplete, measured },
                null,
                2,
              ),
            );
          }
          assert.deepEqual(
            result.incomplete,
            [],
            "contrast must be measurable, not an axe incomplete",
          );
          assert.deepEqual(
            result.violations.map((v) => ({
              id: v.id,
              nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
            })),
            [],
          );
          if (isTextLimit) {
            const notes = page.locator("#f-accessibility-notes");
            await notes.fill("🎮".repeat(1000));
            assert.equal(
              await page.locator("#f-accessibility-notes-limit-error").isVisible(),
              false,
            );
            assert.equal(await notes.getAttribute("aria-invalid"), null);
          }
          if (isInvalid) {
            for (const token of ["--color-danger", "--color-lobby-accent"]) {
              assert.notEqual(
                await page.evaluate(
                  (property) =>
                    getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
                  token,
                ),
                "",
                `${token} is emitted by the built stylesheet`,
              );
            }
            await page.emulateMedia({ forcedColors: "active" });
            const rule = await summary.evaluate((el) => ({
              width: getComputedStyle(el).borderLeftWidth,
              style: getComputedStyle(el).borderLeftStyle,
              color: getComputedStyle(el).borderLeftColor,
              background: getComputedStyle(el).backgroundColor,
            }));
            assert.notEqual(rule.width, "0px");
            assert.notEqual(rule.style, "none");
            assert.notEqual(rule.color, rule.background);
            assert.notEqual(await focusOutlineColor(summaryLink), rule.background);
            assert.match(
              await summaryLink.evaluate((el) => getComputedStyle(el).textDecorationLine),
              /underline/,
            );
            if (evidence) {
              await page.screenshot({
                path: join(evidence, `${name}-${width}-forced-colors.png`),
                fullPage: true,
              });
            }
          }
          if (name === "event-edit-invalid") {
            // Save moves focus, so exercise submission after checking the summary link.
            await page.emulateMedia({ forcedColors: "none" });
            await page.keyboard.press("Enter");
            assert.equal(await focusOutlineColor(page.locator("#f-title")), "rgb(255, 156, 54)");
            const form = page.locator("form[data-event-editor]");
            await form.evaluate((el) => {
              el.addEventListener("submit", (event) => {
                // Observe a real submit event without sending a POST.
                event.preventDefault();
                el.setAttribute("data-submitted-title", new FormData(el).get("title"));
              });
            });
            const save = page.getByTestId("save-event");
            await save.click();
            assert.equal(await form.getAttribute("data-submitted-title"), null);

            const title = page.locator("#f-title");
            await title.fill("Corrected game night");
            assert.equal(await title.evaluate((el) => el.validity.valid), true);
            assert.equal(
              (await page.locator("#f-title-error").textContent()).trim(),
              "Keep the title to 100 characters.",
            );
            assert.equal(await summary.isVisible(), true);
            await save.click();
            assert.equal(await form.getAttribute("data-submitted-title"), "Corrected game night");
          }
          if (isDashboard) {
            const navigationContext = await browser.newContext({
              viewport,
              javaScriptEnabled: false,
            });
            try {
              await navigationContext.route("**/*", fulfillFixture);
              const navigationPage = await navigationContext.newPage();
              for (const fixture of navigationPages) {
                await navigationPage.goto(origin + fixture.path);
                const nav = await assertAdminNavigation(navigationPage, fixture.currentHref);
                if (evidence) {
                  const capture = (state) =>
                    navigationPage.screenshot({
                      path: join(evidence, `${fixture.name}-${width}-${state}.png`),
                    });
                  const after = await capture("after");
                  // Removing the sole markup change recreates the previous pixels.
                  await nav.locator('[aria-current="page"]').evaluate((link) => {
                    link.removeAttribute("aria-current");
                  });
                  const before = await capture("before");
                  assert.ok(
                    before.equals(after),
                    `${fixture.path} at ${width}px keeps its appearance`,
                  );
                }
              }
            } finally {
              await navigationContext.close();
            }
          }
          assert.deepEqual(unexpected, [], "no live or mutating requests");
          assert.deepEqual(errors, [], "shipped islands execute without errors");
        } finally {
          await context.close();
        }
      });
    }
  }

  test("Hono light admin presentation keeps its original colors", async () => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const pages = [
        await EventFormPage({ mode: "new", values: {}, errors: {} }).toString(),
        await FeaturedFormPage({ mode: "new", values: {}, errors: {} }).toString(),
      ];
      const page = await context.newPage();
      let html;
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/hono")
          return route.fulfill({ contentType: "text/html", body: html });
        if (url.pathname === "/styles.css")
          return route.fulfill({
            contentType: "text/css",
            body: await readFile("public/styles.css"),
          });
        return route.abort();
      });
      for (html of pages) {
        await page.goto(origin + "/hono");
        await page.locator(".hint").first().waitFor();
        assert.deepEqual(
          await page.locator("body").evaluate((el) => ({
            color: getComputedStyle(el).color,
            background: getComputedStyle(el).backgroundColor,
          })),
          { color: "rgb(22, 19, 15)", background: "rgb(244, 239, 230)" },
        );
        for (const selector of [".hint", "footer"]) {
          assert.equal(
            await page
              .locator(selector)
              .first()
              .evaluate((el) => getComputedStyle(el).color),
            "rgb(107, 98, 87)",
          );
        }
        if (await page.locator("fieldset").count()) {
          assert.deepEqual(
            await page
              .locator("fieldset")
              .first()
              .evaluate((el) => ({
                color: getComputedStyle(el).color,
                background: getComputedStyle(el).backgroundColor,
              })),
            { color: "rgb(22, 19, 15)", background: "rgb(255, 253, 248)" },
          );
        }
      }
    } finally {
      await context.close();
    }
  });
});
