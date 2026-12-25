import { renderFeatured } from "./helpers/admin-pages";
import { describe, expect, it } from "vitest";
import { adminApp } from "../src/admin/routes";
import type { FeaturedRow } from "../src/admin/store";
import { createMemorySessionStore } from "../src/sessions";
import { isThrottleMiddleware } from "../src/throttle";

describe("unpublish route registration", () => {
  it("registers POST /featured/:id/unpublish behind the shared throttle middleware, like the sibling delete", () => {
    const app = adminApp({ sessionStore: createMemorySessionStore() });
    const hits = app.routes.filter(
      (r) => r.method === "POST" && r.path === "/featured/:id/unpublish",
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((r) => isThrottleMiddleware(r.handler))).toBe(true);
    const sibling = app.routes.filter(
      (r) => r.method === "POST" && r.path === "/featured/:id/delete",
    );
    expect(sibling.some((r) => isThrottleMiddleware(r.handler))).toBe(true);
  });
});

describe("featured list exposes unpublish only on published rows", () => {
  const now = new Date("2026-10-26T12:00:00.000Z");
  const base: FeaturedRow = {
    id: 7,
    legacyId: null,
    title: "Published slot",
    body: "Body",
    url: null,
    imageUrl: null,
    imageAlt: null,
    isPublished: true,
    position: 1,
    startsAt: null,
    endsAt: null,
    createdBy: null,
    createdAt: new Date("2026-10-01T12:00:00.000Z"),
    updatedAt: new Date("2026-10-01T12:00:00.000Z"),
  };
  const unpublishForm = (id: number) =>
    new RegExp(
      `<form[^>]*method="post"[^>]*action="/admin/featured/${id}/unpublish"|<form[^>]*action="/admin/featured/${id}/unpublish"[^>]*method="post"`,
    );

  it("published row carries a POST unpublish form to /admin/featured/:id/unpublish", async () => {
    const html = await renderFeatured([base], {}, now);
    expect(html).toContain(`data-testid="featured-status-${base.id}"`);
    expect(html).toMatch(unpublishForm(base.id));
    expect(html).toMatch(/>\s*Unpublish\s*<\/button>/);
  });

  it("unpublished row carries no unpublish form (action visibility follows isPublished)", async () => {
    const draft = { ...base, id: 8, title: "Draft slot", isPublished: false };
    const html = await renderFeatured([draft], {}, now);
    expect(html).toContain(`data-testid="featured-status-${draft.id}"`);
    expect(html).not.toMatch(unpublishForm(draft.id));
    expect(html).not.toContain("/unpublish");
  });
});
