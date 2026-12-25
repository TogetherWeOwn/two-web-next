import { describe, expect, it } from "vitest";
import { LEAF_CRITICAL_CSS, LEAF_CRITICAL_CSS_SHA256 } from "../src/leaf-critical-css";
import { pageShellFixture } from "./helpers/page-shells";

describe("homepage styles and content leaf critical CSS", () => {
  it("preloads the home font before the external theme and keeps the leaf hash in CSP", async () => {
    const response = await pageShellFixture().request("/");
    expect(response.status).toBe(200);
    const html = await response.text();
    const preload = html.indexOf('href="/fonts/ember-home-sans-v1.woff2" as="font"');
    expect(preload).toBeGreaterThanOrEqual(0);
    expect(html.indexOf('rel="stylesheet" href="/theme.css"')).toBeGreaterThan(preload);
    expect(html).toContain('rel="stylesheet" href="/styles.css"');
    expect(html).not.toContain("<style>");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`style-src 'self' 'sha256-${LEAF_CRITICAL_CSS_SHA256}'`);
    expect(csp).not.toContain("unsafe-inline");
  });

  it("uses an Arimo-metric fallback ahead of system sans for delayed font swaps", () => {
    expect(LEAF_CRITICAL_CSS).toMatch(
      /@font-face\s*\{\s*font-family:\s*["']?Mona Sans Fallback["']?\s*;/,
    );
    expect(LEAF_CRITICAL_CSS).toMatch(
      /local\(["']?Liberation Sans["']?\),\s*local\(["']?Arimo["']?\),\s*local\(["']?Arial["']?\)/,
    );
    expect(LEAF_CRITICAL_CSS).toMatch(/size-adjust:\s*103\.33%/);
    expect(LEAF_CRITICAL_CSS).toMatch(/ascent-override:\s*105\.49%/);
    expect(LEAF_CRITICAL_CSS).toMatch(/descent-override:\s*30\.97%/);
    expect(LEAF_CRITICAL_CSS).toMatch(/line-gap-override:\s*0%/);
    expect(LEAF_CRITICAL_CSS).toMatch(
      /--font-display:\s*Mona Sans,\s*["']Mona Sans Fallback["'],\s*system-ui,\s*sans-serif/,
    );
    expect(LEAF_CRITICAL_CSS).toMatch(/font(?:-family)?:[^;{}]*var\(--font-display\)/);
    const stacks =
      LEAF_CRITICAL_CSS.match(
        /(?:--font-display|font-family|font)\s*:[^;{}]*Mona Sans,[^;{}]*;?/g,
      ) ?? [];
    expect(stacks.length).toBeGreaterThanOrEqual(1);
    for (const stack of stacks) expect(stack).toMatch(/Mona Sans,\s*["']Mona Sans Fallback["']/);
  });

  it("uses a bold local fallback for bold display text", () => {
    const faces = [...LEAF_CRITICAL_CSS.matchAll(/@font-face\s*\{([^}]*)\}/g)]
      .map((match) => match[1])
      .filter(
        (face) =>
          face !== undefined && /font-family:\s*["']?Mona Sans Fallback["']?\s*;/.test(face),
      );
    expect(faces).toHaveLength(2);
    expect(faces[0]).toMatch(/font-weight:\s*200\s+500\s*;/);
    expect(faces[1]).toMatch(/font-weight:\s*600\s+900\s*;/);
    for (const name of [
      "Arial Bold",
      "Arial-BoldMT",
      "Liberation Sans Bold",
      "LiberationSans-Bold",
      "Arimo Bold",
      "Arimo-Bold",
    ]) {
      expect(faces[1]).toContain(name);
    }
    expect(faces[1]).toMatch(/size-adjust:\s*104\.48%/);
    expect(faces[1]).toMatch(/ascent-override:\s*104\.33%/);
    expect(faces[1]).toMatch(/descent-override:\s*30\.63%/);
  });

  it("keeps recovery home-theme shells on external stylesheets without the hash", async () => {
    const response = await pageShellFixture().request("/missing-page");
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain('rel="stylesheet" href="/styles.css"');
    expect(html).not.toContain("<style>");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("sha256-");
  });
});
