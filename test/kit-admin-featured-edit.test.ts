import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { featuredStatus } from "../src/featured-status";
import { parseRecordId } from "../src/admin/record-id";
import { resolveKitFeaturedEdit } from "../src/admin/kit-featured-edit";
import { featuredSaveBaseline } from "../src/admin/save-baseline";
import { CHECKED_AT, savedFeatured } from "./helpers/featured-saved-content-cases";
import { renderSavedKit } from "./helpers/featured-saved-content-render";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { type FeaturedFormPage, renderSitePage, type SitePage } from "../src/site-page";
import { renderHonoSitePage } from "../src/site-page-hono";

const source = await renderSavedKit(savedFeatured());
const load = readFileSync(
  fileURLToPath(
    new URL("../web/src/routes/admin/featured/[id]/+page.server.ts", import.meta.url).href,
  ),
  "utf8",
);

describe("Kit featured-edit page contract", () => {
  it("posts plain no-JS forms to the Hono-owned edit and delete endpoints", () => {
    expect(source).toContain('method="post"');
    expect(source).toContain('action="/admin/featured/41"');
    expect(source).toContain('action="/admin/featured/41/delete"');
    expect(source).not.toContain("on:submit");
    expect(source).not.toContain("onsubmit");
  });

  it("carries the saved baseline in a hidden field of the edit form only", () => {
    expect(source).toContain('type="hidden" name="saved_baseline"');
    expect(source.indexOf('name="saved_baseline"')).toBeLessThan(source.indexOf('name="title"'));
  });

  it("keeps every Hono field name the server validator reads", () => {
    for (const name of [
      "title",
      "body",
      "url",
      "image_url",
      "image_alt",
      "is_published",
      "position",
      "starts_at",
      "ends_at",
    ]) {
      expect(source).toContain(`name="${name}"`);
    }
  });

  it("keeps the Hono edit controls, hints, actions and delete affordance the E2E suite drives", () => {
    expect(source).toContain('data-testid="save-featured"');
    expect(source).toContain('data-testid="delete-featured"');
    expect(source).toContain('href="/admin/featured"');
    expect(source).toContain("cdn.discordapp.com");
    expect(source).toContain("screen-reader");
    expect(source).toContain('type="checkbox"');
    expect(source).toContain("Position (lower appears first)");
    expect(source).toContain("Show from (UTC");
    expect(source).toContain("Show until (UTC");
    expect(source).toContain("Save");
    expect(source).toContain("Delete this slot");
  });

  it("keeps a saved card separately from the unpublished homepage eligibility verdict", async () => {
    const html = await renderSavedKit(savedFeatured({ isPublished: false }));
    expect(html).toContain('data-testid="featured-preview"');
    expect(html).toContain("Saved content preview");
    expect(html).toContain("Homepage eligibility");
    expect(html).not.toContain('data-testid="featured-preview-hidden"');
    expect(html).toContain('data-testid="featured-item"');
    expect(html).toContain('href="https://example.com/community-night"');
    expect(html).toContain('data-status="unpublished"');
    const unsafe = await renderSavedKit(savedFeatured({ url: "javascript:alert(1)" }));
    expect(unsafe).not.toContain('href="javascript:alert(1)"');
    expect(unsafe).toContain('value="javascript:alert(1)"');
  });

  it("renders the admitted preview image with the homepage alt fallback and evaluation time", async () => {
    const html = await renderSavedKit(savedFeatured({ imageAlt: null }));
    expect(html).toContain('src="https://cdn.discordapp.com/attachments/1/2/board.webp"');
    expect(html).toContain('alt="Saved community night"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain(CHECKED_AT.toISOString());
    const blocked = await renderSavedKit(
      savedFeatured({ imageUrl: "https://unapproved.example.com/no.webp" }),
    );
    expect(blocked).not.toContain('src="https://unapproved.example.com/no.webp"');
  });

  it("mounts the progressive dirty-draft/double-submit guard island and no client handlers, so repeat submits cannot apply twice with JS and the page works without it", () => {
    expect(source).toContain('data-event-editor=""');
    expect(source).toContain("/islands/admin-event-editor.js");
    expect(source).toContain("/islands/admin-save-baseline.js");
    expect(source.indexOf("/islands/admin-save-baseline.js")).toBeLessThan(
      source.indexOf("/islands/admin-event-editor.js"),
    );
    expect(source).toMatch(/name="saved_baseline" value="[0-9a-f]{64}"/);
    expect(source).not.toContain("data-event-draft");
    expect(source).not.toMatch(/on:[a-z]+=/);
  });

  it("renders inside the admin chrome with the edited title and ships no hydration bundle", () => {
    expect(source).toContain('class="admin-home" href="/admin"');
    expect(source).toContain(`<title>Edit ${savedFeatured().title} — TWO admin</title>`);
    expect(load).toContain("csr = false");
  });

  it("authorizes through the shared layout guard before doing any work", () => {
    expect(load).toContain("await parent()");
    expect(load).toContain("private, no-store");
  });

  it("maps a missing database and a missing row to the Hono 503/404 outcomes", () => {
    expect(load).toContain("503");
    expect(load).toContain("404");
    expect(load).toContain("Featured content not found");
  });

  it("passes the site origin and image hosts into the preview policy", () => {
    expect(load).toContain("env.APP_URL");
    expect(load).toContain("env.FEATURED_IMAGE_HOSTS");
  });
});

describe("Kit featured-edit route ownership", () => {
  it("registers a GET entry with the Hono edit reads", async () => {
    const { ROUTE_MANIFEST } = await import("../src/route-ownership");
    const entry = ROUTE_MANIFEST.find(
      (r) => r.method === "GET" && r.path === "/admin/featured/:id",
    );
    expect(entry).toMatchObject({
      method: "GET",
      path: "/admin/featured/:id",
      enabled: true,
      reads: {
        resource: "featured_contents",
        action: "view",
        route: "admin.featured.edit",
      },
    });
  });
});

describe("resolveKitFeaturedEdit", () => {
  const baseRow = {
    id: 7,
    legacyId: null,
    title: "Game night",
    body: "Bring a friend",
    url: null,
    imageUrl: null,
    imageAlt: null,
    isPublished: true,
    position: 2,
    startsAt: null,
    endsAt: null,
    createdBy: null,
    createdAt: new Date("2026-10-01T12:00:00.000Z"),
    updatedAt: new Date("2026-10-01T12:00:00.000Z"),
    startsAtText: null,
    endsAtText: null,
  };

  it.each(["1", "7", "2147483647"])(
    "admits canonical ID %s and reads that record",
    async (rawId) => {
      const get = vi.fn(async () => ({ ...baseRow, id: Number(rawId) }));
      const outcome = await resolveKitFeaturedEdit(rawId, { db: {} as never, get });
      expect(outcome.kind).toBe("ok");
      expect(get).toHaveBeenCalledOnce();
      expect(get).toHaveBeenCalledWith(expect.anything(), Number(rawId));
    },
  );

  it.each(["", "0", "07", "+7", "7.0", " 7", "7 ", "1e1", "0x1", "-7", "2147483648"])(
    "404s malformed or non-canonical ID %j before any record lookup",
    async (rawId) => {
      const get = vi.fn(async () => baseRow);
      const outcome = await resolveKitFeaturedEdit(rawId, { db: {} as never, get });
      expect(outcome).toEqual({ kind: "notFound" });
      expect(get).not.toHaveBeenCalled();
      expect(parseRecordId(rawId)).toBeNull();
    },
  );

  it("answers unavailable with no database, like the Hono dbOr503 503", async () => {
    const get = vi.fn(async () => baseRow);
    await expect(resolveKitFeaturedEdit("7", { db: null, get })).resolves.toEqual({
      kind: "unavailable",
    });
    expect(get).not.toHaveBeenCalled();
  });

  it("404s a missing row and maps a classified outage to unavailable", async () => {
    await expect(
      resolveKitFeaturedEdit("7", { db: {} as never, get: async () => null }),
    ).resolves.toEqual({ kind: "notFound" });
    const outage = Object.assign(new Error("connection terminated"), {
      name: "PostgresError",
      code: "57P01",
    });
    await expect(
      resolveKitFeaturedEdit("7", {
        db: {} as never,
        get: async () => Promise.reject(outage),
      }),
    ).resolves.toEqual({ kind: "unavailable" });
    const boom = new Error("boom");
    await expect(
      resolveKitFeaturedEdit("7", {
        db: {} as never,
        get: async () => Promise.reject(boom),
      }),
    ).rejects.toBe(boom);
  });

  it("returns the Hono edit view: values, shared status and ISO datetimes", async () => {
    const outcome = await resolveKitFeaturedEdit("7", {
      db: {} as never,
      get: async () => baseRow,
      now: new Date("2026-09-30T20:00:00.000Z"),
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    expect(outcome.view.id).toBe(7);
    expect(outcome.view.values).toMatchObject({
      saved_baseline: await featuredSaveBaseline(baseRow),
      title: "Game night",
      body: "Bring a friend",
      position: "2",
      is_published: "on",
      starts_at: "",
      ends_at: "",
    });
    expect(outcome.view.status).toBe(featuredStatus(baseRow, new Date("2026-09-30T20:00:00.000Z")));
    expect(outcome.view.updatedAt).toBe("2026-10-01T12:00:00.000Z");
    expect(outcome.view.checkedAt).toBe("2026-09-30T20:00:00.000Z");
    expect(outcome.view.imageSrc).toBeNull();
    expect(outcome.view.imageAlt).toBe("Game night");
  });

  it("carries a baseline that moves with the version and the exact UTC text", async () => {
    const baselineOf = async (row: Parameters<typeof featuredSaveBaseline>[0]) => {
      const outcome = await resolveKitFeaturedEdit("7", { db: {} as never, get: async () => row });
      if (outcome.kind !== "ok") throw new Error("expected ok");
      return outcome.view.values.saved_baseline;
    };
    const original = await baselineOf(baseRow);
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await baselineOf({ ...baseRow, updatedAt: new Date("2026-10-01T12:00:00.001Z") }),
    ).not.toBe(original);
    expect(await baselineOf({ ...baseRow, startsAtText: "2026-10-02 00:00:00.000000" })).not.toBe(
      original,
    );
  });

  it("loads a nonfinite saved version without throwing", async () => {
    const outcome = await resolveKitFeaturedEdit("7", {
      db: {} as never,
      get: async () => ({ ...baseRow, updatedAt: new Date(Number.NaN) }),
    });
    if (outcome.kind !== "ok") throw new Error("expected ok");
    expect(outcome.view.updatedAt).toBe("");
    expect(outcome.view.values.saved_baseline).toMatch(/^[0-9a-f]{64}$/);
  });

  it("suppresses an off-allowlist preview host like the homepage", async () => {
    const outcome = await resolveKitFeaturedEdit("7", {
      db: {} as never,
      get: async () => ({ ...baseRow, imageUrl: "https://evil.example/x.png" }),
      now: new Date("2026-09-30T20:00:00.000Z"),
      appUrl: "https://next.example.test",
      imageHosts: "images.unsplash.com",
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    expect(outcome.view.imageSrc).toBeNull();
  });

  it("keeps an allowlisted-host preview image like the homepage", async () => {
    const outcome = await resolveKitFeaturedEdit("7", {
      db: {} as never,
      get: async () => ({ ...baseRow, imageUrl: "https://images.unsplash.com/x.png" }),
      now: new Date("2026-09-30T20:00:00.000Z"),
      appUrl: "https://next.example.test",
      imageHosts: "images.unsplash.com",
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    expect(outcome.view.imageSrc).toBe("https://images.unsplash.com/x.png");
  });

  it("rewrites a same-site absolute preview URL to a path with the alt fallback", async () => {
    const outcome = await resolveKitFeaturedEdit("7", {
      db: {} as never,
      get: async () => ({
        ...baseRow,
        imageUrl: "https://next.example.test/photo.png",
        imageAlt: "  ",
      }),
      now: new Date("2026-09-30T20:00:00.000Z"),
      appUrl: "https://next.example.test",
      imageHosts: "images.unsplash.com",
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    expect(outcome.view.imageSrc).toBe("/photo.png");
    expect(outcome.view.imageAlt).toBe("Game night");
  });
});

const render = async (sitePage: SitePage) => withoutSvelteMarkers(await renderSitePage(sitePage));
const page = (patch: Partial<FeaturedFormPage> = {}): FeaturedFormPage => ({
  kind: "featured-form",
  values: { title: 'Draft <b> & "q"', body: "Draft\n<i>", position: "-1", is_published: "on" },
  errors: {},
  appUrl: "https://community.example.test",
  ...patch,
});
const errors = {
  title: "Give it a headline.",
  image_alt: "Describe <this>.",
  global: "Retry & go.",
};
const control = (html: string, name: string) =>
  html
    .match(/<(?:input|textarea)(?:\s+[\w-]+(?:="[^"]*")?)*\s*\/?>/g)
    ?.find((tag) => tag.includes(` name="${name}"`)) ?? "";
const preview = (html: string) =>
  html.split('data-testid="featured-preview"')[1]!.split("<form")[0]!;

describe("refused featured form", () => {
  it("keeps a refused new draft, links each error to its field and marks the draft", async () => {
    const html = await render(page({ errors }));
    expect(html).toContain("<title>New featured slot — TWO admin</title>");
    expect(control(html, "title")).toContain('value="Draft &lt;b> &amp; &quot;q&quot;"');
    expect(control(html, "title")).toContain(
      'aria-invalid="true" aria-describedby="f-title-error"',
    );
    expect(control(html, "image_alt")).toContain(
      'aria-describedby="f-image-alt-hint f-image-alt-error"',
    );
    expect(control(html, "url")).not.toContain("aria-invalid");
    expect(control(html, "is_published")).toContain("checked");
    expect(html).toContain('id="f-image-alt-error" class="error" role="alert"');
    expect(html).toContain('<a href="#f-title">Headline: Give it a headline.</a>');
    expect(html).toContain("<li>Retry &amp; go.</li>");
    expect(html).toContain('data-event-draft=""');
    for (const absent of [
      "saved_baseline",
      "stale-save",
      "featured-preview",
      "delete-featured",
      "/islands/auth-status.js",
      "<b>",
      "<this>",
    ])
      expect(html).not.toContain(absent);
  });

  it("previews the saved slot, not the refused draft, and submits the draft's own baseline", async () => {
    const html = await render(
      page({
        row: savedFeatured(),
        errors,
        values: { ...page().values, saved_baseline: "a".repeat(64) },
      }),
    );
    expect(html).toContain(`<title>Edit ${savedFeatured().title} — TWO admin</title>`);
    expect(preview(html)).toContain(savedFeatured().body);
    expect(preview(html)).not.toContain("Draft &lt;b");
    expect(preview(html)).toContain("the card and eligibility still show the");
    expect(control(html, "saved_baseline")).toContain(`value="${"a".repeat(64)}"`);
    expect(html).toContain('data-testid="form-errors"');
    expect(html.indexOf("/islands/admin-save-baseline.js")).toBeLessThan(
      html.indexOf("/islands/admin-event-editor.js"),
    );
    expect(html).not.toContain("/islands/auth-status.js");
  });

  it.each([
    ["stale", "Someone else saved this featured slot after you opened it."],
    ["unverified", "This form’s saved version could not be verified."],
  ] as const)(
    "explains a %s save once and keeps the session watcher",
    async (saveRefused, copy) => {
      const html = await render(page({ row: savedFeatured(), saveRefused, errors }));
      expect(html).toContain(copy);
      expect(html).toContain("Latest save: <time");
      expect(html).toContain("Also fix before saving:");
      expect(html).toContain('href="/admin/featured/41" target="_blank" rel="noopener"');
      expect(html).toContain('data-testid="stale-discard-draft"');
      expect(html).not.toContain('data-testid="form-errors"');
      expect(html.match(/data-admin-validation-summary/g)).toHaveLength(1);
      expect(html).toContain('data-event-draft=""');
      expect(html).toContain("/islands/auth-status.js");
    },
  );

  it("ignores submitted values that are not text", async () => {
    const html = await render(page({ values: { title: ["x"], position: 3 } }));
    expect(control(html, "title")).toContain('value=""');
    expect(control(html, "position")).toContain('value="0"');
  });
});

describe("refused featured form on the local Hono Worker", () => {
  it("renders the refused featured form for a new and a saved slot", async () => {
    const fresh = await renderHonoSitePage(page({ errors }));
    expect(fresh).toContain("New featured slot");
    expect(fresh).toContain('data-testid="form-errors"');
    const stale = await renderHonoSitePage(page({ row: savedFeatured(), saveRefused: "stale" }));
    expect(stale).toContain('data-testid="stale-save"');
  });
});
