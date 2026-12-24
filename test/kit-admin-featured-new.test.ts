import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderNewKit } from "./helpers/featured-saved-content-render";

const source = await renderNewKit();
const load = readFileSync(
  fileURLToPath(
    new URL("../web/src/routes/admin/featured/new/+page.server.ts", import.meta.url).href,
  ),
  "utf8",
);

describe("Kit featured-new page contract", () => {
  it("posts a plain no-JS form to the Hono-owned create endpoint", () => {
    expect(source).toContain('<form method="post" action="/admin/featured"');
    expect(source).not.toContain("on:submit");
    expect(source).not.toContain("onsubmit");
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

  it("keeps the Hono field controls, hints and actions the E2E suite drives", () => {
    expect(source).toContain('data-testid="save-featured"');
    expect(source).toContain('href="/admin/featured"');
    expect(source).toContain("cdn.discordapp.com");
    expect(source).toContain("screen-reader");
    expect(source).toContain('type="checkbox"');
    expect(source).toContain("Position (lower appears first)");
    expect(source).toContain("Show from (UTC");
    expect(source).toContain("Show until (UTC");
    expect(source).toMatch(/name="position"[^>]*value="0"/);
  });

  it("mounts the progressive dirty-draft guard island and no client handlers, so the page works with JavaScript disabled", () => {
    expect(source).toContain('data-event-editor=""');
    expect(source).not.toContain("data-event-draft");
    expect(source).not.toContain("saved_baseline");
    expect(source).not.toContain("/islands/admin-save-baseline.js");
    expect(source).toContain("/islands/admin-event-editor.js");
    expect(source).not.toMatch(/on:[a-z]+=/);
  });

  it("renders inside the admin chrome with its own title and ships no hydration bundle", () => {
    expect(source).toContain("<title>New featured slot — TWO admin</title>");
    expect(source).toContain('class="admin-home" href="/admin"');
    expect(source).toMatch(/<h1[^>]*>New featured slot<\/h1>/);
    expect(load).toContain("csr = false");
  });

  it("authorizes through the shared layout guard before doing any work", () => {
    expect(load).toContain("await parent()");
    expect(load).toContain("private, no-store");
  });
});

describe("Kit featured-new route ownership", () => {
  it("registers a GET entry with the Hono create reads", async () => {
    const { ROUTE_MANIFEST } = await import("../src/route-ownership");
    const entry = ROUTE_MANIFEST.find(
      (r) => r.method === "GET" && r.path === "/admin/featured/new",
    );
    expect(entry).toMatchObject({
      method: "GET",
      path: "/admin/featured/new",
      enabled: true,
      reads: {
        resource: "featured_contents",
        action: "view",
        route: "admin.featured.create",
      },
    });
  });
});
