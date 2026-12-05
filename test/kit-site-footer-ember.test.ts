// The shared Kit footer takes the pinned Ember roles in the styled shell
// (catalog, deals, events) and stays on the leaf CSS for content leaves.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

const appCss = readFileSync("web/src/app.css", "utf8");
const emberTheme = readFileSync("web/src/ember-theme.css", "utf8");
const baseTheme = /\.base-theme\{([^}]*)\}/.exec(emberTheme)?.[1] ?? "";
const token = (name: string) => new RegExp(`--${name}:(#[0-9a-f]{6});`).exec(baseTheme)?.[1];
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
const rule = (selector: string) =>
  new RegExp(`\\n${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(
    appCss,
  )?.[1] ?? "";
const roleOf = (selector: string, property: string) => {
  const name = new RegExp(`${property}:[^;]*var\\(--([\\w-]+)\\)`).exec(rule(selector))?.[1];
  return name ? token(name) : undefined;
};

describe("SiteFooter Ember roles", () => {
  const surface = roleOf(".base-theme footer.site-footer", "background");

  it("pins the footer surface, text, link and focus roles", () => {
    expect(surface).toBe("#15100f");
    expect(roleOf(".base-theme footer.site-footer", "color")).toBe("#a89a8e");
    expect(roleOf(".base-theme footer.site-footer nav a", "color")).toBe("#ff9c36");
    expect(roleOf(".base-theme footer.site-footer a:focus-visible", "outline")).toBe("#ff9c36");
    expect(appCss).toMatch(
      /forced-colors: active\) \{\s*\.base-theme footer\.site-footer \{[^}]*CanvasText;[^}]*\}\s*\.base-theme footer\.site-footer a:focus-visible \{\s*outline-color: Highlight;/,
    );
  });

  it("meets 4.5:1 for text and links and 3:1 for the focus outline", () => {
    for (const [selector, property, floor] of [
      [".base-theme footer.site-footer", "color", 4.5],
      [".base-theme footer.site-footer nav a", "color", 4.5],
      [".base-theme footer.site-footer nav a:hover", "color", 4.5],
      [".base-theme footer.site-footer a:focus-visible", "outline", 3],
    ] as const) {
      const fg = roleOf(selector, property);
      expect(fg, selector).toBeDefined();
      expect(contrast(fg!, surface!), selector).toBeGreaterThanOrEqual(floor);
    }
  });
});

describe("SiteFooter markup by shell", () => {
  let render: RenderPage;
  let cleanup: () => void;
  beforeAll(async () => {
    ({ renderPage: render, cleanup } = await createKitSsrRenderer(
      "test/fixtures/kit-site-footer.svelte",
    ));
  });
  afterAll(() => cleanup?.());
  const footer = (data: Record<string, unknown>) =>
    render({ requestId: undefined, restoredWrite: false, ...data }).match(
      /<footer\b[\s\S]*?<\/footer>/,
    )?.[0] ?? "";

  it("keeps every legal and community link in both shells", () => {
    for (const theme of ["schedule", "event", "content"]) {
      const html = footer({ theme });
      expect(html).toMatch(/<nav\b[^>]*aria-label="Site"/);
      for (const path of ["/about", "/faq", "/rules", "/privacy", "/terms"])
        expect(html).toContain(`href="${path}"`);
    }
  });

  it("marks only the styled shell footer; the content leaf keeps a bare footer", () => {
    expect(footer({ theme: "schedule" })).toMatch(/^<footer class="site-footer">/);
    expect(footer({ theme: "content" })).toMatch(/^<footer(?: class="")?>/);
  });

  it("renders the optional attribution and the flagged deals link as before", () => {
    const plain = footer({ theme: "schedule" });
    expect(plain).not.toContain("igdb.com");
    expect(plain).not.toContain('href="/deals"');
    const full = footer({ dealsLinked: true, theme: "schedule", credit: true });
    expect(full).toMatch(/<a\b[^>]*href="\/deals"[^>]*>Game deals<\/a>/);
    expect(full).toMatch(
      /<a\b[^>]*href="https:\/\/www\.igdb\.com"[^>]*>Game data by IGDB\.com<\/a>/,
    );
  });
});
