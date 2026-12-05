import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const script = resolve("scripts/worktree-install.sh");
const scratch = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

// A git checkout whose only dependency is a local tarball, so npm ci runs offline.
// Checkouts sit at the same depth so their lockfiles, and store keys, match.
function checkout(base, name, tarball) {
  const dir = join(base, name, "checkout");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { dep: `file:${tarball}` } }),
  );
  writeFileSync(join(dir, ".npmrc"), "ignore-scripts=true\n");
  execFileSync("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], { cwd: dir });
  return dir;
}

function packedDependency(base) {
  const src = join(base, "dep");
  mkdirSync(src);
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
  writeFileSync(join(src, "index.js"), "module.exports = 1;\n");
  const name = execFileSync("npm", ["pack", "--silent", "--pack-destination", base], { cwd: src })
    .toString()
    .trim();
  return join(base, name);
}

function install(dir, store, ...args) {
  return execFileSync("bash", [script, "--root-only", ...args], {
    cwd: dir,
    env: { ...process.env, TWO_NM_STORE: store },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

// The script hardlinks on Linux and runs plain `npm ci` elsewhere; the test asserts both.
const linked = process.platform === "linux";

it("links a second install from the shared store with read-only shared files", () => {
  const base = tempDir("worktree-install-");
  const tarball = packedDependency(base);
  const first = checkout(base, "one", tarball);
  const store = join(base, "store");

  install(first, store);
  const firstFile = join(first, "node_modules/dep/index.js");
  expect(readFileSync(firstFile, "utf8")).toBe("module.exports = 1;\n");

  const second = checkout(base, "two", tarball);
  expect(readFileSync(join(second, "package-lock.json"), "utf8")).toBe(
    readFileSync(join(first, "package-lock.json"), "utf8"),
  );
  install(second, store);
  const secondFile = join(second, "node_modules/dep/index.js");

  expect(statSync(secondFile).ino === statSync(firstFile).ino).toBe(linked);
  expect(statSync(secondFile).mode & 0o222).toBe(linked ? 0 : statSync(secondFile).mode & 0o222);
  const hidden = join(second, "node_modules/.package-lock.json");
  expect(statSync(hidden).nlink).toBe(1);
  expect(statSync(hidden).mode & 0o200).toBe(0o200);

  // A plain npm ci replaces the linked tree without touching the store.
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: second });
  expect(statSync(secondFile).ino).not.toBe(statSync(firstFile).ino);
  expect(statSync(firstFile).nlink).toBeGreaterThanOrEqual(linked ? 2 : 1);
});

it("rebuilds the entry on --refresh and misses it when package.json drifts", () => {
  const base = tempDir("worktree-install-refresh-");
  const tarball = packedDependency(base);
  const first = checkout(base, "one", tarball);
  const store = join(base, "store");
  install(first, store);
  const shared = statSync(join(first, "node_modules/dep/index.js")).ino;

  const second = checkout(base, "two", tarball);
  install(second, store, "--refresh");
  const rebuilt = statSync(join(second, "node_modules/dep/index.js")).ino;
  expect(rebuilt).not.toBe(shared);

  // A package.json that no longer matches its lockfile must reach npm ci and fail.
  const pkg = JSON.parse(readFileSync(join(second, "package.json"), "utf8"));
  pkg.dependencies.extra = "1.0.0";
  writeFileSync(join(second, "package.json"), JSON.stringify(pkg));
  expect(() => install(second, store)).toThrow();
});
