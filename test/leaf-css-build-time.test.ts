import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseLeafModule } from "../ci/leaf-css-parser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const scriptsOf = (rel: string) =>
  (JSON.parse(readFileSync(resolve(root, rel), "utf8")) as { scripts?: Record<string, string> })
    .scripts ?? {};

describe("critical CSS is a build output, not a source", () => {
  it("ignores the generated bundles so style PRs never touch derived bytes", () => {
    for (const bundle of ["src/leaf-critical-css.ts", "src/home-critical-css.ts"]) {
      let ignored = false;
      try {
        git(["check-ignore", "--no-index", "-q", bundle]);
        ignored = true;
      } catch {
        ignored = false;
      }
      expect(ignored, `${bundle} must be git-ignored`).toBe(true);
    }
  });

  it("does not track generated critical CSS bundles", () => {
    expect(
      git(["ls-files", ":(glob)src/*-critical-css.ts"]).trim(),
      "Remove generated bundles with git rm --cached -- <path>",
    ).toBe("");
  });

  it("exposes preparation in both workspaces with lifecycle scripts disabled", () => {
    for (const prefix of ["", "web/"]) {
      const npmrc = readFileSync(resolve(root, `${prefix}.npmrc`), "utf8");
      expect(npmrc).toMatch(/^ignore-scripts=true$/m);
      expect(npmrc).toMatch(/^min-release-age=3$/m);
      const prepare = scriptsOf(`${prefix}package.json`)["generate:first-party"] ?? "";
      const ci = prefix ? "../ci" : "ci";
      expect(prepare).toBe(
        `node ${ci}/build-ember-tokens.mjs --check && node ${ci}/build-leaf-css.mjs && node ${ci}/build-events-css.mjs`,
      );
    }
  });

  it("exposes an explicit rebuild script", () => {
    expect(scriptsOf("package.json")["build:leaf-css"] ?? "").toContain("ci/build-leaf-css.mjs");
  });

  it("regenerates the bundle before every local dev server start", () => {
    expect(scriptsOf("package.json").dev ?? "").toMatch(/^npm --prefix web run build && /);
    expect(scriptsOf("web/package.json").build ?? "").toMatch(/^npm run generate:first-party && /);
  });

  it("regenerates the bundle before every Kit build", () => {
    expect(scriptsOf("web/package.json").build ?? "").toMatch(/^npm run generate:first-party && /);
  });

  it("prepares before the full and coverage test commands", () => {
    const scripts = scriptsOf("package.json");
    for (const command of ["test", "test:coverage"]) {
      expect(scripts[command] ?? "").toMatch(/^npm run generate:first-party && /);
    }
  });

  it("prepares before every Kit check", () => {
    expect(scriptsOf("web/package.json").check ?? "").toMatch(/^npm run generate:first-party && /);
  });

  it.each(["build", "check"])(
    "checks tokens and regenerates missing and stale CSS before Kit %s with lifecycle hooks disabled",
    (command) => {
      const fixture = mkdtempSync(join(tmpdir(), "kit-css-lifecycle-"));
      try {
        for (const dir of ["ci", "public", "src", "web", "web/node_modules/.bin"]) {
          mkdirSync(join(fixture, dir), { recursive: true });
        }
        writeFileSync(
          join(fixture, "ci/build-leaf-css.mjs"),
          readFileSync(join(root, "ci/build-leaf-css.mjs")),
        );
        writeFileSync(
          join(fixture, "ci/css-dictionary.mjs"),
          readFileSync(join(root, "ci/css-dictionary.mjs")),
        );
        writeFileSync(
          join(fixture, "ci/build-events-css.mjs"),
          readFileSync(join(root, "ci/build-events-css.mjs")),
        );
        writeFileSync(
          join(fixture, "ci/build-ember-tokens.mjs"),
          `import { writeFileSync } from "node:fs";\nimport { dirname, join } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst dir = dirname(fileURLToPath(import.meta.url));\nwriteFileSync(join(dir, "..", "ember-tokens-checked.txt"), "checked");\n`,
        );
        for (const source of [
          "styles.css",
          "theme-tokens.css",
          "theme.css",
          "schedule-theme.css",
        ]) {
          writeFileSync(join(fixture, "public", source), ":root { color: red; }");
        }
        writeFileSync(join(fixture, "public/schedule-theme.css"), ".schedule { color: blue; }");
        mkdirSync(join(fixture, "web/src/lib"), { recursive: true });
        writeFileSync(
          join(fixture, "web/src/lib/site-header.css"),
          ".header { position: sticky; }",
        );
        writeFileSync(
          join(fixture, "web/package.json"),
          readFileSync(join(root, "web/package.json")),
        );
        writeFileSync(join(fixture, "web/.npmrc"), readFileSync(join(root, "web/.npmrc")));
        for (const binary of ["vite", "svelte-kit"]) {
          writeFileSync(join(fixture, "web/node_modules/.bin", binary), "#!/bin/sh\nexit 42\n", {
            mode: 0o755,
          });
        }
        const output = join(fixture, "src/leaf-critical-css.ts");
        const eventsOutput = join(fixture, "src/events-critical-css.ts");
        for (const initial of [null, "stale CSS"]) {
          if (initial !== null) {
            writeFileSync(output, initial);
            writeFileSync(eventsOutput, initial);
          }
          const result = spawnSync("npm", ["run", command, "--prefix", join(fixture, "web")], {
            cwd: fixture,
            encoding: "utf8",
            env: { ...process.env, npm_config_ignore_scripts: "true" },
            timeout: 10_000,
          });
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(42);
          expect(readFileSync(join(fixture, "ember-tokens-checked.txt"), "utf8")).toBe("checked");
          expect(parseLeafModule(readFileSync(output, "utf8"))?.css).toBe(
            [...Array(3).fill(":root { color: red; }"), ".header { position: sticky; }"].join("\n"),
          );
          expect(readFileSync(output, "utf8")).not.toContain("stale CSS");
          expect(readFileSync(eventsOutput, "utf8")).toContain(".schedule { color: blue; }");
          expect(readFileSync(eventsOutput, "utf8")).not.toContain("stale CSS");
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
