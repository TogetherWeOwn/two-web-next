import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function withSourceTree(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "first-party-preparation-"));
  try {
    for (const path of [
      "assets",
      "public",
      "vendor/design-kit",
      "web/src",
      "ci/build-ember-tokens.mjs",
      "ci/build-leaf-css.mjs",
      "ci/css-dictionary.mjs",
      "ci/build-events-css.mjs",
      "package.json",
      ".npmrc",
      "web/package.json",
      "web/.npmrc",
      "src/css-dictionary.ts",
      "src/ember-fallback-style.ts",
    ]) {
      const target = join(dir, path);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(root, path), target, { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("first-party preparation in a fresh source tree", () => {
  it.each(["test:smoke", "test:tier0", "e2e:typecheck"])(
    "%s prepares critical CSS without a prior build",
    (command) => {
      withSourceTree((dir) => {
        for (const folder of ["test", "tier0", "e2e"]) mkdirSync(join(dir, folder));
        writeFileSync(
          join(dir, "test/smoke.test.mjs"),
          'import { accessSync } from "node:fs"; accessSync("src/leaf-critical-css.ts");',
        );
        writeFileSync(join(dir, "tier0/vitest.config.ts"), 'export default { root: "tier0" };');
        writeFileSync(
          join(dir, "tier0/css.test.ts"),
          `import { it, expect } from "vitest";
           import { LEAF_CRITICAL_CSS } from "../src/leaf-critical-css";
           it("loads CSS", () => expect(LEAF_CRITICAL_CSS).toBeTruthy());`,
        );
        writeFileSync(
          join(dir, "e2e/tsconfig.json"),
          '{"files":["../src/leaf-critical-css.ts"],"compilerOptions":{"types":[]}}',
        );
        const result = spawnSync("npm", ["run", command], { cwd: dir, encoding: "utf8" });
        expect(
          existsSync(join(dir, "src/leaf-critical-css.ts")),
          `Run npm run generate:first-party before ${command} in package.json`,
        ).toBe(true);
        expect(result.status, result.stdout + result.stderr).toBe(0);
      });
    },
  );

  for (const workspace of [".", "web"]) {
    it(`generates missing critical CSS from ${workspace} and refuses token drift`, () => {
      withSourceTree((dir) => {
        const generated = join(dir, "src/leaf-critical-css.ts");
        const eventsGenerated = join(dir, "src/events-critical-css.ts");
        expect(existsSync(generated)).toBe(false);
        expect(existsSync(eventsGenerated)).toBe(false);
        const cwd = join(dir, workspace);
        execFileSync("npm", ["run", "generate:first-party"], { cwd, stdio: "pipe" });
        expect(existsSync(generated)).toBe(true);
        expect(existsSync(eventsGenerated)).toBe(true);

        rmSync(generated);
        rmSync(eventsGenerated);
        writeFileSync(join(dir, "public/theme-tokens.css"), "/* deliberate drift */\n");
        const failed = spawnSync("npm", ["run", "generate:first-party"], {
          cwd,
          encoding: "utf8",
        });
        expect(failed.error).toBeUndefined();
        expect(failed.status).not.toBe(0);
        expect(`${failed.stdout}\n${failed.stderr}`).toMatch(/drift|out.of.date|generated/i);
        expect(existsSync(generated)).toBe(false);
        expect(existsSync(eventsGenerated)).toBe(false);
      });
    });
  }
});
