import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

const RAMP = {
  "--color-brand-ember": "#ff9c36",
  "--color-brand-magenta": "#ff0e52",
  "--color-brand-violet": "#5701ae",
} as const;
const RAMP_HEX = new Set(Object.values(RAMP).map((hex) => hex.slice(1).toLowerCase()));

const SCAN_ROOTS = ["src", "web/src", "assets", "public"] as const;
const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".svelte", ".html", ".css", ".mjs", ".js"]);
const ALLOWLISTED = new Set(["public/theme-tokens.css", "src/leaf-critical-css.ts"]);

function collect(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collect(full, out);
    } else if (SCAN_EXTENSIONS.has(entry.slice(entry.lastIndexOf(".")))) {
      const rel = toPosix(relative(repoRoot, full));
      if (!ALLOWLISTED.has(rel)) out.push(rel);
    }
  }
  return out;
}

describe("brand token layer (Logo/Icon 1 ramp)", () => {
  it("resolves the repo root to a native path and normalizes separators", () => {
    expect(readFileSync(join(repoRoot, "package.json"), "utf8")).toContain('"name"');
    expect(toPosix(["public", "theme-tokens.css"].join(sep))).toBe("public/theme-tokens.css");
    expect(collect(join(repoRoot, "public"))).not.toContain("public/theme-tokens.css");
  });

  it("defines the ember/magenta/violet ramp as semantic tokens", () => {
    const css = readFileSync(join(repoRoot, "public/theme-tokens.css"), "utf8");
    for (const [token, hex] of Object.entries(RAMP)) {
      expect(css).toMatch(new RegExp(`${token}:\\s*${hex};`));
    }
  });

  it("keeps raw ramp hex out of components, pages and shipped styles", () => {
    const generated: Record<string, string> = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'import { generate } from "./ci/build-ember-tokens.mjs"; import { generate as events } from "./ci/build-events-css.mjs"; import { minifyBytes } from "./ci/minify-assets.mjs"; console.log(JSON.stringify({ ...Object.fromEntries(generate()), "src/events-critical-css.ts": events(), "public/policy.css": minifyBytes("public/policy.css").toString() }));',
        ],
        { cwd: repoRoot, encoding: "utf8" },
      ),
    );
    const offenders: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const rel of collect(join(repoRoot, root))) {
        const content = readFileSync(join(repoRoot, rel), "utf8");
        const lower = content.toLowerCase();
        if ([...RAMP_HEX].some((hex) => lower.includes(hex))) {
          if (generated[rel] !== undefined) expect(content).toBe(generated[rel]);
          else offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
