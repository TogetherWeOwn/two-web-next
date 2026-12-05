import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BIOME_FILES, selectUnits } from "../scripts/prepush.mjs";
import { inventoryHooks, REVIEWED_ROOT_HOOKS, sha256 } from "./install-hook-inventory.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const put = (root, path, data) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};

it("pre-push is tracked and blocks a linked worktree push while preserving prior hooks", () => {
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "two-web-hook-"));
  roots.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[key];
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Hook fixture");
  git("config", "user.email", "hook@example.test");
  put(root, ".github/workflows/pr-size.yml", 'exclude-extra: "public/islands/**"\n');
  git("add", ".github");
  git("commit", "-qm", "Before rollout");
  git("branch", "in-flight");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const path of [".githooks/pre-push", "scripts/prepush", "scripts/install-hooks.sh"]) {
    const source = join(checkout, path);
    assert.ok(statSync(source).mode & 0o111, `${path} must be executable`);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(source, join(root, path));
  }
  copyFileSync(join(checkout, "scripts/prepush.mjs"), join(root, "scripts/prepush.mjs"));
  put(root, "old-hooks/pre-push", "#!/bin/sh\necho 'prior hook ran' >&2\n");
  git("config", "core.hooksPath", join(root, "old-hooks"));
  assert.equal(spawnSync("chmod", ["+x", join(root, "old-hooks/pre-push")]).status, 0);
  git("add", ".githooks", "scripts");
  git("commit", "-qm", "Install gate");
  git("init", "-q", "--bare", "remote");
  const setup = spawnSync("bash", ["scripts/install-hooks.sh"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.equal(setup.status, 0, setup.stderr);
  git("worktree", "add", "-qb", "candidate", "linked");
  put(join(root, "linked"), "oversized.md", "Counted line\n".repeat(401));
  git("-C", "linked", "add", "oversized.md");
  git("-C", "linked", "commit", "-qm", "Oversized change");
  const push = (cwd, ref) =>
    spawnSync("git", ["push", join(root, "remote"), ref], { cwd, env, encoding: "utf8" });
  const blocked = push(join(root, "linked"), "candidate");
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /Split the branch diff to fit the PR size gate/);
  assert.doesNotMatch(blocked.stderr, /prior hook ran/);
  const old = push(root, "in-flight");
  assert.equal(old.status, 0, old.stderr);
  assert.match(old.stderr, /prior hook ran/);
});

// Each case is a repeat CI failure the pre-push selection must catch locally.
describe("pre-push selection", () => {
  const select = (...paths) => selectUnits(paths, () => true);

  it("pre-push formats workflow YAML the way CI's biome ci does", () => {
    assert.ok(BIOME_FILES.test(".github/workflows/mailflare-release.yml"));
    assert.ok(BIOME_FILES.test("ci/kit-worker-e2e.mjs"));
    assert.ok(!BIOME_FILES.test("docs/runbook.md"));
  });

  it("pre-push runs the workflow contract tests for a workflow edit", () => {
    assert.deepEqual(select(".github/workflows/deploy.yml").units, [
      "test/change-scope.test.ts",
      "test/ci-concurrency.test.ts",
      "test/required-checks.test.ts",
      "test/workflow-runners.test.ts",
    ]);
    assert.ok(select(".github/workflows/ci.yml").units.includes("test/change-scope.test.ts"));
    assert.ok(select("ci/change-scope.sh").units.includes("test/change-scope.test.ts"));
  });

  it("pre-push runs every changed test file and only existing ones", () => {
    assert.deepEqual(select("test/tail-aggregator-stall-acceptance.test.ts").units, [
      "test/tail-aggregator-stall-acceptance.test.ts",
    ]);
    assert.deepEqual(
      selectUnits(["test/removed.test.ts", "test/helpers/x.ts", "ci/missing.yml"]).units,
      [],
    );
  });

  it("pre-push runs the Kit payload contract when its suite or server loads change", () => {
    assert.ok(select("test/kit-no-member-data-contract.test.ts").kitPayloads);
    assert.ok(select("ci/kit-public-payloads.json").kitPayloads);
    assert.ok(select("web/src/routes/games/[slug]/+page.server.ts").kitPayloads);
    assert.ok(select("web/src/routes/deals.md/+server.ts").kitPayloads);
    assert.ok(select("web/src/routes/+layout.server.js").kitPayloads);
    assert.ok(!select("web/src/lib/Button.svelte").kitPayloads);
    assert.ok(!select("docs/runbook.md").kitPayloads);
  });
});

const fixture = (scripts, packages = {}) => {
  const root = mkdtempSync(join(tmpdir(), "hook-inventory-"));
  roots.push(root);
  put(root, "package.json", JSON.stringify({ scripts }));
  put(root, "package-lock.json", JSON.stringify({ packages: { "": {}, ...packages } }));
  put(root, "web/package-lock.json", JSON.stringify({ packages: { "": {} } }));
  return root;
};

describe("hook inventory", () => {
  it("records reviewed generators, dependency candidates and non-registry sources", () => {
    const root = fixture(REVIEWED_ROOT_HOOKS, {
      "node_modules/esbuild": {
        version: "0.28.2",
        hasInstallScript: true,
        optional: true,
        resolved: "https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz",
        integrity: "sha512-x",
      },
      "node_modules/vendored": { version: "1.0.0", resolved: "git+https://example.com/x.git" },
    });
    put(root, "ci/build-ember-tokens.mjs", "first");
    put(root, "ci/build-leaf-css.mjs", "second");
    put(root, "ci/build-events-css.mjs", "third");
    put(
      root,
      "web/package.json",
      JSON.stringify({ scripts: { prepare: "kit sync", test: "test" } }),
    );
    const inv = inventoryHooks(root);
    assert.equal(inv.ok, true);
    assert.deepEqual(inv.lockedDependencyHooks, [
      { path: "node_modules/esbuild", version: "0.28.2", integrity: "sha512-x", optional: true },
    ]);
    assert.deepEqual(inv.nonRegistrySources, [
      { path: "node_modules/vendored", resolved: "git+https://example.com/x.git", link: false },
    ]);
    assert.match(inv.lockSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      inv.rootHookGenerators.map((g) => [g.hook, g.path, g.reviewed, g.sha256]),
      [
        ["postinstall", "ci/build-ember-tokens.mjs", true, sha256("first")],
        ["postinstall", "ci/build-leaf-css.mjs", true, sha256("second")],
        ["postinstall", "ci/build-events-css.mjs", true, sha256("third")],
      ],
    );
    assert.deepEqual(inv.kitHooks, { prepare: "kit sync" });
  });
  it("attributes independent root and Kit lock inventories and rejects bad Kit metadata", () => {
    const root = fixture(REVIEWED_ROOT_HOOKS, {
      "node_modules/workerd": { version: "1.0.0", hasInstallScript: true },
    });
    const kitLock = JSON.stringify({
      packages: {
        "": {},
        "node_modules/workerd": {
          version: "2.0.0",
          hasInstallScript: true,
          resolved: "https://example.com/workerd.tgz",
          integrity: "sha512-kit",
        },
      },
    });
    put(root, "web/package-lock.json", kitLock);
    const inv = inventoryHooks(root);
    assert.equal(inv.locks["package-lock.json"].sha256, inv.lockSha256);
    assert.equal(inv.locks["web/package-lock.json"].sha256, sha256(kitLock));
    assert.equal(inv.locks["package-lock.json"].lockedDependencyHooks[0].version, "1.0.0");
    assert.equal(inv.locks["web/package-lock.json"].lockedDependencyHooks[0].version, "2.0.0");
    assert.equal(
      inv.locks["web/package-lock.json"].lockedDependencyHooks[0].integrity,
      "sha512-kit",
    );
    assert.equal(inv.locks["web/package-lock.json"].resolvedOrigins[0].origin, "other-resolved");
    assert.equal(
      inv.locks["web/package-lock.json"].nonRegistrySources[0].path,
      "node_modules/workerd",
    );
    put(root, "web/package-lock.json", JSON.stringify({ packages: { "": {}, bad: { link: 1 } } }));
    assert.throws(() => inventoryHooks(root), /invalid link value/);
  });
  it("fails closed on added, changed or removed root hooks", () => {
    for (const hooks of [
      { ...REVIEWED_ROOT_HOOKS, preinstall: "node x.js" },
      { postinstall: "node other.js" },
      {},
    ]) {
      assert.match(inventoryHooks(fixture(hooks)).problems[0], /differ from the reviewed set/);
    }
    for (const name of ["prepack", "postpack", "prepublishOnly", "prepare"]) {
      const inv = inventoryHooks(fixture({ ...REVIEWED_ROOT_HOOKS, [name]: "echo hi" }));
      assert.equal(inv.ok, false, name);
      assert.ok(name in inv.rootHooks);
    }
  });
  it("inventories dependency-change lifecycle events in root and Kit manifests", () => {
    for (const name of ["predependencies", "dependencies", "postdependencies"]) {
      const root = fixture({ ...REVIEWED_ROOT_HOOKS, [name]: "node extra.js" });
      put(root, "web/package.json", JSON.stringify({ scripts: { [name]: "node kit.js" } }));
      const inv = inventoryHooks(root);
      assert.equal(inv.ok, false, name);
      assert.equal(inv.rootHooks[name], "node extra.js");
      assert.equal(inv.kitHooks[name], "node kit.js");
    }
  });
  it("reports implicit node-gyp hooks and npm suppression cases for root and Kit", () => {
    const absent = fixture(REVIEWED_ROOT_HOOKS);
    assert.equal(inventoryHooks(absent).rootHooks.install, undefined);
    mkdirSync(join(absent, "binding.gyp"));
    assert.equal(inventoryHooks(absent).rootHooks.install, undefined);
    for (const [extra, scripts, implicit] of [
      [{}, {}, true],
      [{ gypfile: false }, {}, false],
      [{}, { preinstall: "custom" }, false],
      [{}, { install: "custom" }, false],
      [{}, { install: "" }, true],
    ]) {
      const root = fixture({ ...REVIEWED_ROOT_HOOKS, ...scripts });
      put(
        root,
        "package.json",
        JSON.stringify({ ...extra, scripts: { ...REVIEWED_ROOT_HOOKS, ...scripts } }),
      );
      put(root, "web/package.json", JSON.stringify({ ...extra, scripts }));
      put(root, "binding.gyp", "{}");
      put(root, "web/binding.gyp", "{}");
      const inv = inventoryHooks(root);
      assert.equal(inv.rootHooks.install === "node-gyp rebuild", implicit);
      assert.equal(inv.kitHooks.install === "node-gyp rebuild", implicit);
      if (implicit) assert.equal(inv.ok, false);
    }
  });
  it("preserves unreviewed parent-relative generator identity", () => {
    const root = fixture({ postinstall: "node ../ci/build-leaf-css.mjs" });
    put(root, "ci/build-leaf-css.mjs", "wrong file");
    const inv = inventoryHooks(root);
    assert.deepEqual(inv.rootHookGenerators, [
      { hook: "postinstall", path: "../ci/build-leaf-css.mjs", reviewed: false, sha256: null },
    ]);
    assert.equal(inv.ok, false);
  });
  it("classifies an unreviewed script", () => {
    const inv = inventoryHooks(fixture({ postinstall: "node ci/other-generator.mjs" }));
    assert.equal(inv.ok, false);
    assert.equal(inv.rootHookGenerators[0].reviewed, false);
    assert.match(inv.problems.join(" "), /unreviewed script ci\/other-generator\.mjs/);
  });
  it("reports resolved locations without guessing dependency specifications", () => {
    const root = fixture(REVIEWED_ROOT_HOOKS, {
      "node_modules/missing": { version: "1.0.0" },
      "node_modules/direct": { resolved: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" },
      "node_modules/alternate": { resolved: "https://registry.example.com/pkg.tgz" },
      "node_modules/link": { link: true, resolved: "packages/local" },
      "node_modules/bundle": { inBundle: true },
    });
    const inv = inventoryHooks(root);
    assert.deepEqual(
      Object.fromEntries(inv.resolvedOrigins.map(({ path, origin }) => [path, origin])),
      {
        "node_modules/alternate": "other-resolved",
        "node_modules/bundle": "bundled",
        "node_modules/direct": "npm-registry-host",
        "node_modules/link": "link",
        "node_modules/missing": "unknown",
      },
    );
    assert.equal(
      inv.nonRegistrySources.some(({ path }) => path === "node_modules/direct"),
      false,
    );
    assert.equal(
      inv.nonRegistrySources.some(({ path }) => path === "node_modules/missing"),
      true,
    );
  });
  it("rejects malformed lock metadata", () => {
    for (const meta of [
      null,
      [],
      { resolved: 42 },
      { resolved: "" },
      { hasInstallScript: "false" },
      { link: 1 },
      { optional: null },
      { inBundle: "true" },
      { integrity: 42 },
      { version: "" },
    ]) {
      assert.throws(() =>
        inventoryHooks(fixture(REVIEWED_ROOT_HOOKS, { "node_modules/bad": meta })),
      );
    }
    const root = fixture(REVIEWED_ROOT_HOOKS);
    put(root, "package-lock.json", JSON.stringify({ packages: [] }));
    assert.throws(() => inventoryHooks(root), /packages must be an object/);
  });
  it("exposes a JSON CLI and exits nonzero on unreviewed hooks or invalid input", () => {
    const cli = fileURLToPath(new URL("./install-hook-inventory.mjs", import.meta.url));
    const good = spawnSync(process.execPath, [cli, fixture(REVIEWED_ROOT_HOOKS)], {
      encoding: "utf8",
    });
    assert.equal(good.status, 0);
    assert.equal(JSON.parse(good.stdout).ok, true);
    const bad = spawnSync(process.execPath, [cli, fixture({ preinstall: "node other.js" })], {
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).ok, false);
    const invalid = fixture(REVIEWED_ROOT_HOOKS);
    put(invalid, "package-lock.json", "{");
    assert.equal(spawnSync(process.execPath, [cli, invalid]).status, 1);
  });
  it("matches actual root hooks", () => {
    const inv = inventoryHooks();
    assert.deepEqual(inv.problems, []);
    assert.deepEqual(Object.keys(inv.rootHooks), ["postinstall"]);
  });
});
