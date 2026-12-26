import { renderFeatured } from "./helpers/admin-pages";
import { describe, expect, it } from "vitest";
import { adminApp } from "./helpers/admin-app";
import type { FeaturedRow } from "../src/admin/store";
import { createMemorySessionStore } from "../src/sessions";
import { WRITE_THROTTLE_PER_MINUTE, type EnvWithThrottle } from "../src/throttle";
import type { Sql } from "../src/sessions";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import { withThrottleTx } from "./helpers/throttle-tx-double";

it.each(["unpublish", "delete"])("throttles POST /admin/featured/:id/%s", async (action) => {
  const sessions = createMemorySessionStore();
  const cookie = await cookieFor(sessions, MODERATOR);
  const sql = async (statement: TemplateStringsArray) =>
    statement.join("?").includes("SELECT count(*)")
      ? [{ n: WRITE_THROTTLE_PER_MINUTE, wait: 30 }]
      : [];
  const bindings: EnvWithThrottle = {
    ...env,
    THROTTLE_STORE: async () => withThrottleTx(sql as unknown as Sql),
  };
  const res = await adminApp(sessions).request(
    `/admin/featured/7/${action}`,
    { method: "POST", headers: { cookie, origin: env.APP_URL } },
    bindings,
  );
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("30");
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
