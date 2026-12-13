import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function selectors(css: string): string[] {
  const unwrapped = css.replace(/@media[^{]+\{/g, "{");
  return unwrapped
    .split("}")
    .map((chunk) => chunk.split("{")[0] ?? "")
    .map((selector) => selector.trim())
    .filter((selector) => selector && !selector.startsWith("@"));
}

describe("admin theme sheet", () => {
  it("uses kit tokens, never hex literals", () => {
    const css = read("public/admin-theme.css");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toContain("var(--g1)");
    expect(css).toContain("var(--focus-ring,");
    expect(css).toContain("var(--font-data");
    expect(css).toContain("var(--space-1");
  });

  it("keeps the focused skip link legible on hover", () => {
    const css = read("public/admin-theme.css");
    expect(css).toContain(":not(.skip-link,.btn):hover");
    expect(css).not.toContain(":not(.skip-link):hover");
    expect(css).toContain(".btn:hover");
  });

  it("loads the kit data font face so timestamps render Fragment Mono", () => {
    const css = read("public/admin-theme.css");
    expect(css).toContain("@font-face{font-family:Fragment Mono");
    expect(css).toContain("/fonts/fragment-mono-latin-400.woff2");
    expect(css).toContain('var(--font-data, "Fragment Mono", ui-monospace, monospace)');
  });

  it("clears the browser chrome on button-styled buttons", () => {
    const css = read("public/admin-theme.css");
    expect(css).toMatch(
      /\.kit-admin \.btn\{[^}]*border:0[^}]*font-family:inherit;font-size:inherit;line-height:inherit/,
    );
    expect(css).not.toContain("font:inherit");
  });

  it("keeps checkboxes and radios under their labels", () => {
    const css = read("public/admin-theme.css");
    expect(css).toMatch(
      /\.kit-admin \.field :is\(input\[type=checkbox\],input\[type=radio\]\)\{width:auto\}/,
    );
  });

  it("renders every timestamp in the kit data font", () => {
    const css = read("public/admin-theme.css");
    expect(css).toMatch(/\.kit-admin time\{font-family:/);
  });

  it("scopes every rule under .kit-admin", () => {
    const css = read("public/admin-theme.css");
    const found = selectors(css);
    expect(found.length).toBeGreaterThan(20);
    for (const selector of found) {
      expect(selector.startsWith(".kit-admin"), `unscoped selector: ${selector}`).toBe(true);
    }
  });
});
