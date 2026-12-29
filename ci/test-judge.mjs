#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { parse as babelParse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { MUTANTS as CURATED_MUTANTS } from "./mutation-sessions-join.mjs";

const traverse = traverseModule.default ?? traverseModule;
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SMOKE_EXCLUDED = new Set([
  "test/smoke.test.mjs",
  "test/json-smoke.test.mjs",
  "test/revision-check.test.mjs",
  "test/version-check.test.mjs",
  "test/smoke-ordinary-traffic-identity-acceptance.test.mjs",
  "test/smoke-public-api-acceptance.test.mjs",
  "test/promotion-smoke-identity-acceptance.test.mjs",
  "test/operator-constants-parity.mjs",
]);

const GENERATED_PRODUCT_RE =
  /^(?:public\/|assets\/.*\.min\.|web\/src\/lib\/generated|package-lock\.json|web\/package-lock\.json|drizzle\/meta\/)/;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|svelte|sql|css|sh|py)$/;
const PRODUCT_PREFIX_RE =
  /^(?:src|web\/src|tail|bin|edge|lib|integrations|assets\/islands|drizzle|sql|scripts)\//;
const TEST_FILE_RE = /^(?:test|e2e|tier0)\/|\.(?:test|spec)\.|selftest/;

const SENSITIVE_PATH_RE =
  /(?:privacy|erasure|erase|retention|deletion|gdpr|optout|opt-out|consent|prune|purge|policy|auth|authz|session|signin|sign-in|signout|sign-out|logout|log-out|login|oauth|join|cookie|csrf|role|moderator|guard|protected|permission|access-control|member-read|member-access|access-log|price|deal|alert|offer|gda|edition|steam|discount|wishlist|saved-game|account-list|grants?|agent-events\/(?:grants|ingress|dispatch|route|shield|rate-limit|idempotency|service)|api\/agent-events\/|server\/(?:agent-events|game-reviews|event-write|profile-write)\.ts|same-origin|trust-hosts|hooks\.server|route-ownership|signer|signature|store-access|read-access|source-evidence|queue-preview|queue-redispatch|ops-overrides|kit-reconciliation-write|kit-serving|routes\/admin\/|members-directory|kit-members|account-member|member-page|profiles\/(?:kit-write|kit|patch-core|routes-admission)|routes\/profile\/|routes\/members\/|events\/(?:routes-writes|routes-rsvp|kit-detail|kit-event-write-(?:fetch|routes))|review-handler|throttle|src\/discord\.ts|discord-live\/(?:route|hub)|staging-voice-move)/i;

const HTTP_REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409, 413, 422, 429, 500, 503]);

const ENV_ERROR_PATTERNS = [
  /Cannot find package ['"]<sveltekit:generated>['"]/i,
  /<sveltekit:generated>/i,
  /Cannot find module ['"]\.\/(?:leaf|events)-critical-css['"]/i,
  /globalSetup/i,
  /vitest exited \d+ without report/i,
  /malformed vitest json report/i,
  /ERR_MODULE_NOT_FOUND.*node_modules/i,
];

const GENERATED_FILE_LINKS = [
  ["ci/build-leaf-css.mjs", "src/leaf-critical-css.ts"],
  ["ci/build-events-css.mjs", "src/events-critical-css.ts"],
  ["ci/build-ember-tokens.mjs", "web/src/ember-theme.css"],
  ["ci/build-ember-tokens.mjs", "public/theme-tokens.css"],
  ["ci/build-ember-tokens.mjs", "public/theme.css"],
  ["ci/build-ember-tokens.mjs", "public/styles.css"],
  ["ci/build-ember-tokens.mjs", "src/ember-fallback-style.ts"],
];

const GLOBAL_TEST_INFRA_RE =
  /^(?:vitest\.config\.ts|tier0\/vitest\.config\.ts|web\/vite\.config\.ts|test\/global-.*\.ts|test\/setup-.*\.ts|ci\/kit-fixture-worker\.ts)$/;

const SHARED_HELPER_RE = /^(?:test\/helpers\/|test\/fixtures\/|ci\/fixtures\/|e2e\/helpers\/)/;

const BROWSER_IMPORT_RE =
  /(?:^|\n)\s*import\s+[^;]*?\s+from\s+["'](?:playwright|@playwright\/test|@axe-core\/playwright|\.\/kit-offline-browser\.mjs|\.\/kit-browser-fixture\.mjs)["']/;

function isNonAstProductFile(file) {
  return (
    file.startsWith("drizzle/") ||
    file.startsWith("sql/") ||
    file.endsWith(".css") ||
    file.endsWith(".sh") ||
    file.endsWith(".py") ||
    file === "bin/backup/connection-helper"
  );
}

function findDuplicateIds(items) {
  const seen = new Set();
  const duplicates = new Set();
  for (const item of items ?? []) {
    if (!item || typeof item.id !== "string") continue;
    if (seen.has(item.id)) duplicates.add(item.id);
    else seen.add(item.id);
  }
  return [...duplicates].sort();
}

function isBrowserTestContent(content) {
  return Boolean(content && BROWSER_IMPORT_RE.test(content));
}

function isBrowserTestFile(repoRoot, file) {
  if (runnerForTestFile(file) === "playwright") return true;
  if (runnerForTestFile(file) !== "node-test") return false;
  const abs = join(repoRoot, file);
  if (!existsSync(abs)) return false;
  return isBrowserTestContent(readFileSync(abs, "utf8"));
}

export function classifySensitivity(files) {
  return files.some((file) => SENSITIVE_PATH_RE.test(file)) ? "sensitive" : "standard";
}

export function runnerForTestFile(file) {
  if (SMOKE_EXCLUDED.has(file)) return "node-test";
  if (/^test\/.*\.test\.(?:tsx?|mjs)$/.test(file) || file === "ci/audit-lifecycle.test.mjs") {
    return "vitest";
  }
  if (/^tier0\/.*\.test\.tsx?$/.test(file)) return "tier0";
  if (
    /^ci\/.*\.(?:test|selftest)\.(?:mjs|cjs)$/.test(file) ||
    /^ci\/.*-selftest\.mjs$/.test(file) ||
    /^\.github\/scripts\/.*\.test\.cjs$/.test(file) ||
    /^e2e\/.*\.test\.mjs$/.test(file)
  ) {
    return "node-test";
  }
  if (/^e2e\/.*\.(?:spec|visual)\.ts$/.test(file)) return "playwright";
  return "other";
}

function gitLines(repoRoot, args) {
  const out = execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\n").filter(Boolean);
}

function listTrackedFiles(repoRoot) {
  const tracked = gitLines(repoRoot, ["ls-files"]);
  const untracked = gitLines(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...tracked, ...untracked])]
    .filter((f) => existsSync(join(repoRoot, f)))
    .sort();
}

export function listRepoFiles(repoRoot = DEFAULT_ROOT) {
  return listTrackedFiles(repoRoot);
}

export function isTestCodeFile(file) {
  return CODE_EXT_RE.test(file) && TEST_FILE_RE.test(file);
}

export function isProductCodeFile(file) {
  if (TEST_FILE_RE.test(file)) return false;
  if (GENERATED_PRODUCT_RE.test(file)) return false;
  if (file === "bin/backup/connection-helper") return true;
  if (!CODE_EXT_RE.test(file)) return false;
  return (
    PRODUCT_PREFIX_RE.test(file) ||
    /^ci\/.*\.(?:mjs|cjs|ts)$/.test(file) ||
    /^\.github\/scripts\/.*\.cjs$/.test(file)
  );
}

export function computeInventory(repoRoot = DEFAULT_ROOT) {
  const files = listTrackedFiles(repoRoot);
  const byCategory = {};
  let testFiles = 0;
  let testLines = 0;
  let testCases = 0;
  let productFiles = 0;
  let productLines = 0;
  const runnableTests = { vitest: 0, "node-test": 0, tier0: 0, playwright: 0 };

  for (const file of files) {
    if (!CODE_EXT_RE.test(file)) continue;
    const content = readFileSync(join(repoRoot, file), "utf8");
    const lines = content.split("\n").length;
    if (isTestCodeFile(file)) {
      testFiles += 1;
      testLines += lines;
      const cases = (
        content.match(/\b(?:it|test)(?:\.(?:each|for|concurrent|sequential))?\s*\(/g) ?? []
      ).length;
      testCases += cases;
      const runner = runnerForTestFile(file);
      if (runner in runnableTests) runnableTests[runner] += 1;
      const top = file.split("/")[0];
      const bucket = `${top}:${runner}`;
      if (!byCategory[bucket]) byCategory[bucket] = { files: 0, lines: 0, cases: 0 };
      byCategory[bucket].files += 1;
      byCategory[bucket].lines += lines;
      byCategory[bucket].cases += cases;
    } else if (/^(?:src|web\/src|tail|bin|edge|lib|integrations)\//.test(file)) {
      productFiles += 1;
      productLines += lines;
    }
  }

  return {
    head: execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    testFiles,
    testLines,
    testCases,
    productFiles,
    productLines,
    runnableTests,
    byCategory,
  };
}

function resolveRelativeImport(fromFile, spec, fileSet) {
  if (!spec.startsWith(".")) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.svelte`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.mjs`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  if (/\.(?:js|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/, "");
    for (const ext of [".ts", ".tsx", ".mts", ".mjs", ".js"]) {
      if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
  }
  return null;
}

const APP_HUBS = new Set([
  "src/index.tsx",
  "test/app.ts",
  "src/route-ownership.ts",
  "web/src/hooks.server.ts",
  "ci/kit-fixture-worker.ts",
  "test/helpers/site-pages.ts",
]);

function routePrefixesFor(file) {
  if (!file.startsWith("web/src/routes/")) return [];
  const rel = file.slice("web/src/routes/".length);
  const dir = posix.dirname(rel);
  if (dir === "." || dir === "") return ["/"];
  const segments = dir
    .split("/")
    .filter((s) => s && !s.startsWith("(") && !s.startsWith("[") && !s.startsWith("__"));
  if (segments.length === 0) return ["/"];
  const prefixes = new Set();
  prefixes.add(`/${segments.join("/")}`);
  prefixes.add(`/${segments[0]}`);
  return [...prefixes];
}

function domainTokensFor(file) {
  const stem = file
    .replace(/^(?:src|web\/src\/routes|web\/src\/lib|ci|bin|assets\/islands|scripts)\//, "")
    .replace(/\.[a-z]+$/i, "")
    .replaceAll("/+page.server", "")
    .replaceAll("/+page", "")
    .replaceAll("/+layout.server", "")
    .replaceAll("/+layout", "")
    .replaceAll("/+server", "")
    .replaceAll("/+error", "");
  const splitCamel = stem.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  const parts = splitCamel
    .split(/[/._+\[\]()-]+/)
    .map((p) => p.toLowerCase())
    .filter(
      (p) =>
        p.length >= 3 &&
        ![
          "src",
          "index",
          "routes",
          "route",
          "service",
          "types",
          "store",
          "pages",
          "page",
          "server",
          "layout",
          "shared",
          "utils",
          "helpers",
          "kit",
        ].includes(p),
    );
  return [...new Set(parts)];
}

function componentNeedlesFor(file) {
  const base = posix.basename(file).replace(/\.[a-z]+$/i, "");
  if (!base || base.startsWith("+") || base === "index") return [];
  const needles = new Set();
  if (/[A-Z]/.test(base) && base.length >= 5) {
    needles.add(base.toLowerCase());
    needles.add(base.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase());
  }
  return [...needles];
}

function extractModuleRefs(file, content, fileSet) {
  const refs = new Set();
  const staticImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;"']*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicImportRe = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  const urlRefRe = /new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
  for (const re of [staticImportRe, dynamicImportRe, urlRefRe]) {
    for (const m of content.matchAll(re)) {
      const spec = m[1];
      const target = resolveRelativeImport(file, spec, fileSet);
      if (target) refs.add(target);
      if (spec.startsWith("#lib/") || spec.startsWith("$lib/")) {
        const aliased = resolveRelativeImport(
          "web/src/lib/placeholder.ts",
          `./${spec.slice(5)}`,
          fileSet,
        );
        if (aliased) refs.add(aliased);
      }
      if (spec === "cloudflare:workers" && fileSet.has("test/helpers/cloudflare-workers.ts")) {
        refs.add("test/helpers/cloudflare-workers.ts");
      }
    }
  }
  const aliasImportRe = /["']([#$]lib\/[A-Za-z0-9_./[\]+()-]+)["']/g;
  for (const m of content.matchAll(aliasImportRe)) {
    const aliased = resolveRelativeImport(
      "web/src/lib/placeholder.ts",
      `./${m[1].slice(5)}`,
      fileSet,
    );
    if (aliased) refs.add(aliased);
  }
  const literalPathRe =
    /["'`]((?:\.\.\/)*(?:src|web\/src|tail|bin|edge|lib|integrations|ci|scripts|assets\/islands|public\/islands|drizzle|sql|\.github\/scripts|\.github\/workflows|test\/helpers|test\/fixtures)\/[A-Za-z0-9_./[\]+()-]+(?:\.(?:ts|tsx|js|mjs|cjs|svelte|sql|css|json|jsonc|sh|py|html|yml|yaml))?)["'`]/g;
  for (const m of content.matchAll(literalPathRe)) {
    const raw = m[1];
    const resolved = raw.startsWith(".")
      ? posix.normalize(posix.join(posix.dirname(file), raw))
      : raw;
    if (fileSet.has(resolved)) refs.add(resolved);
    for (const ext of [".ts", ".tsx", ".mjs", ".js", ".svelte"]) {
      if (fileSet.has(`${resolved}${ext}`)) refs.add(`${resolved}${ext}`);
    }
    if (resolved.startsWith("public/islands/")) {
      const assetPath = `assets/islands/${resolved.slice("public/islands/".length)}`;
      if (fileSet.has(assetPath)) refs.add(assetPath);
    }
    if (resolved.startsWith("assets/islands/")) {
      const pubPath = `public/islands/${resolved.slice("assets/islands/".length)}`;
      if (fileSet.has(pubPath)) refs.add(pubPath);
    }
  }
  const subPathRe =
    /["'`]((?:routes|lib|server|admin|events|jobs|games|profiles|auth|join|bot|hotzones)\/[A-Za-z0-9_./[\]+()-]+\.(?:ts|tsx|js|mjs|cjs|svelte))["'`]/g;
  for (const m of content.matchAll(subPathRe)) {
    const sub = m[1];
    for (const prefix of ["web/src/", "web/src/lib/", "src/"]) {
      const candidate = `${prefix}${sub}`;
      if (fileSet.has(candidate)) refs.add(candidate);
    }
  }
  const joinCallRe = /\b(?:join|resolve)\s*\(([^()\n]{1,260})\)/g;
  for (const m of content.matchAll(joinCallRe)) {
    const segs = [...m[1].matchAll(/["']([^"']+)["']/g)].map((s) => s[1]);
    if (segs.length < 2) continue;
    for (let i = 0; i < segs.length; i += 1) {
      const joined = posix.normalize(segs.slice(i).join("/")).replace(/^\.\//, "");
      if (fileSet.has(joined)) {
        refs.add(joined);
        break;
      }
      for (const prefix of ["web/src/", "web/src/lib/", "src/"]) {
        const prefixed = `${prefix}${joined}`;
        if (fileSet.has(prefixed)) {
          refs.add(prefixed);
          break;
        }
      }
    }
  }
  return refs;
}

export function buildDependencyGraph(repoRoot = DEFAULT_ROOT) {
  const allFiles = listTrackedFiles(repoRoot);
  const fileSet = new Set(allFiles);
  for (const [gen, out] of GENERATED_FILE_LINKS) {
    if (fileSet.has(gen)) fileSet.add(out);
  }
  const directDeps = new Map();
  const reverseDeps = new Map();
  const fileContents = new Map();

  const addEdge = (from, to) => {
    if (from === to) return;
    if (!directDeps.has(from)) directDeps.set(from, new Set());
    directDeps.get(from).add(to);
    if (!reverseDeps.has(to)) reverseDeps.set(to, new Set());
    reverseDeps.get(to).add(from);
  };

  for (const file of allFiles) {
    if (!/\.(?:[cm]?[jt]sx?|svelte|sh|py)$/.test(file) && file !== "bin/backup/connection-helper") {
      continue;
    }
    const content = readFileSync(join(repoRoot, file), "utf8");
    fileContents.set(file, content);
    const refs =
      file === "ci/test-judge.test.mjs"
        ? new Set(fileSet.has("ci/test-judge.mjs") ? ["ci/test-judge.mjs"] : [])
        : file === "ci/test-judge.mjs"
          ? new Set(
              fileSet.has("ci/mutation-sessions-join.mjs") ? ["ci/mutation-sessions-join.mjs"] : [],
            )
          : extractModuleRefs(file, content, fileSet);
    directDeps.set(file, refs);
    for (const target of refs) {
      if (!reverseDeps.has(target)) reverseDeps.set(target, new Set());
      reverseDeps.get(target).add(file);
    }
  }

  for (const [gen, out] of GENERATED_FILE_LINKS) {
    if (fileSet.has(gen) && fileSet.has(out)) {
      addEdge(out, gen);
      addEdge(gen, out);
    }
  }
  for (const file of allFiles) {
    if (file.startsWith("assets/islands/") && file.endsWith(".js")) {
      const pub = `public/islands/${file.slice("assets/islands/".length)}`;
      if (fileSet.has(pub)) {
        addEdge(pub, file);
        addEdge(file, pub);
      }
    }
  }

  const runnableTests = [];
  const playwrightTests = [];
  for (const f of allFiles) {
    const r = runnerForTestFile(f);
    if (r === "playwright") {
      playwrightTests.push(f);
    } else if (r === "node-test" && isBrowserTestContent(fileContents.get(f))) {
      playwrightTests.push(f);
    } else if (r === "vitest" || r === "node-test" || r === "tier0") {
      runnableTests.push(f);
    }
  }
  const runnableSet = new Set(runnableTests);
  const playwrightSet = new Set(playwrightTests);

  const uniqueBasenameToFile = new Map();
  const basenameCounts = new Map();
  for (const file of allFiles) {
    const isFixtureOrProduct = isProductCodeFile(file) || file.startsWith("test/fixtures/");
    if (!isFixtureOrProduct) continue;
    const base = posix.basename(file);
    if (
      base.startsWith("+") ||
      base === "index.ts" ||
      base === "index.tsx" ||
      base === "types.ts" ||
      base === "routes.ts" ||
      base === "store.ts"
    ) {
      continue;
    }
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
    uniqueBasenameToFile.set(base, file);
  }

  const uniqueEntries = [...uniqueBasenameToFile.entries()].filter(
    ([base]) => basenameCounts.get(base) === 1,
  );

  for (const [file, content] of fileContents.entries()) {
    if (file === "ci/test-judge.test.mjs" || file === "ci/test-judge.mjs") continue;
    const isTestOrHelper =
      runnableSet.has(file) ||
      playwrightSet.has(file) ||
      file.startsWith("test/") ||
      file.startsWith("ci/") ||
      file.startsWith("e2e/");
    if (!isTestOrHelper) continue;
    for (const [base, prodFile] of uniqueEntries) {
      if (content.includes(base)) {
        addEdge(file, prodFile);
      }
    }
  }

  if (fileSet.has("ci/kit-fixture-worker.ts")) {
    for (const file of allFiles) {
      if (file.startsWith("web/src/routes/") || file === "web/src/hooks.server.ts") {
        addEdge("ci/kit-fixture-worker.ts", file);
      }
    }
    for (const [file, content] of fileContents.entries()) {
      if (file === "ci/test-judge.test.mjs" || file === "ci/test-judge.mjs") continue;
      if (!file.startsWith("test/") && !file.startsWith("ci/") && !file.startsWith("e2e/")) {
        continue;
      }
      if (
        content.includes('inject("kitApp")') ||
        content.includes("inject('kitApp')") ||
        content.includes("buildKitApp") ||
        content.includes("buildFixtureWorker") ||
        content.includes("kit-fixture-worker") ||
        content.includes("createKitApp")
      ) {
        addEdge(file, "ci/kit-fixture-worker.ts");
      }
    }
  }

  if (fileSet.has("test/helpers/site-pages.ts")) {
    for (const [file, content] of fileContents.entries()) {
      if (file === "ci/test-judge.test.mjs" || file === "ci/test-judge.mjs") continue;
      if (!file.startsWith("test/") && !file.startsWith("ci/") && !file.startsWith("e2e/")) {
        continue;
      }
      if (
        content.includes('inject("sitePages")') ||
        content.includes("inject('sitePages')") ||
        content.includes("setup-site-pages") ||
        /\brender(?:SitePage|Home|EventGone|SiteMetadata|EventDetail|PastEvents|CalendarGrid|CalendarCard|EventRsvp|EventReview|EventLeaves)\b/.test(
          content,
        )
      ) {
        addEdge(file, "test/helpers/site-pages.ts");
      }
    }
  }

  const dbTests = new Set();
  const DB_TEST_RE =
    /DATABASE_URL|createMemberDataFixture|testDatabaseUrl|ciVitestPostgres|withTestDb|AUDIT_IMPORT_TEST_DATABASE_URL|LEGACY_DATABASE_URL|agent-testdb/;
  for (const tf of runnableTests) {
    const content = fileContents.get(tf) ?? "";
    if (DB_TEST_RE.test(content)) dbTests.add(tf);
  }

  const testLowerContent = new Map();
  for (const tf of [...runnableTests, ...playwrightTests]) {
    testLowerContent.set(tf, `${tf}\n${fileContents.get(tf) ?? ""}`.toLowerCase());
  }

  const resolveTestsForProducts = (productFiles, includePlaywright = false) => {
    const targetSet = new Set(productFiles);
    const visited = new Set();
    const queue = [...productFiles];
    const directTests = new Set();
    const matchedPlaywright = new Set();
    const hitHubs = new Set();

    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (runnableSet.has(cur)) {
        directTests.add(cur);
        continue;
      }
      if (playwrightSet.has(cur)) {
        matchedPlaywright.add(cur);
        continue;
      }
      if (!targetSet.has(cur) && APP_HUBS.has(cur)) {
        hitHubs.add(cur);
        continue;
      }
      const callers = reverseDeps.get(cur);
      if (!callers) continue;
      for (const caller of callers) {
        if (!visited.has(caller)) queue.push(caller);
      }
    }

    if (hitHubs.size > 0) {
      const tokens = new Set(productFiles.flatMap(domainTokensFor));
      const componentNeedles = new Set(productFiles.flatMap(componentNeedlesFor));
      const routePrefixes = new Set(productFiles.flatMap(routePrefixesFor));
      const hubCallers = new Set();
      const hubPlaywright = new Set();
      const collectHubCallers = (seeds) => {
        const callers = new Set();
        const pw = new Set();
        const q = [...seeds];
        const seen = new Set();
        while (q.length > 0) {
          const cur = q.pop();
          if (seen.has(cur)) continue;
          seen.add(cur);
          if (runnableSet.has(cur)) {
            callers.add(cur);
            continue;
          }
          if (playwrightSet.has(cur)) {
            pw.add(cur);
            continue;
          }
          for (const caller of reverseDeps.get(cur) ?? []) {
            if (
              !seen.has(caller) &&
              (runnableSet.has(caller) ||
                playwrightSet.has(caller) ||
                APP_HUBS.has(caller) ||
                caller.startsWith("test/helpers/") ||
                caller.startsWith("test/fixtures/"))
            ) {
              q.push(caller);
            }
          }
        }
        return { callers, pw };
      };

      const hubSeeds = [...hitHubs];
      if (hitHubs.has("src/index.tsx") && fileSet.has("test/app.ts")) {
        hubSeeds.push("test/app.ts");
      }
      if (hitHubs.has("web/src/hooks.server.ts") && fileSet.has("ci/kit-fixture-worker.ts")) {
        hubSeeds.push("ci/kit-fixture-worker.ts");
      }
      const collected = collectHubCallers(hubSeeds);
      for (const tf of collected.callers) hubCallers.add(tf);
      for (const pf of collected.pw) hubPlaywright.add(pf);

      const matchesProduct = (tf) => {
        const lowerFile = tf.toLowerCase();
        for (const tok of tokens) {
          if (lowerFile.includes(tok)) return true;
        }
        const hay = testLowerContent.get(tf) ?? lowerFile;
        for (const needle of componentNeedles) {
          if (hay.includes(needle)) return true;
        }
        for (const prefix of routePrefixes) {
          if (prefix !== "/" && hay.includes(prefix.toLowerCase())) return true;
        }
        for (const pf of productFiles) {
          if (hay.includes(pf.toLowerCase())) return true;
        }
        return false;
      };

      const hooksDirectImports = hitHubs.has("web/src/hooks.server.ts")
        ? productFiles.some((pf) => directDeps.get("web/src/hooks.server.ts")?.has(pf))
        : false;
      if (hooksDirectImports && fileSet.has("ci/kit-fixture-worker.ts")) {
        const kitCallers = collectHubCallers(["ci/kit-fixture-worker.ts"]);
        for (const tf of kitCallers.callers) directTests.add(tf);
        for (const pf of kitCallers.pw) matchedPlaywright.add(pf);
      }

      let matchedHubCount = 0;
      for (const tf of hubCallers) {
        if (tokens.size === 0 && routePrefixes.size === 0 && componentNeedles.size === 0) {
          directTests.add(tf);
          matchedHubCount += 1;
        } else if (matchesProduct(tf)) {
          directTests.add(tf);
          matchedHubCount += 1;
        }
      }
      if (matchedHubCount === 0 && directTests.size === 0) {
        if (hitHubs.has("web/src/hooks.server.ts") && fileSet.has("ci/kit-fixture-worker.ts")) {
          const kitCallers = collectHubCallers(["ci/kit-fixture-worker.ts"]);
          for (const tf of kitCallers.callers) directTests.add(tf);
        } else if (hitHubs.has("test/helpers/site-pages.ts")) {
          const siteCallers = collectHubCallers(["test/helpers/site-pages.ts"]);
          for (const tf of siteCallers.callers) directTests.add(tf);
        }
      }
      for (const pf of hubPlaywright) {
        if (matchesProduct(pf)) matchedPlaywright.add(pf);
      }
    }

    if (includePlaywright) {
      return {
        runnable: [...directTests].sort(),
        playwright: [...matchedPlaywright].sort(),
      };
    }
    return [...directTests].sort();
  };

  const productToTests = (productFiles) => resolveTestsForProducts(productFiles, false);
  const productToAllCandidates = (productFiles) => resolveTestsForProducts(productFiles, true);

  const testToProducts = (testFiles) => {
    const visited = new Set();
    const queue = [...testFiles];
    const products = new Set();
    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (isProductCodeFile(cur)) products.add(cur);
      const deps = directDeps.get(cur);
      if (!deps) continue;
      for (const dep of deps) {
        if (!visited.has(dep)) queue.push(dep);
      }
    }
    return [...products].sort();
  };

  return {
    directDeps,
    reverseDeps,
    runnableTests,
    playwrightTests,
    runnableSet,
    playwrightSet,
    dbTests,
    productToTests,
    productToAllCandidates,
    testToProducts,
  };
}

function splitPatchByHunk(patch) {
  const parts = patch.split(/(?=^@@ )/m);
  if (parts.length <= 1) return [];
  const header = parts[0];
  return parts.slice(1).map((hunk) => `${header}${hunk}`);
}

function checkGitApply(repoRoot, patch) {
  const res = spawnSync("git", ["apply", "--check", "-"], {
    cwd: repoRoot,
    input: patch,
    encoding: "utf8",
  });
  return res.status === 0;
}

export function extractHistoricalFixes(
  repoRoot = DEFAULT_ROOT,
  limit = 100,
  graph = null,
  productFiles = null,
) {
  const depGraph = graph ?? buildDependencyGraph(repoRoot);
  const logArgs = [
    "log",
    "--first-parent",
    "--grep=^fix",
    "--extended-regexp",
    "-n",
    String(limit * 4),
    "--format=%H\t%s",
  ];
  if (productFiles && productFiles.length > 0) {
    logArgs.push("--", ...productFiles);
  }
  const logLines = gitLines(repoRoot, logArgs);
  const fixes = [];
  for (const line of logLines) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    if (/^fix(?:\([^)]*\))?!?:/.test(subject)) {
      fixes.push({ sha, subject });
      if (fixes.length === limit) break;
    }
  }

  const specimens = [];
  const unapplicable = [];

  for (const { sha, subject } of fixes) {
    const prMatch = subject.match(/\(#(\d+)\)\s*$/);
    const pr = prMatch ? Number(prMatch[1]) : null;
    const id = pr ? `FIX-pr${pr}-${sha.slice(0, 9)}` : `FIX-${sha.slice(0, 9)}`;

    const touched = gitLines(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]);
    const prodCandidates = touched.filter(
      (f) =>
        (/\.(?:[cm]?[jt]sx?|svelte|sql|css|json|jsonc|sh|py)$/.test(f) ||
          f === "bin/backup/connection-helper") &&
        !TEST_FILE_RE.test(f) &&
        !f.startsWith("docs/") &&
        !GENERATED_PRODUCT_RE.test(f),
    );
    const prodFiles = prodCandidates.filter((f) => existsSync(join(repoRoot, f)));

    if (prodCandidates.length === 0) {
      unapplicable.push({ id, commit: sha.slice(0, 9), pr, subject, reason: "test-or-docs-only" });
      continue;
    }
    if (prodFiles.length === 0) {
      unapplicable.push({
        id,
        commit: sha.slice(0, 9),
        pr,
        subject,
        files: prodCandidates,
        reason: "files-deleted-or-renamed",
      });
      continue;
    }

    const appliedEntries = [];
    let droppedHunks = 0;

    for (const file of prodFiles) {
      let patch = "";
      try {
        patch = execFileSync("git", ["diff", sha, `${sha}^`, "--", file], {
          cwd: repoRoot,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch {
        droppedHunks += 1;
        continue;
      }
      if (!patch.trim()) continue;
      const isDeletion = patch.includes("\n+++ /dev/null\n");
      if (checkGitApply(repoRoot, patch)) {
        appliedEntries.push({ file, patch, isDeletion, hadDroppedHunks: false });
        continue;
      }
      const allHunks = splitPatchByHunk(patch);
      const cleanHunks = [];
      for (const hunkPatch of allHunks) {
        if (checkGitApply(repoRoot, hunkPatch)) cleanHunks.push(hunkPatch);
      }
      if (cleanHunks.length > 0) {
        const combined =
          cleanHunks.length === 1
            ? cleanHunks[0]
            : cleanHunks[0] +
              cleanHunks
                .slice(1)
                .map((h) => h.slice(h.indexOf("@@ ")))
                .join("");
        if (checkGitApply(repoRoot, combined)) {
          appliedEntries.push({
            file,
            patch: combined,
            isDeletion: false,
            hadDroppedHunks: cleanHunks.length < allHunks.length,
          });
          droppedHunks += allHunks.length - cleanHunks.length;
        } else {
          appliedEntries.push({
            file,
            patch: cleanHunks[0],
            isDeletion: false,
            hadDroppedHunks: allHunks.length > 1,
          });
          droppedHunks += allHunks.length - 1;
        }
      } else {
        droppedHunks += Math.max(1, allHunks.length);
      }
    }

    let keptEntries = appliedEntries;
    let prunedDeletion = false;
    while (true) {
      const keptByFile = new Map(keptEntries.map((e) => [e.file, e]));
      const nextEntries = keptEntries.filter((entry) => {
        if (!entry.isDeletion) return true;
        const importers = depGraph.reverseDeps.get(entry.file);
        if (!importers || importers.size === 0) return true;
        for (const imp of importers) {
          if (TEST_FILE_RE.test(imp)) continue;
          const impEntry = keptByFile.get(imp);
          if (!impEntry || impEntry.hadDroppedHunks) {
            prunedDeletion = true;
            droppedHunks += 1;
            return false;
          }
        }
        return true;
      });
      if (nextEntries.length === keptEntries.length) break;
      keptEntries = nextEntries;
    }

    const appliedPatches = keptEntries.map((e) => e.patch);
    const appliedFiles = keptEntries.map((e) => e.file);

    if (appliedPatches.length === 0) {
      unapplicable.push({
        id,
        commit: sha.slice(0, 9),
        pr,
        subject,
        files: prodFiles,
        reason: prunedDeletion ? "partial-revert-deletes-imported-file" : "superseded-conflict",
      });
      continue;
    }

    const commitTests = touched.filter((f) => {
      if (!existsSync(join(repoRoot, f))) return false;
      if (isBrowserTestFile(repoRoot, f)) return false;
      return depGraph.runnableSet.has(f);
    });

    specimens.push({
      id,
      kind: "historical-fix",
      sensitivity: classifySensitivity(appliedFiles),
      files: appliedFiles,
      commit: sha.slice(0, 9),
      pr,
      description: subject,
      patch: appliedPatches.join("\n"),
      commitTests,
      partial: appliedFiles.length < prodCandidates.length || droppedHunks > 0,
      droppedHunks,
    });
  }

  return { totalFixesChecked: fixes.length, specimens, unapplicable };
}

export function extractCuratedMutants(repoRoot = DEFAULT_ROOT, productFiles = null) {
  const filterSet = productFiles && productFiles.length > 0 ? new Set(productFiles) : null;
  const specimens = [];
  const unapplicable = [];
  for (const mutant of CURATED_MUTANTS) {
    if (filterSet && !filterSet.has(mutant.file)) continue;
    const abs = join(repoRoot, mutant.file);
    if (!existsSync(abs)) {
      unapplicable.push({ id: `CUR-${mutant.id}`, file: mutant.file, reason: "missing-file" });
      continue;
    }
    const source = readFileSync(abs, "utf8");
    const idx = source.indexOf(mutant.find);
    if (idx === -1) {
      unapplicable.push({ id: `CUR-${mutant.id}`, file: mutant.file, reason: "anchor-not-found" });
      continue;
    }
    if (source.indexOf(mutant.find, idx + 1) !== -1) {
      unapplicable.push({ id: `CUR-${mutant.id}`, file: mutant.file, reason: "anchor-ambiguous" });
      continue;
    }
    const line = source.slice(0, idx).split("\n").length;
    specimens.push({
      id: `CUR-${mutant.id}`,
      kind: "curated-mutant",
      sensitivity: classifySensitivity([mutant.file]),
      files: [mutant.file],
      file: mutant.file,
      description: mutant.note,
      edits: [
        {
          start: idx,
          end: idx + mutant.find.length,
          original: mutant.find,
          replacement: mutant.replace,
          line,
          op: "curated",
        },
      ],
    });
  }
  return { specimens, unapplicable };
}

function isAsciiWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isTagNameDelimiter(ch) {
  return ch === undefined || ch === ">" || ch === "/" || isAsciiWhitespace(ch);
}

function findTagEnd(source, start) {
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

function findScriptClose(source, from) {
  let pos = from;
  while (pos < source.length) {
    const closeStart = source.indexOf("</script", pos);
    if (closeStart === -1) return null;
    let cursor = closeStart + "</script".length;
    if (cursor >= source.length) return null;
    if (source[cursor] !== ">" && !isAsciiWhitespace(source[cursor])) {
      pos = cursor;
      continue;
    }
    while (cursor < source.length && isAsciiWhitespace(source[cursor])) cursor += 1;
    if (source[cursor] === ">") {
      return { closeStart, closeEnd: cursor + 1 };
    }
    pos = cursor;
  }
  return null;
}

export function extractScriptBlocks(file, source) {
  if (!file.endsWith(".svelte")) {
    return [
      {
        code: source,
        offset: 0,
        lineOffset: 0,
        plugins: file.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
      },
    ];
  }
  const blocks = [];
  let pos = 0;
  while (pos < source.length) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) break;
    if (source.startsWith("<!--", lt)) {
      const commentEnd = source.indexOf("-->", lt + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
      continue;
    }
    if (source.startsWith("<script", lt)) {
      const afterName = lt + "<script".length;
      if (isTagNameDelimiter(source[afterName])) {
        const tagEnd = findTagEnd(source, afterName);
        if (tagEnd === -1) break;
        let prev = tagEnd - 1;
        while (prev >= afterName && isAsciiWhitespace(source[prev])) prev -= 1;
        if (source[prev] === "/") {
          pos = tagEnd + 1;
          continue;
        }
        const offset = tagEnd + 1;
        const close = findScriptClose(source, offset);
        if (!close) break;
        const code = source.slice(offset, close.closeStart);
        if (code.trim().length > 0) {
          const lineOffset = source.slice(0, offset).split("\n").length - 1;
          blocks.push({
            code,
            offset,
            lineOffset,
            plugins: ["typescript"],
          });
        }
        pos = close.closeEnd;
        continue;
      }
    }
    const nextCh = source[lt + 1];
    if (nextCh && /[A-Za-z!/]/.test(nextCh)) {
      const tagEnd = findTagEnd(source, lt + 1);
      if (tagEnd === -1) break;
      pos = tagEnd + 1;
      continue;
    }
    pos = lt + 1;
  }
  return blocks;
}

const BINARY_FLIPS = {
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
  "<": ">=",
  "<=": ">",
  ">": "<=",
  ">=": "<",
};

const BINARY_BOUNDARY = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
};

const LOOP_TYPES = new Set([
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
]);

function containsLoopExit(node) {
  if (!node) return false;
  if (
    node.type === "BreakStatement" ||
    node.type === "ReturnStatement" ||
    node.type === "ContinueStatement"
  ) {
    return true;
  }
  if (node.type === "BlockStatement") {
    return (node.body ?? []).some(containsLoopExit);
  }
  if (node.type === "IfStatement") {
    return containsLoopExit(node.consequent) || containsLoopExit(node.alternate);
  }
  return false;
}

function isLoopExitIf(path) {
  return (
    path?.node?.type === "IfStatement" &&
    isInsideLoop(path) &&
    (containsLoopExit(path.node.consequent) || containsLoopExit(path.node.alternate))
  );
}

function isInsideLoop(path) {
  let p = path.parentPath;
  while (p) {
    const t = p.node?.type;
    if (
      t === "FunctionDeclaration" ||
      t === "FunctionExpression" ||
      t === "ArrowFunctionExpression" ||
      t === "ObjectMethod" ||
      t === "ClassMethod"
    ) {
      return false;
    }
    if (LOOP_TYPES.has(t)) return true;
    p = p.parentPath;
  }
  return false;
}

function isInLoopControl(path) {
  let p = path;
  while (p?.parentPath) {
    const parent = p.parentPath.node;
    const key = p.key;
    if (parent?.type === "ForStatement" && (key === "init" || key === "test" || key === "update")) {
      return true;
    }
    if (
      (parent?.type === "WhileStatement" || parent?.type === "DoWhileStatement") &&
      key === "test"
    ) {
      return true;
    }
    if (parent?.type === "IfStatement" && key === "test" && isLoopExitIf(p.parentPath)) {
      return true;
    }
    if (parent?.type === "AssignmentExpression" && isInsideLoop(p.parentPath)) {
      return true;
    }
    if (
      parent?.type === "FunctionDeclaration" ||
      parent?.type === "FunctionExpression" ||
      parent?.type === "ArrowFunctionExpression" ||
      parent?.type === "ObjectMethod" ||
      parent?.type === "ClassMethod"
    ) {
      return false;
    }
    p = p.parentPath;
  }
  return false;
}

export function resolveMaxPerFile(source, maxPerFile = "auto") {
  if (typeof maxPerFile === "number") return maxPerFile;
  const nonEmptyLines = source.split("\n").filter((l) => l.trim().length > 0).length;
  if (maxPerFile === "area") {
    return Math.max(30, Math.min(120, Math.ceil(nonEmptyLines / 14)));
  }
  return Math.max(2, Math.min(60, Math.ceil(nonEmptyLines / 30)));
}

export function generateAstMutantsForFile(file, source, maxPerFile = 2) {
  const limit = resolveMaxPerFile(source, maxPerFile);
  const blocks = extractScriptBlocks(file, source);
  const candidates = [];

  for (const block of blocks) {
    let ast;
    try {
      ast = babelParse(block.code, {
        sourceType: "unambiguous",
        plugins: block.plugins,
        errorRecovery: true,
      });
    } catch {
      continue;
    }

    const add = (node, replacement, op) => {
      if (node.start == null || node.end == null || !node.loc) return;
      const start = block.offset + node.start;
      const end = block.offset + node.end;
      const original = source.slice(start, end);
      if (!original || original === replacement) return;
      candidates.push({
        start,
        end,
        original,
        replacement,
        line: block.lineOffset + node.loc.start.line,
        op,
      });
    };

    const inIgnoredContext = (path) => {
      let p = path;
      while (p) {
        const t = p.node?.type;
        if (
          t === "ImportDeclaration" ||
          (t === "ExportNamedDeclaration" && p.node.exportKind === "type") ||
          t?.startsWith("TS")
        ) {
          return true;
        }
        if (
          t === "CallExpression" &&
          p.node.callee?.type === "MemberExpression" &&
          p.node.callee.object?.type === "Identifier" &&
          p.node.callee.object.name === "console"
        ) {
          return true;
        }
        p = p.parentPath;
      }
      return false;
    };

    traverse(ast, {
      IfStatement(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const test = path.node.test;
        if (!test || test.start == null || test.end == null) return;
        const raw = block.code.slice(test.start, test.end);
        if (raw.length > 140) return;
        if (isLoopExitIf(path)) return;
        if (test.type === "UnaryExpression" && test.operator === "!") {
          const inner = block.code.slice(test.argument.start, test.argument.end);
          add(test, `(${inner})`, "if-unnegate");
        } else {
          add(test, `!(${raw})`, "if-negate");
        }
        add(test, "true", "if-true");
        add(test, "false", "if-false");
      },
      ConditionalExpression(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const { consequent, alternate } = path.node;
        if (consequent.start == null || alternate.end == null) return;
        const cRaw = block.code.slice(consequent.start, consequent.end);
        const aRaw = block.code.slice(alternate.start, alternate.end);
        if (cRaw.length <= 100) add(path.node, `(${cRaw})`, "ternary-then");
        if (aRaw.length <= 100) add(path.node, `(${aRaw})`, "ternary-else");
      },
      LogicalExpression(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const { operator, left, right } = path.node;
        if (operator === "&&" || operator === "||") {
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length + rightRaw.length > 140) return;
          add(
            path.node,
            `(${leftRaw} ${operator === "&&" ? "||" : "&&"} ${rightRaw})`,
            "logic-flip",
          );
        } else if (operator === "??") {
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length <= 100) add(path.node, `(${leftRaw})`, "nullish-drop");
          if (rightRaw.length <= 100) add(path.node, `(${rightRaw})`, "nullish-rhs");
        }
      },
      BinaryExpression(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const { operator, left, right } = path.node;
        if (operator in BINARY_FLIPS) {
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length + rightRaw.length > 140) return;
          if (operator in BINARY_BOUNDARY) {
            add(path.node, `(${leftRaw} ${BINARY_BOUNDARY[operator]} ${rightRaw})`, "cmp-boundary");
          }
          add(path.node, `(${leftRaw} ${BINARY_FLIPS[operator]} ${rightRaw})`, "cmp-flip");
        } else if (operator === "+" || operator === "-" || operator === "*" || operator === "/") {
          if (
            operator === "+" &&
            (left.type === "StringLiteral" ||
              right.type === "StringLiteral" ||
              left.type === "TemplateLiteral" ||
              right.type === "TemplateLiteral")
          ) {
            return;
          }
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length + rightRaw.length > 120) return;
          const flipped =
            operator === "+" ? "-" : operator === "-" ? "+" : operator === "*" ? "/" : "*";
          add(
            path.node,
            `(${leftRaw} ${flipped} ${rightRaw})`,
            right.type === "NumericLiteral" && right.value === 1 ? "arith-boundary" : "arith-flip",
          );
        }
      },
      AssignmentExpression(path) {
        if (inIgnoredContext(path) || isInsideLoop(path)) return;
        const { operator, left, right } = path.node;
        if (operator === "+=" || operator === "-=") {
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length + rightRaw.length > 120) return;
          add(
            path.node,
            `(${leftRaw} ${operator === "+=" ? "-=" : "+="} ${rightRaw})`,
            "arith-assign-flip",
          );
        }
      },
      CallExpression(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const callee = path.node.callee;
        if (
          callee?.type === "MemberExpression" &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "Math" &&
          callee.property?.type === "Identifier" &&
          (callee.property.name === "max" || callee.property.name === "min")
        ) {
          add(callee.property, callee.property.name === "max" ? "min" : "max", "math-minmax-flip");
        }
      },
      AwaitExpression(path) {
        if (inIgnoredContext(path) || isInsideLoop(path)) return;
        const arg = path.node.argument;
        if (!arg || arg.start == null || arg.end == null) return;
        const raw = block.code.slice(arg.start, arg.end);
        if (raw.length > 120) return;
        add(path.node, `(${raw})`, "await-drop");
      },
      UnaryExpression(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        if (path.node.operator !== "!") return;
        if (path.parent?.type === "IfStatement" && path.key === "test") return;
        const arg = path.node.argument;
        if (!arg || arg.start == null || arg.end == null) return;
        const raw = block.code.slice(arg.start, arg.end);
        if (raw.length > 100) return;
        add(path.node, `(${raw})`, "unary-drop");
      },
      ReturnStatement(path) {
        if (inIgnoredContext(path) || isInsideLoop(path)) return;
        const arg = path.node.argument;
        if (!arg || arg.start == null || arg.end == null) return;
        if (
          arg.type === "NullLiteral" ||
          arg.type === "BooleanLiteral" ||
          (arg.type === "Identifier" && arg.name === "undefined")
        ) {
          return;
        }
        const raw = block.code.slice(arg.start, arg.end);
        if (raw.length > 120) return;
        add(arg, "undefined", "return-empty");
      },
      ExpressionStatement(path) {
        if (inIgnoredContext(path) || isInsideLoop(path)) return;
        const expr = path.node.expression;
        if (!expr) return;
        if (expr.type !== "CallExpression" && expr.type !== "AssignmentExpression") return;
        const raw = block.code.slice(path.node.start, path.node.end);
        if (raw.length > 140) return;
        if (expr.type === "CallExpression") {
          const callee = expr.callee;
          if (
            callee?.type === "MemberExpression" &&
            callee.object?.type === "Identifier" &&
            callee.object.name === "console"
          ) {
            return;
          }
        }
        add(path.node, "void 0;", "stmt-drop");
      },
      NumericLiteral(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const val = path.node.value;
        const parentType = path.parent?.type;
        if (HTTP_REFUSAL_STATUSES.has(val)) {
          if (
            parentType === "CallExpression" ||
            parentType === "ObjectProperty" ||
            parentType === "ReturnStatement"
          ) {
            add(path.node, "200", "http-status-flip");
            return;
          }
        }
        if (parentType === "MemberExpression" && path.key === "property") return;
        if (
          parentType === "CallExpression" ||
          parentType === "ObjectProperty" ||
          parentType === "ReturnStatement" ||
          parentType === "VariableDeclarator" ||
          parentType === "BinaryExpression" ||
          parentType === "AssignmentExpression"
        ) {
          const next = val === 0 ? "1" : val === 1 ? "0" : String(val + 1);
          add(path.node, next, "num-boundary");
        }
      },
      BooleanLiteral(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const parentType = path.parent?.type;
        if (
          parentType === "ReturnStatement" ||
          parentType === "ObjectProperty" ||
          parentType === "ConditionalExpression" ||
          parentType === "VariableDeclarator" ||
          parentType === "AssignmentExpression" ||
          parentType === "CallExpression" ||
          parentType === "BinaryExpression"
        ) {
          add(path.node, path.node.value ? "false" : "true", "bool-flip");
        }
      },
      StringLiteral(path) {
        if (inIgnoredContext(path) || isInLoopControl(path)) return;
        const val = path.node.value;
        if (!val || val.length > 64) return;
        const parent = path.parent;
        const parentType = parent?.type;
        if (parentType === "ObjectProperty" && path.key === "key") return;
        if (
          parentType === "BinaryExpression" &&
          parent.left?.type === "UnaryExpression" &&
          parent.left.operator === "typeof"
        ) {
          return;
        }
        if (
          parentType === "ObjectProperty" ||
          parentType === "ReturnStatement" ||
          (parentType === "BinaryExpression" &&
            (parent.operator === "===" || parent.operator === "!=="))
        ) {
          add(path.node, '"__judge_mutated__"', "str-mutate");
        }
      },
    });
  }

  if (candidates.length === 0) return [];

  const priority = {
    "http-status-flip": 0,
    "if-negate": 1,
    "if-unnegate": 1,
    "cmp-boundary": 2,
    "cmp-flip": 3,
    "logic-flip": 4,
    "await-drop": 5,
    "bool-flip": 6,
    "math-minmax-flip": 6,
    "arith-assign-flip": 7,
    "arith-boundary": 7,
    "arith-flip": 8,
    "nullish-drop": 8,
    "nullish-rhs": 9,
    "num-boundary": 9,
    "stmt-drop": 10,
    "return-empty": 10,
    "unary-drop": 11,
    "ternary-then": 11,
    "ternary-else": 12,
    "if-true": 13,
    "if-false": 14,
    "str-mutate": 15,
  };

  const deduped = new Map();
  for (const c of candidates) {
    const key = `${c.start}:${c.end}:${c.replacement}`;
    const existing = deduped.get(key);
    if (!existing || (priority[c.op] ?? 99) < (priority[existing.op] ?? 99)) {
      deduped.set(key, c);
    }
  }
  const allUnique = [...deduped.values()].sort(
    (a, b) =>
      a.line - b.line || a.start - b.start || (priority[a.op] ?? 99) - (priority[b.op] ?? 99),
  );
  if (limit === 0 || allUnique.length <= limit) return allUnique;

  const byLine = new Map();
  for (const c of allUnique) {
    if (!byLine.has(c.line)) byLine.set(c.line, []);
    byLine.get(c.line).push(c);
  }
  const primaryPerLine = [...byLine.values()].map(
    (list) => [...list].sort((a, b) => (priority[a.op] ?? 99) - (priority[b.op] ?? 99))[0],
  );
  if (primaryPerLine.length >= limit) {
    const picked = [];
    for (let i = 0; i < limit; i += 1) {
      const idx = Math.floor((i * (primaryPerLine.length - 1)) / Math.max(1, limit - 1));
      picked.push(primaryPerLine[idx]);
    }
    return picked;
  }

  const pickedSet = new Set(primaryPerLine);
  const extras = allUnique.filter((c) => !pickedSet.has(c));
  const extraNeed = limit - primaryPerLine.length;
  for (let i = 0; i < extraNeed && i < extras.length; i += 1) {
    const idx = Math.floor((i * (extras.length - 1)) / Math.max(1, extraNeed - 1));
    pickedSet.add(extras[idx]);
  }
  return [...pickedSet].sort((a, b) => a.line - b.line || a.start - b.start);
}

export function buildSpecimens(repoRoot = DEFAULT_ROOT, opts = {}) {
  const maxPerFile = opts.maxPerFile !== undefined ? opts.maxPerFile : "auto";
  const targetProducts = opts.productFiles ?? null;
  const includeHistorical = opts.includeHistorical !== false;
  const includeCurated = opts.includeCurated !== false;

  const graph = buildDependencyGraph(repoRoot);
  const historical = includeHistorical
    ? extractHistoricalFixes(repoRoot, opts.fixLimit ?? 100, graph, targetProducts)
    : { totalFixesChecked: 0, specimens: [], unapplicable: [] };
  const curated = includeCurated
    ? extractCuratedMutants(repoRoot, targetProducts)
    : { specimens: [], unapplicable: [] };

  const nonAstProductFiles = [];
  const allProductFiles = listTrackedFiles(repoRoot).filter((f) => {
    if (!isProductCodeFile(f)) return false;
    if (isNonAstProductFile(f)) {
      if (!targetProducts) nonAstProductFiles.push(f);
      return false;
    }
    return true;
  });

  const uncoveredProducts = [];
  const productList = targetProducts
    ? targetProducts.filter((f) => {
        if (isNonAstProductFile(f)) {
          nonAstProductFiles.push(f);
          return false;
        }
        return true;
      })
    : allProductFiles.filter((f) => {
        const cands = graph.productToTests([f]);
        if (cands.length === 0) {
          uncoveredProducts.push(f);
          return false;
        }
        return true;
      });

  const rawSlugCounts = new Map();
  for (const file of new Set([...allProductFiles, ...productList])) {
    if (!existsSync(join(repoRoot, file))) continue;
    const rawSlug = file.replace(/[^A-Za-z0-9]+/g, "_");
    rawSlugCounts.set(rawSlug, (rawSlugCounts.get(rawSlug) ?? 0) + 1);
  }

  const seenBaseIds = new Map();
  for (const s of [...historical.specimens, ...curated.specimens]) {
    seenBaseIds.set(s.id, (seenBaseIds.get(s.id) ?? 0) + 1);
  }

  const astSpecimens = [];
  for (const file of productList) {
    if (!existsSync(join(repoRoot, file))) continue;
    const source = readFileSync(join(repoRoot, file), "utf8");
    const edits = generateAstMutantsForFile(file, source, maxPerFile);
    const rawSlug = file.replace(/[^A-Za-z0-9]+/g, "_");
    const slug = (rawSlugCounts.get(rawSlug) ?? 0) > 1 ? encodeURIComponent(file) : rawSlug;
    for (const edit of edits) {
      const baseId = `AST-${slug}-L${edit.line}-${edit.op}`;
      const count = (seenBaseIds.get(baseId) ?? 0) + 1;
      seenBaseIds.set(baseId, count);
      const id = count === 1 ? baseId : `${baseId}-${count}`;
      astSpecimens.push({
        id,
        kind: "ast-mutant",
        sensitivity: classifySensitivity([file]),
        files: [file],
        file,
        description: `${file}:${edit.line} (${edit.op}) ${edit.original.slice(0, 60)} -> ${edit.replacement.slice(0, 60)}`,
        edits: [edit],
      });
    }
  }

  return {
    head: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    createdAt: new Date().toISOString(),
    options: { maxPerFile, fixLimit: opts.fixLimit ?? 100 },
    summary: {
      historicalChecked: historical.totalFixesChecked,
      historicalApplicable: historical.specimens.length,
      historicalUnapplicable: historical.unapplicable.length,
      curatedCount: curated.specimens.length,
      curatedUnapplicable: curated.unapplicable.length,
      astCount: astSpecimens.length,
      uncoveredProductFiles: uncoveredProducts.length,
      nonAstProductFiles: nonAstProductFiles.length,
      playwrightSpecFiles: graph.playwrightTests.length,
      totalSpecimens: historical.specimens.length + curated.specimens.length + astSpecimens.length,
    },
    unapplicableFixes: historical.unapplicable,
    unapplicableCurated: curated.unapplicable,
    uncoveredProducts,
    nonAstProductFiles,
    specimens: [...historical.specimens, ...curated.specimens, ...astSpecimens],
  };
}

function ensureGeneratedAssets(repoRoot) {
  const needsLeaf =
    existsSync(join(repoRoot, "ci/build-leaf-css.mjs")) &&
    !existsSync(join(repoRoot, "src/leaf-critical-css.ts"));
  const needsEvents =
    existsSync(join(repoRoot, "ci/build-events-css.mjs")) &&
    !existsSync(join(repoRoot, "src/events-critical-css.ts"));
  if (!needsLeaf && !needsEvents) return;
  const res = spawnSync("npm", ["run", "generate:first-party"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `generate:first-party failed: ${(res.stderr || res.stdout || "").trim().slice(0, 300)}`,
    );
  }
}

function copyHardlinkDir(src, dst, skipNames = new Set()) {
  if (skipNames.size === 0) {
    const res = spawnSync("cp", ["-al", src, dst], { encoding: "utf8" });
    if (res.status === 0) return;
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    return;
  }
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    if (skipNames.has(name)) continue;
    const s = join(src, name);
    const d = join(dst, name);
    const res = spawnSync("cp", ["-al", s, d], { encoding: "utf8" });
    if (res.status !== 0) {
      cpSync(s, d, { recursive: true, verbatimSymlinks: true });
    }
  }
}

function copyIsolatedEntry(src, dst) {
  const res = spawnSync("cp", ["-a", src, dst], { encoding: "utf8" });
  if (res.status === 0) return;
  cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

export function createHardlinkWorker(repoRoot, workerDir) {
  if (existsSync(join(repoRoot, "package.json")) && !existsSync(join(repoRoot, "node_modules"))) {
    throw new Error(`node_modules missing in ${repoRoot}; run make deps before running judge`);
  }
  if (
    existsSync(join(repoRoot, "web/package.json")) &&
    !existsSync(join(repoRoot, "web/node_modules"))
  ) {
    throw new Error(`web/node_modules missing in ${repoRoot}; run make deps before running judge`);
  }
  rmSync(workerDir, { recursive: true, force: true });
  mkdirSync(workerDir, { recursive: true });
  const skipRoot = new Set([".git", "artifacts", "dist", "coverage"]);
  const skipNodeModules = new Set([".vitest-cache", ".vite", ".cache"]);
  for (const entry of readdirSync(repoRoot)) {
    if (skipRoot.has(entry)) continue;
    const src = join(repoRoot, entry);
    const dst = join(workerDir, entry);
    if (entry === "node_modules") {
      copyHardlinkDir(src, dst, skipNodeModules);
      continue;
    }
    if (entry === "web") {
      mkdirSync(dst, { recursive: true });
      for (const we of readdirSync(src)) {
        if (we === ".wrangler") continue;
        const wsrc = join(src, we);
        const wdst = join(dst, we);
        if (we === "node_modules") {
          copyHardlinkDir(wsrc, wdst, skipNodeModules);
        } else {
          copyIsolatedEntry(wsrc, wdst);
        }
      }
      continue;
    }
    copyIsolatedEntry(src, dst);
  }
  initIsolatedWorkerGit(repoRoot, workerDir);
}

function initIsolatedWorkerGit(repoRoot, workerDir) {
  if (!existsSync(join(repoRoot, ".git"))) return;
  try {
    const commonDir = resolve(
      repoRoot,
      execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim(),
    );
    const indexPath = resolve(
      repoRoot,
      execFileSync("git", ["rev-parse", "--git-path", "index"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim(),
    );
    const headPath = resolve(
      repoRoot,
      execFileSync("git", ["rev-parse", "--git-path", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim(),
    );
    execFileSync("git", ["init", "-q"], { cwd: workerDir });
    const workerGit = join(workerDir, ".git");
    mkdirSync(join(workerGit, "objects", "info"), { recursive: true });
    writeFileSync(
      join(workerGit, "objects", "info", "alternates"),
      `${join(commonDir, "objects")}\n`,
    );
    if (existsSync(indexPath)) cpSync(indexPath, join(workerGit, "index"));
    if (existsSync(headPath)) cpSync(headPath, join(workerGit, "HEAD"));
    const packedRefs = join(commonDir, "packed-refs");
    if (existsSync(packedRefs)) cpSync(packedRefs, join(workerGit, "packed-refs"));
    const refsDir = join(commonDir, "refs");
    if (existsSync(refsDir)) cpSync(refsDir, join(workerGit, "refs"), { recursive: true });
  } catch {}
}

function restoreWorkerFiles(repoRoot, workerDir, files) {
  const expanded = [];
  for (const file of files) {
    expanded.push(file);
    if (file.startsWith("assets/islands/") && file.endsWith(".js")) {
      expanded.push(`public/islands/${file.slice("assets/islands/".length)}`);
    }
  }
  for (const file of expanded) {
    const src = join(repoRoot, file);
    const dst = join(workerDir, file);
    rmSync(dst, { force: true });
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { verbatimSymlinks: true });
    }
  }
}

export function applySpecimenInDir(repoRoot, workerDir, specimen) {
  for (const file of specimen.files) {
    const src = join(repoRoot, file);
    const dst = join(workerDir, file);
    if (!existsSync(src)) return { ok: false, reason: `missing file: ${file}` };
    const content = readFileSync(src, "utf8");
    rmSync(dst, { force: true });
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, content);
  }
  if (specimen.kind === "historical-fix") {
    const res = spawnSync("git", ["apply", "-"], {
      cwd: workerDir,
      input: specimen.patch,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      return { ok: false, reason: `git apply failed: ${(res.stderr || "").trim().slice(0, 200)}` };
    }
  } else {
    const abs = join(workerDir, specimen.file);
    let text = readFileSync(abs, "utf8");
    const sortedEdits = [...specimen.edits].sort((a, b) => b.start - a.start);
    for (const edit of sortedEdits) {
      if (text.slice(edit.start, edit.end) !== edit.original) {
        return { ok: false, reason: `anchor mismatch at ${specimen.file}:${edit.line}` };
      }
      text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
    }
    writeFileSync(abs, text);
  }
  for (const file of specimen.files) {
    if (file.startsWith("assets/islands/") && file.endsWith(".js")) {
      const pubFile = `public/islands/${file.slice("assets/islands/".length)}`;
      const pubDst = join(workerDir, pubFile);
      if (existsSync(join(repoRoot, pubFile))) {
        rmSync(pubDst, { force: true });
        writeFileSync(pubDst, readFileSync(join(workerDir, file), "utf8"));
      }
    }
  }
  return { ok: true };
}

function isEnvironmentError(message) {
  if (!message) return false;
  return ENV_ERROR_PATTERNS.some((re) => re.test(message));
}

function killChildTree(child) {
  if (!child?.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
}

function spawnAsync(cmd, args, opts, activeChildren = null) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren?.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killChildTree(child);
        }, opts.timeoutMs)
      : null;
    child.stdout.on("data", (d) => {
      if (stdout.length < 256_000) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 256_000) stderr += d.toString("utf8");
    });
    const finish = (payload) => {
      if (timer) clearTimeout(timer);
      activeChildren?.delete(child);
      resolvePromise(payload);
    };
    child.on("close", (code, signal) => {
      finish({ code, signal, timedOut, stdout, stderr });
    });
    child.on("error", (err) => {
      finish({ code: null, signal: null, timedOut, stdout, stderr: err.message });
    });
  });
}

async function runVitestChunk(
  workerDir,
  files,
  env,
  reportFile,
  configArgs = [],
  timeoutMs = 120_000,
  activeChildren = null,
) {
  rmSync(reportFile, { force: true });
  const vitestBin = join(workerDir, "node_modules", ".bin", "vitest");
  const res = await spawnAsync(
    process.execPath,
    [
      vitestBin,
      "run",
      "--fsModuleCache=false",
      ...configArgs,
      "--bail=0",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportFile}`,
      ...files,
    ],
    { cwd: workerDir, env, timeoutMs },
    activeChildren,
  );
  const catchingTests = {};
  const passedFiles = new Set();
  const suiteLoadErrors = {};
  const timeoutOnlyFiles = new Set();
  const combinedOut = `${res.stderr}\n${res.stdout}`;
  const plainOut = stripVTControlCharacters(combinedOut);
  const errorDiag = stripVTControlCharacters(res.stderr.trim() || res.stdout.trim())
    .split("\n")
    .filter(
      (l) =>
        l.trim() &&
        !l.includes("JSON report written to") &&
        !l.includes('Cannot find base config file "$app/tsconfig"') &&
        !/^\s*(?:web\/tsconfig\.json|\d+\s*│\s*"extends"|╵\s*~+)/.test(l),
    )
    .slice(0, 6)
    .join(" | ")
    .slice(0, 240);
  if (existsSync(reportFile)) {
    try {
      const report = JSON.parse(readFileSync(reportFile, "utf8"));
      for (const fileResult of report.testResults ?? []) {
        const rel = relative(workerDir, fileResult.name).replaceAll("\\", "/");
        if (fileResult.status === "passed") {
          passedFiles.add(rel);
          continue;
        }
        if (fileResult.status !== "failed") continue;
        const failedAssertions = (fileResult.assertionResults ?? []).filter(
          (a) => a.status === "failed",
        );
        const failedNames = failedAssertions.map((a) => a.fullName || a.title);
        if (failedNames.length > 0) {
          catchingTests[rel] = failedNames;
          const allTimeouts = failedAssertions.every(
            (a) =>
              (a.failureMessages ?? []).length > 0 &&
              (a.failureMessages ?? []).every((m) => /timed out in \d+ms/i.test(m)),
          );
          if (allTimeouts) timeoutOnlyFiles.add(rel);
        } else {
          const msg = (fileResult.message || "failed").split("\n")[0].slice(0, 160);
          suiteLoadErrors[rel] = msg;
          catchingTests[rel] = [`[suite-load-error] ${msg}`];
        }
      }
      if (res.code !== 0 && !isEnvironmentError(plainOut)) {
        const normalizeOrigin = (rawPath) => {
          const cleaned = rawPath.replaceAll("\\", "/");
          if (cleaned.startsWith("/")) {
            const rel = relative(workerDir, cleaned).replaceAll("\\", "/");
            if (!rel.startsWith("..")) return rel;
          }
          return cleaned;
        };
        const origins = new Set(
          [...plainOut.matchAll(/This error originated in "([^"]+)" test file\./g)].map((m) =>
            normalizeOrigin(m[1]),
          ),
        );
        if (
          origins.size === 0 &&
          Object.keys(catchingTests).length === 0 &&
          files.length === 1 &&
          /Unhandled Rejection|Unhandled Error|Vitest caught \d+ unhandled/i.test(plainOut)
        ) {
          origins.add(files[0]);
        }
        if (origins.size > 0) {
          const unhandledIdx = plainOut.search(/Unhandled (?:Errors|Rejection|Error)/i);
          const errSource = unhandledIdx >= 0 ? plainOut.slice(unhandledIdx) : plainOut;
          const errLine =
            errSource
              .split("\n")
              .map((l) => l.trim())
              .find(
                (l) =>
                  l &&
                  !/^⎯/.test(l) &&
                  /(?:Error|SyntaxError|TypeError|ReferenceError|RangeError|AssertionError|Unhandled Rejection):/.test(
                    l,
                  ),
              )
              ?.slice(0, 160) || "unhandled async rejection";
          for (const rel of origins) {
            passedFiles.delete(rel);
            const entry = `[unhandled-error] ${errLine}`;
            if (!catchingTests[rel]) {
              catchingTests[rel] = [entry];
            } else if (!catchingTests[rel].some((e) => e.startsWith("[unhandled-error]"))) {
              catchingTests[rel].push(entry);
            }
          }
        }
      }
      if (Object.keys(catchingTests).length === 0 && (res.code !== 0 || report.success === false)) {
        return {
          error: `vitest failed without test failure entries: ${errorDiag || `exit ${res.code}`}`,
          isEnvError: true,
          catchingTests,
          passedFiles,
          suiteLoadErrors,
          timeoutOnlyFiles,
        };
      }
    } catch {
      return {
        error: "malformed vitest json report",
        isEnvError: true,
        catchingTests,
        passedFiles,
        suiteLoadErrors,
        timeoutOnlyFiles,
      };
    }
  } else if (res.timedOut) {
    return {
      error: "timeout",
      isEnvError: false,
      catchingTests,
      passedFiles,
      suiteLoadErrors,
      timeoutOnlyFiles,
    };
  } else if (res.code !== 0) {
    return {
      error: `vitest exited ${res.code} without report: ${errorDiag}`,
      isEnvError: true,
      catchingTests,
      passedFiles,
      suiteLoadErrors,
      timeoutOnlyFiles,
    };
  }
  return {
    error: null,
    isEnvError: false,
    catchingTests,
    passedFiles,
    suiteLoadErrors,
    timeoutOnlyFiles,
  };
}

async function runNodeTestFile(workerDir, file, env, timeoutMs = 45_000, activeChildren = null) {
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  const res = await spawnAsync(
    process.execPath,
    ["--test", file],
    { cwd: workerDir, env: childEnv, timeoutMs },
    activeChildren,
  );
  if (res.timedOut) return { failed: true, timedOut: true, tests: ["[timeout]"], output: "" };
  if (res.code === 0) return { failed: false, timedOut: false, tests: [], output: "" };
  const combined = `${res.stdout}\n${res.stderr}`;
  const failing = new Set();
  for (const line of combined.split("\n")) {
    const m = line.match(/(?:✖|not ok \d+ -)\s+(.+)/);
    if (m) {
      const label = m[1].trim();
      if (label && label !== "failing tests:") failing.add(label);
    }
  }
  const failingList = [...failing];
  return {
    failed: true,
    timedOut: false,
    tests: failingList.length > 0 ? failingList : [`[exit ${res.code}]`],
    output: combined.slice(0, 400),
  };
}

async function checkSingleTestClean(workerDir, testFile, workerEnv, dbTests, opts, activeChildren) {
  const started = Date.now();
  const runner = runnerForTestFile(testFile);
  const reportFile = join(workerDir, ".judge-clean-report.json");
  const noDbEnv = { ...workerEnv };
  delete noDbEnv.DATABASE_URL;
  delete noDbEnv.AUDIT_IMPORT_TEST_DATABASE_URL;
  delete noDbEnv.LEGACY_DATABASE_URL;

  if (runner === "vitest") {
    const useEnv = dbTests.has(testFile) ? workerEnv : noDbEnv;
    const timeoutArgs =
      !dbTests.has(testFile) && opts.testTimeoutMs ? [`--testTimeout=${opts.testTimeoutMs}`] : [];
    const r = await runVitestChunk(
      workerDir,
      [testFile],
      useEnv,
      reportFile,
      timeoutArgs,
      opts.timeoutMs ?? 120_000,
      activeChildren,
    );
    if (r.error) {
      return {
        ok: false,
        reason: r.error,
        isEnvError: r.isEnvError || isEnvironmentError(r.error),
        durationMs: Date.now() - started,
      };
    }
    const failures = r.catchingTests[testFile] ?? [];
    if (failures.length > 0) {
      const joined = failures.join("; ");
      return {
        ok: false,
        reason: joined.slice(0, 200),
        isEnvError: isEnvironmentError(joined),
        durationMs: Date.now() - started,
      };
    }
    return { ok: true, reason: null, isEnvError: false, durationMs: Date.now() - started };
  }

  if (runner === "tier0") {
    const r = await runVitestChunk(
      workerDir,
      [testFile],
      workerEnv,
      reportFile,
      ["--config", "tier0/vitest.config.ts"],
      opts.timeoutMs ?? 90_000,
      activeChildren,
    );
    if (r.error) {
      return {
        ok: false,
        reason: r.error,
        isEnvError: r.isEnvError || isEnvironmentError(r.error),
        durationMs: Date.now() - started,
      };
    }
    const failures = r.catchingTests[testFile] ?? [];
    if (failures.length > 0) {
      const joined = failures.join("; ");
      return {
        ok: false,
        reason: joined.slice(0, 200),
        isEnvError: isEnvironmentError(joined),
        durationMs: Date.now() - started,
      };
    }
    return { ok: true, reason: null, isEnvError: false, durationMs: Date.now() - started };
  }

  if (runner === "node-test") {
    const r = await runNodeTestFile(
      workerDir,
      testFile,
      workerEnv,
      opts.nodeTimeoutMs ?? 45_000,
      activeChildren,
    );
    if (r.failed) {
      const reason = r.tests.join("; ").slice(0, 200);
      return {
        ok: false,
        reason,
        isEnvError: isEnvironmentError(`${reason}\n${r.output}`),
        durationMs: Date.now() - started,
      };
    }
    return { ok: true, reason: null, isEnvError: false, durationMs: Date.now() - started };
  }

  return { ok: false, reason: `unsupported runner: ${runner}`, isEnvError: true, durationMs: 0 };
}

async function checkTestsCleanBatch(
  workerDir,
  testFiles,
  workerEnv,
  dbTests,
  opts,
  activeChildren,
) {
  const results = new Map();
  if (testFiles.length === 0) return results;
  if (testFiles.length === 1) {
    const tf = testFiles[0];
    results.set(
      tf,
      await checkSingleTestClean(workerDir, tf, workerEnv, dbTests, opts, activeChildren),
    );
    return results;
  }

  const reportFile = join(workerDir, ".judge-clean-report.json");
  const noDbEnv = { ...workerEnv };
  delete noDbEnv.DATABASE_URL;
  delete noDbEnv.AUDIT_IMPORT_TEST_DATABASE_URL;
  delete noDbEnv.LEGACY_DATABASE_URL;

  const nonDbVitest = [];
  const dbVitest = [];
  const tier0Files = [];
  const nodeFiles = [];
  for (const tf of testFiles) {
    const r = runnerForTestFile(tf);
    if (r === "vitest") {
      if (dbTests.has(tf)) dbVitest.push(tf);
      else nonDbVitest.push(tf);
    } else if (r === "tier0") {
      tier0Files.push(tf);
    } else if (r === "node-test") {
      nodeFiles.push(tf);
    } else {
      results.set(tf, {
        ok: false,
        reason: `unsupported runner: ${r}`,
        isEnvError: true,
        durationMs: 0,
      });
    }
  }

  const recordVitestBatch = (files, r, started) => {
    const dur = Date.now() - started;
    if (r.error) {
      for (const tf of files) {
        results.set(tf, {
          ok: false,
          reason: r.error,
          isEnvError: r.isEnvError || isEnvironmentError(r.error),
          durationMs: dur,
        });
      }
      return;
    }
    for (const tf of files) {
      const fails = r.catchingTests[tf] ?? [];
      if (fails.length > 0) {
        const joined = fails.join("; ");
        results.set(tf, {
          ok: false,
          reason: joined.slice(0, 200),
          isEnvError: isEnvironmentError(joined),
          durationMs: dur,
        });
      } else if (r.passedFiles.has(tf)) {
        results.set(tf, { ok: true, reason: null, isEnvError: false, durationMs: dur });
      } else {
        results.set(tf, {
          ok: false,
          reason: "missing-from-clean-report",
          isEnvError: true,
          durationMs: dur,
        });
      }
    }
  };

  const chunkSize = opts.chunkSize ?? 60;
  if (nonDbVitest.length > 0) {
    const timeoutArgs = opts.testTimeoutMs ? [`--testTimeout=${opts.testTimeoutMs}`] : [];
    for (let i = 0; i < nonDbVitest.length; i += chunkSize) {
      const chunk = nonDbVitest.slice(i, i + chunkSize);
      const started = Date.now();
      const parallelArgs =
        chunk.length >= 4
          ? ["--fileParallelism", "--maxWorkers=3", ...timeoutArgs]
          : [...timeoutArgs];
      const r = await runVitestChunk(
        workerDir,
        chunk,
        noDbEnv,
        reportFile,
        parallelArgs,
        opts.timeoutMs ?? 120_000,
        activeChildren,
      );
      recordVitestBatch(chunk, r, started);
    }
  }

  const dbChunkSize = opts.dbChunkSize ?? Math.min(chunkSize, 15);
  if (dbVitest.length > 0) {
    for (let i = 0; i < dbVitest.length; i += dbChunkSize) {
      const chunk = dbVitest.slice(i, i + dbChunkSize);
      const started = Date.now();
      const r = await runVitestChunk(
        workerDir,
        chunk,
        workerEnv,
        reportFile,
        [],
        opts.timeoutMs ?? 180_000,
        activeChildren,
      );
      recordVitestBatch(chunk, r, started);
    }
  }

  if (tier0Files.length > 0) {
    const started = Date.now();
    const r = await runVitestChunk(
      workerDir,
      tier0Files,
      workerEnv,
      reportFile,
      ["--config", "tier0/vitest.config.ts"],
      opts.timeoutMs ?? 90_000,
      activeChildren,
    );
    recordVitestBatch(tier0Files, r, started);
  }

  for (const tf of nodeFiles) {
    results.set(
      tf,
      await checkSingleTestClean(workerDir, tf, workerEnv, dbTests, opts, activeChildren),
    );
  }

  return results;
}

async function evaluateSpecimenInWorker(
  repoRoot,
  workerDir,
  specimen,
  candidateFiles,
  playwrightCandidates,
  droppedCandidatesCount,
  workerEnv,
  dbTests,
  cleanControlCache,
  activeChildren,
  opts,
) {
  const started = Date.now();
  const targetRequired = specimen.sensitivity === "sensitive" ? 2 : 1;
  const targetStop = opts.stopAfterCatch
    ? specimen.sensitivity === "sensitive"
      ? Math.max(2, opts.stopAfterCatch)
      : opts.stopAfterCatch
    : 0;

  if (candidateFiles.length === 0) {
    return {
      id: specimen.id,
      kind: specimen.kind,
      sensitivity: specimen.sensitivity,
      files: specimen.files,
      description: specimen.description,
      status: "uncaught",
      reason: "no-candidate-tests",
      candidateFiles: 0,
      droppedCandidatesCount,
      unrunPlaywrightCandidates: playwrightCandidates,
      catchingFiles: [],
      catchingTests: {},
      falseCatches: {},
      skippedDbFiles: [],
      durationMs: Date.now() - started,
    };
  }

  const rawCatchingTests = {};
  const rawTimeoutOnly = new Set();
  const falseCatches = {};
  const verifiedCatchingTests = {};
  const verifiedPendingClean = new Set();
  const skippedDbFiles = [];
  let error = null;
  let workerEnvError = null;
  let appliedCleanly = false;

  const verifyPendingCatchersClean = async () => {
    const toVerify = Object.keys(rawCatchingTests).filter(
      (f) => !(f in verifiedCatchingTests) && !(f in falseCatches),
    );
    if (toVerify.length === 0) return;

    const uncached = toVerify.filter((f) => !cleanControlCache.has(f));
    if (uncached.length > 0) {
      restoreWorkerFiles(repoRoot, workerDir, specimen.files);
      const checked = await checkTestsCleanBatch(
        workerDir,
        uncached,
        workerEnv,
        dbTests,
        opts,
        activeChildren,
      );
      for (const [tf, cleanRes] of checked.entries()) {
        cleanControlCache.set(tf, cleanRes);
      }
    }

    for (const tf of toVerify) {
      const cleanRes = cleanControlCache.get(tf);
      if (!cleanRes || !cleanRes.ok) {
        falseCatches[tf] = {
          mutatedFailure: rawCatchingTests[tf],
          cleanFailure: cleanRes?.reason ?? "failed on unmutated code",
          isEnvError: Boolean(cleanRes?.isEnvError),
        };
        if (cleanRes?.isEnvError && !workerEnvError) {
          workerEnvError = `clean control failed in worker (${tf}): ${cleanRes.reason}`;
        }
      } else {
        const fails = rawCatchingTests[tf];
        const timeoutOnly =
          rawTimeoutOnly.has(tf) || (fails.length === 1 && fails[0] === "[timeout]");
        if (timeoutOnly) {
          verifiedPendingClean.add(tf);
        } else {
          verifiedCatchingTests[tf] = fails;
        }
      }
    }
  };

  const reapplyForContinuation = () => {
    const reapplied = applySpecimenInDir(repoRoot, workerDir, specimen);
    if (!reapplied.ok) {
      error = reapplied.reason;
      return false;
    }
    return true;
  };

  try {
    const applied = applySpecimenInDir(repoRoot, workerDir, specimen);
    if (!applied.ok) {
      restoreWorkerFiles(repoRoot, workerDir, specimen.files);
      return {
        id: specimen.id,
        kind: specimen.kind,
        sensitivity: specimen.sensitivity,
        files: specimen.files,
        description: specimen.description,
        status: "unapplicable",
        reason: applied.reason,
        candidateFiles: candidateFiles.length,
        droppedCandidatesCount,
        unrunPlaywrightCandidates: playwrightCandidates,
        catchingFiles: [],
        catchingTests: {},
        falseCatches: {},
        skippedDbFiles: [],
        durationMs: Date.now() - started,
      };
    }
    appliedCleanly = true;

    const filterKnownBroken = (list) => {
      const kept = [];
      for (const f of list) {
        const cached = cleanControlCache.get(f);
        if (cached && !cached.ok) {
          falseCatches[f] = {
            mutatedFailure: ["[skipped-known-clean-failure]"],
            cleanFailure: cached.reason,
            isEnvError: cached.isEnvError,
          };
          if (cached.isEnvError && !workerEnvError) {
            workerEnvError = `clean control failed in worker (${f}): ${cached.reason}`;
          }
          continue;
        }
        kept.push(f);
      }
      return kept;
    };

    const vitestFiles = filterKnownBroken(
      candidateFiles.filter((f) => runnerForTestFile(f) === "vitest"),
    );
    const nonDbVitest = vitestFiles.filter((f) => !dbTests.has(f));
    const dbVitest = vitestFiles.filter((f) => dbTests.has(f));
    const tier0Files = filterKnownBroken(
      candidateFiles.filter((f) => runnerForTestFile(f) === "tier0"),
    );
    const nodeFiles = filterKnownBroken(
      candidateFiles.filter((f) => runnerForTestFile(f) === "node-test"),
    );

    const chunkSize = opts.chunkSize ?? 60;
    const dbChunkSize = opts.dbChunkSize ?? Math.min(chunkSize, 15);
    const reportFile = join(workerDir, ".judge-vitest-report.json");
    const noDbEnv = { ...workerEnv };
    delete noDbEnv.DATABASE_URL;
    delete noDbEnv.AUDIT_IMPORT_TEST_DATABASE_URL;
    delete noDbEnv.LEGACY_DATABASE_URL;

    const reachedStop = async () => {
      if (!targetStop) return false;
      if (Object.keys(rawCatchingTests).length < targetStop) return false;
      const hadUncached = Object.keys(rawCatchingTests).some(
        (f) => !(f in verifiedCatchingTests) && !(f in falseCatches) && !cleanControlCache.has(f),
      );
      await verifyPendingCatchersClean();
      if (Object.keys(verifiedCatchingTests).length >= targetStop) return true;
      if (hadUncached && !reapplyForContinuation()) return true;
      return false;
    };

    const nextChunks = (list, size = chunkSize) => {
      if (list.length === 0) return [];
      if (!targetStop || list.length <= 16) {
        const out = [];
        for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
        return out;
      }
      const firstSize = Math.min(size, 16);
      const out = [list.slice(0, firstSize)];
      for (let i = firstSize; i < list.length; i += size) {
        out.push(list.slice(i, i + size));
      }
      return out;
    };

    const nonDbTimeoutArgs = opts.testTimeoutMs ? [`--testTimeout=${opts.testTimeoutMs}`] : [];
    for (const chunk of nextChunks(nonDbVitest)) {
      if (workerEnvError || error) break;
      if (await reachedStop()) break;
      const parallelArgs =
        chunk.length >= 4
          ? ["--fileParallelism", "--maxWorkers=3", ...nonDbTimeoutArgs]
          : [...nonDbTimeoutArgs];
      const r = await runVitestChunk(
        workerDir,
        chunk,
        noDbEnv,
        reportFile,
        parallelArgs,
        opts.timeoutMs ?? 120_000,
        activeChildren,
      );
      Object.assign(rawCatchingTests, r.catchingTests);
      for (const tf of r.timeoutOnlyFiles ?? []) rawTimeoutOnly.add(tf);
      if (r.error && !error) {
        error = r.error;
        if (r.isEnvError && !workerEnvError) workerEnvError = r.error;
      }
    }

    if (dbVitest.length > 0 && !workerEnvError && !error && !(await reachedStop())) {
      if (!workerEnv.DATABASE_URL) {
        skippedDbFiles.push(...dbVitest);
      } else {
        for (const chunk of nextChunks(dbVitest, dbChunkSize)) {
          if (workerEnvError || error) break;
          if (await reachedStop()) break;
          const r = await runVitestChunk(
            workerDir,
            chunk,
            workerEnv,
            reportFile,
            [],
            opts.timeoutMs ?? 180_000,
            activeChildren,
          );
          Object.assign(rawCatchingTests, r.catchingTests);
          for (const tf of r.timeoutOnlyFiles ?? []) rawTimeoutOnly.add(tf);
          if (r.error && !error) {
            error = r.error;
            if (r.isEnvError && !workerEnvError) workerEnvError = r.error;
          }
        }
      }
    }

    if (tier0Files.length > 0 && !workerEnvError && !error && !(await reachedStop())) {
      const r = await runVitestChunk(
        workerDir,
        tier0Files,
        workerEnv,
        reportFile,
        ["--config", "tier0/vitest.config.ts"],
        opts.timeoutMs ?? 90_000,
        activeChildren,
      );
      Object.assign(rawCatchingTests, r.catchingTests);
      for (const tf of r.timeoutOnlyFiles ?? []) rawTimeoutOnly.add(tf);
      if (r.error && !error) {
        error = r.error;
        if (r.isEnvError && !workerEnvError) workerEnvError = r.error;
      }
    }

    for (const nf of nodeFiles) {
      if (workerEnvError || error) break;
      if (await reachedStop()) break;
      const r = await runNodeTestFile(
        workerDir,
        nf,
        workerEnv,
        opts.nodeTimeoutMs ?? 45_000,
        activeChildren,
      );
      if (r.failed) {
        rawCatchingTests[nf] = r.tests;
        if (r.timedOut) rawTimeoutOnly.add(nf);
      }
    }

    await verifyPendingCatchersClean();

    if (verifiedPendingClean.size > 0 && !workerEnvError && !error) {
      if (reapplyForContinuation()) {
        for (const tf of verifiedPendingClean) {
          const retry = await checkSingleTestClean(
            workerDir,
            tf,
            workerEnv,
            dbTests,
            opts,
            activeChildren,
          );
          if (!retry.ok) {
            verifiedCatchingTests[tf] = rawCatchingTests[tf];
          } else {
            falseCatches[tf] = {
              mutatedFailure: rawCatchingTests[tf],
              cleanFailure: "non-deterministic timeout (passed on mutated retry)",
              isEnvError: false,
            };
          }
        }
      }
    }
  } finally {
    if (appliedCleanly) {
      restoreWorkerFiles(repoRoot, workerDir, specimen.files);
    }
  }

  const catchingFiles = Object.keys(verifiedCatchingTests).sort();
  const dbMissingBlocking =
    skippedDbFiles.length > 0 && !opts.allowNoDb && catchingFiles.length < targetRequired;
  const truncatedBlocking = droppedCandidatesCount > 0 && catchingFiles.length < targetRequired;

  let status;
  let reason = error ?? undefined;
  if (workerEnvError) {
    status = "error";
    reason = workerEnvError;
  } else if (error) {
    status = "error";
  } else if (dbMissingBlocking) {
    status = "error";
    reason = `db-required-without-db-template (${skippedDbFiles.length} DB candidate files skipped)`;
  } else if (truncatedBlocking) {
    status = "error";
    reason = `candidates-truncated-without-catch (${droppedCandidatesCount} candidates dropped)`;
  } else if (catchingFiles.length > 0) {
    status = "caught";
  } else {
    status = "uncaught";
  }

  return {
    id: specimen.id,
    kind: specimen.kind,
    sensitivity: specimen.sensitivity,
    files: specimen.files,
    description: specimen.description,
    status,
    reason,
    candidateFiles: candidateFiles.length,
    droppedCandidatesCount,
    unrunPlaywrightCandidates: playwrightCandidates,
    catchingFiles,
    catchingTests: verifiedCatchingTests,
    falseCatches,
    skippedDbFiles,
    durationMs: Date.now() - started,
  };
}

export async function runJudge(repoRoot, catalog, opts = {}) {
  const workers = Math.max(1, opts.workers ?? 6);
  const workParent = opts.workDir ? resolve(opts.workDir) : dirname(repoRoot);
  const dbTemplate = opts.dbTemplate ?? process.env.JUDGE_DB_TEMPLATE ?? "";
  const allowedTests = opts.allowedTests ? new Set(opts.allowedTests) : null;
  const excludedTests = opts.excludedTests ? new Set(opts.excludedTests) : null;
  const maxCandidates = opts.maxCandidates ?? 0;
  const priorityBySpecimen = opts.priorityBySpecimen ?? new Map();

  ensureGeneratedAssets(repoRoot);
  const graph = buildDependencyGraph(repoRoot);
  const allSpecimens = catalog?.specimens ?? [];
  const duplicateCatalogIds = findDuplicateIds(allSpecimens);
  const catalogIdSet = new Set(allSpecimens.map((s) => s.id));
  const missingRequestedIds = opts.onlyIds
    ? [...opts.onlyIds].filter((id) => !catalogIdSet.has(id)).sort()
    : [];
  const specimens = opts.onlyIds
    ? allSpecimens.filter((s) => opts.onlyIds.has(s.id))
    : allSpecimens;

  const activeChildren = new Set();
  mkdirSync(workParent, { recursive: true });
  const runWorkDir = mkdtempSync(join(workParent, `.judge-workers-${process.pid}-`));
  const workerDirs = [];
  const killChildrenAndCleanup = () => {
    for (const child of activeChildren) {
      killChildTree(child);
    }
    activeChildren.clear();
    try {
      rmSync(runWorkDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  };
  const onSigint = () => {
    killChildrenAndCleanup();
    process.exit(130);
  };
  const onSigterm = () => {
    killChildrenAndCleanup();
    process.exit(143);
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const actualWorkers = Math.min(workers, Math.max(1, specimens.length));
    for (let i = 0; i < actualWorkers; i += 1) {
      const dir = join(runWorkDir, `w${i + 1}`);
      createHardlinkWorker(repoRoot, dir);
      workerDirs.push(dir);
    }

    const cleanControlCache = new Map();
    const executedTests = new Set();
    const results = new Array(specimens.length);
    let nextIdx = 0;
    let doneCount = 0;

    const isEligibleRunnable = (f) =>
      existsSync(join(repoRoot, f)) &&
      !graph.playwrightSet.has(f) &&
      !isBrowserTestFile(repoRoot, f) &&
      graph.runnableSet.has(f);

    const workerLoop = async (workerSlot) => {
      const dir = workerDirs[workerSlot];
      const workerEnv = { ...process.env };
      delete workerEnv.NODE_TEST_CONTEXT;
      delete workerEnv.NODE_TEST_WORKER_ID;
      delete workerEnv.VITEST;
      delete workerEnv.VITEST_WORKER_ID;
      delete workerEnv.VITEST_POOL_ID;
      if (dbTemplate) {
        const dbUrl = dbTemplate.replaceAll("{n}", String(workerSlot + 1));
        workerEnv.DATABASE_URL = dbUrl;
        workerEnv.AUDIT_IMPORT_TEST_DATABASE_URL = dbUrl;
      } else {
        delete workerEnv.DATABASE_URL;
        delete workerEnv.AUDIT_IMPORT_TEST_DATABASE_URL;
        delete workerEnv.LEGACY_DATABASE_URL;
      }

      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= specimens.length) break;
        const specimen = specimens[idx];
        const allCands = opts.candidatesForSpecimen
          ? { runnable: opts.candidatesForSpecimen(specimen, graph), playwright: [] }
          : graph.productToAllCandidates(specimen.files);
        const rawCommit = (specimen.commitTests ?? []).filter((f) => existsSync(join(repoRoot, f)));
        const rawBaseline = (priorityBySpecimen.get(specimen.id) ?? []).filter((f) =>
          existsSync(join(repoRoot, f)),
        );
        const commitExisting = rawCommit.filter(isEligibleRunnable);
        const baselinePriority = rawBaseline.filter(isEligibleRunnable);
        const playwrightSetForSpec = new Set(allCands.playwright);
        for (const f of [...rawCommit, ...rawBaseline, ...allCands.runnable]) {
          if (graph.playwrightSet.has(f) || isBrowserTestFile(repoRoot, f)) {
            playwrightSetForSpec.add(f);
          }
        }
        let candidates = [
          ...new Set([...baselinePriority, ...commitExisting, ...allCands.runnable]),
        ].filter(isEligibleRunnable);
        if (allowedTests) {
          candidates = candidates.filter((f) => allowedTests.has(f));
        }
        if (excludedTests) {
          candidates = candidates.filter((f) => !excludedTests.has(f));
        }

        const priority = new Set([...baselinePriority, ...commitExisting]);
        for (const f of specimen.files) {
          for (const caller of graph.reverseDeps.get(f) ?? []) {
            if (isEligibleRunnable(caller)) priority.add(caller);
          }
        }
        const score = (c) => {
          if (baselinePriority.includes(c)) return 0;
          if (commitExisting.includes(c)) return 1;
          if (priority.has(c)) return 2;
          return 3;
        };
        candidates = [...candidates].sort((a, b) => score(a) - score(b) || a.localeCompare(b));

        let droppedCandidatesCount = 0;
        if (maxCandidates > 0 && candidates.length > maxCandidates) {
          droppedCandidatesCount = candidates.length - maxCandidates;
          candidates = candidates.slice(0, maxCandidates);
        }

        results[idx] = await evaluateSpecimenInWorker(
          repoRoot,
          dir,
          specimen,
          candidates,
          [...playwrightSetForSpec].sort(),
          droppedCandidatesCount,
          workerEnv,
          graph.dbTests,
          cleanControlCache,
          activeChildren,
          opts,
        );
        if (results[idx].status !== "unapplicable") {
          for (const c of candidates) executedTests.add(c);
        }
        doneCount += 1;
        if (opts.onProgress && (doneCount % 10 === 0 || doneCount === specimens.length)) {
          opts.onProgress(doneCount, specimens.length, results[idx]);
        }
      }
    };

    await Promise.all(workerDirs.map((_, slot) => workerLoop(slot)));
    const caught = results.filter((r) => r.status === "caught").length;
    const uncaught = results.filter((r) => r.status === "uncaught").length;
    const errors = results.filter((r) => r.status === "error").length;
    const unapplicable = results.filter((r) => r.status === "unapplicable").length;
    const skippedDbSpecimens = results.filter((r) => (r.skippedDbFiles?.length ?? 0) > 0).length;
    const truncatedSpecimens = results.filter((r) => (r.droppedCandidatesCount ?? 0) > 0).length;

    const cleanControlFailures = [...cleanControlCache.entries()]
      .filter(([, v]) => !v.ok)
      .map(([file, v]) => ({ file, reason: v.reason, isEnvError: v.isEnvError }))
      .sort((a, b) => a.file.localeCompare(b.file));

    const incompleteReasons = [];
    if (results.length === 0) incompleteReasons.push("zero-specimens-evaluated");
    if (missingRequestedIds.length > 0) {
      incompleteReasons.push(`missing-requested-ids:${missingRequestedIds.length}`);
    }
    if (duplicateCatalogIds.length > 0) {
      incompleteReasons.push(`duplicate-catalog-ids:${duplicateCatalogIds.length}`);
    }
    if (errors > 0) incompleteReasons.push(`specimen-errors:${errors}`);
    if (unapplicable > 0) incompleteReasons.push(`unapplicable-specimens:${unapplicable}`);
    if (cleanControlFailures.some((f) => f.isEnvError)) {
      incompleteReasons.push("worker-environment-error");
    }
    const complete = incompleteReasons.length === 0;

    return {
      head: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim(),
      finishedAt: new Date().toISOString(),
      complete,
      incompleteReasons,
      executedTests: [...executedTests].sort(),
      summary: {
        total: results.length,
        caught,
        uncaught,
        errors,
        unapplicable,
        skippedDbSpecimens,
        truncatedSpecimens,
        cleanControlBrokenTests: cleanControlFailures.length,
      },
      omissions: {
        playwrightNotExecuted: true,
        playwrightSpecFiles: graph.playwrightTests.length,
        dbTemplateProvided: Boolean(dbTemplate),
        allowNoDb: Boolean(opts.allowNoDb),
        maxCandidates,
        stopAfterCatch: opts.stopAfterCatch ?? 0,
        missingRequestedIds,
        duplicateCatalogIds,
        cleanControlFailures,
      },
      results,
    };
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    killChildrenAndCleanup();
  }
}

export function verifyResults(baseline, current) {
  const baselineResults = baseline?.results ?? [];
  const currentResults = current?.results ?? [];
  const baselineDuplicateIds = findDuplicateIds(baselineResults);
  const currentDuplicateIds = findDuplicateIds(currentResults);
  const currentById = new Map(currentResults.map((r) => [r.id, r]));
  const regressions = [];
  const incompleteReasons = [];

  for (const id of baselineDuplicateIds) {
    incompleteReasons.push(`DUPLICATE_BASELINE_SPECIMEN_ID:${id}`);
    regressions.push({
      id,
      kind: "baseline",
      sensitivity: "standard",
      files: [],
      rule: "DUPLICATE_SPECIMEN_ID",
      beforeFiles: [],
      afterFiles: [],
      description: `Duplicate specimen ID in baseline results: ${id}`,
    });
  }
  for (const id of currentDuplicateIds) {
    incompleteReasons.push(`DUPLICATE_CURRENT_SPECIMEN_ID:${id}`);
    regressions.push({
      id,
      kind: "current",
      sensitivity: "standard",
      files: [],
      rule: "DUPLICATE_SPECIMEN_ID",
      beforeFiles: [],
      afterFiles: [],
      description: `Duplicate specimen ID in current results: ${id}`,
    });
  }

  const baselineCaught = baselineResults.filter((r) => r.status === "caught").length;
  const baselineErrors = baselineResults.filter((r) => r.status === "error").length;
  const currentErrors = currentResults.filter((r) => r.status === "error").length;
  const currentUnapplicable = currentResults.filter((r) => r.status === "unapplicable").length;

  if (baselineCaught === 0) {
    incompleteReasons.push("EMPTY_BASELINE_CATCHES");
    regressions.push({
      id: "*",
      kind: "baseline",
      sensitivity: "standard",
      files: [],
      rule: "EMPTY_BASELINE_CATCHES",
      beforeFiles: [],
      afterFiles: [],
      description: "Baseline contains zero caught specimens; refusing to pass an empty check.",
    });
  }
  if (baseline?.complete === false || baselineErrors > 0) {
    incompleteReasons.push("INCOMPLETE_BASELINE");
    regressions.push({
      id: "*",
      kind: "baseline",
      sensitivity: "standard",
      files: [],
      rule: "INCOMPLETE_BASELINE",
      beforeFiles: [],
      afterFiles: [],
      description: `Baseline run was incomplete (errors=${baselineErrors}, reasons=${(baseline?.incompleteReasons ?? []).join(",") || "unknown"}).`,
    });
  }
  if (current?.complete === false || currentErrors > 0 || currentUnapplicable > 0) {
    incompleteReasons.push("INCOMPLETE_CURRENT");
    regressions.push({
      id: "*",
      kind: "current",
      sensitivity: "standard",
      files: [],
      rule: "INCOMPLETE_CURRENT",
      beforeFiles: [],
      afterFiles: [],
      description: `Current run was incomplete (errors=${currentErrors}, unapplicable=${currentUnapplicable}, reasons=${(current?.incompleteReasons ?? []).join(",") || "unknown"}).`,
    });
  }

  for (const base of baselineResults) {
    if (base.status !== "caught") continue;
    const cur = currentById.get(base.id);
    if (!cur) {
      regressions.push({
        id: base.id,
        kind: base.kind,
        sensitivity: base.sensitivity,
        files: base.files,
        rule: "MISSING_SPECIMEN",
        beforeFiles: base.catchingFiles,
        afterFiles: [],
        description: base.description,
      });
      continue;
    }
    if (cur.status === "error") {
      regressions.push({
        id: base.id,
        kind: base.kind,
        sensitivity: base.sensitivity,
        files: base.files,
        rule: "SPECIMEN_ERROR",
        beforeFiles: base.catchingFiles,
        afterFiles: cur.catchingFiles ?? [],
        reason: cur.reason,
        description: base.description,
      });
      continue;
    }
    if (cur.status === "unapplicable") {
      regressions.push({
        id: base.id,
        kind: base.kind,
        sensitivity: base.sensitivity,
        files: base.files,
        rule: "SPECIMEN_UNAPPLICABLE",
        beforeFiles: base.catchingFiles,
        afterFiles: [],
        reason: cur.reason,
        description: base.description,
      });
      continue;
    }
    if (cur.status !== "caught" || (cur.catchingFiles?.length ?? 0) === 0) {
      regressions.push({
        id: base.id,
        kind: base.kind,
        sensitivity: base.sensitivity,
        files: base.files,
        rule: "LOST_CATCH",
        beforeFiles: base.catchingFiles,
        afterFiles: cur.catchingFiles ?? [],
        description: base.description,
      });
      continue;
    }
    if (base.sensitivity === "sensitive") {
      const baseFilesCount = base.catchingFiles.length;
      const curFilesCount = cur.catchingFiles.length;
      const baseTestsCount = Object.values(base.catchingTests ?? {}).reduce(
        (a, b) => a + b.length,
        0,
      );
      const curTestsCount = Object.values(cur.catchingTests ?? {}).reduce(
        (a, b) => a + b.length,
        0,
      );
      if (baseFilesCount >= 2 && curFilesCount < 2) {
        regressions.push({
          id: base.id,
          kind: base.kind,
          sensitivity: base.sensitivity,
          files: base.files,
          rule: "SENSITIVE_NEEDS_TWO_INDEPENDENT_CATCHES",
          beforeFiles: base.catchingFiles,
          afterFiles: cur.catchingFiles,
          description: base.description,
        });
      } else if (baseFilesCount === 1 && baseTestsCount >= 2 && curTestsCount < 2) {
        regressions.push({
          id: base.id,
          kind: base.kind,
          sensitivity: base.sensitivity,
          files: base.files,
          rule: "SENSITIVE_NEEDS_TWO_INDEPENDENT_CATCHES",
          beforeFiles: base.catchingFiles,
          afterFiles: cur.catchingFiles,
          description: base.description,
        });
      }
    }
  }

  return {
    ok: regressions.length === 0,
    baselineCaught,
    currentCaught: currentResults.filter((r) => r.status === "caught").length,
    incompleteReasons,
    regressions,
  };
}

export function analyzeRedundancy(
  repoRoot,
  areaTestFiles,
  judgeOutput,
  lockedFiles = new Set(),
  opts = {},
) {
  const areaSet = new Set(areaTestFiles);
  const lineCounts = new Map();
  for (const f of areaTestFiles) {
    lineCounts.set(
      f,
      existsSync(join(repoRoot, f))
        ? readFileSync(join(repoRoot, f), "utf8").split("\n").length
        : 0,
    );
  }

  const caughtSpecimens = judgeOutput.results.filter((r) => r.status === "caught");
  const killsByFile = new Map();
  for (const f of areaTestFiles) killsByFile.set(f, new Set());

  for (const spec of caughtSpecimens) {
    for (const f of spec.catchingFiles) {
      if (areaSet.has(f)) killsByFile.get(f).add(spec.id);
    }
  }

  const requiredCoverage = (spec) =>
    spec.sensitivity === "sensitive" && spec.catchingFiles.length >= 2 ? 2 : 1;

  const browserProtected = new Set(areaTestFiles.filter((f) => isBrowserTestFile(repoRoot, f)));
  const executedSet = Array.isArray(judgeOutput?.executedTests)
    ? new Set(judgeOutput.executedTests)
    : null;
  const evaluatedFiles = new Set(
    (judgeOutput?.results ?? []).flatMap((r) =>
      r.status === "unapplicable" ? [] : (r.files ?? []),
    ),
  );
  const unmutatedNonAstProtected = new Set();
  if (opts.graph) {
    for (const f of areaTestFiles) {
      if (browserProtected.has(f)) continue;
      const nonAstDeps = opts.graph
        .testToProducts([f])
        .filter((p) => isNonAstProductFile(p) && !evaluatedFiles.has(p));
      if (nonAstDeps.length > 0) unmutatedNonAstProtected.add(f);
    }
  }
  const unexercisedProtected = new Set();
  if (executedSet) {
    for (const f of areaTestFiles) {
      if (browserProtected.has(f)) continue;
      if (!executedSet.has(f)) unexercisedProtected.add(f);
    }
  }

  const kept = new Set(
    areaTestFiles.filter(
      (f) =>
        lockedFiles.has(f) ||
        browserProtected.has(f) ||
        unexercisedProtected.has(f) ||
        unmutatedNonAstProtected.has(f),
    ),
  );
  const coverCount = new Map();
  for (const spec of caughtSpecimens) {
    let count = 0;
    for (const f of spec.catchingFiles) {
      if (!areaSet.has(f) || kept.has(f)) count += 1;
    }
    coverCount.set(spec.id, count);
  }

  const uncovered = () =>
    caughtSpecimens.filter((spec) => (coverCount.get(spec.id) ?? 0) < requiredCoverage(spec));

  while (true) {
    const remaining = uncovered();
    if (remaining.length === 0) break;
    const remainingIds = new Set(remaining.map((s) => s.id));
    let bestFile = null;
    let bestScore = -1;
    for (const f of areaTestFiles) {
      if (kept.has(f)) continue;
      let gain = 0;
      for (const id of killsByFile.get(f)) {
        if (remainingIds.has(id)) gain += 1;
      }
      if (gain === 0) continue;
      const lines = Math.max(1, lineCounts.get(f) ?? 1);
      const score = gain / lines;
      if (score > bestScore) {
        bestScore = score;
        bestFile = f;
      }
    }
    if (!bestFile) break;
    kept.add(bestFile);
    for (const id of killsByFile.get(bestFile)) {
      coverCount.set(id, (coverCount.get(id) ?? 0) + 1);
    }
  }

  const zeroCatch = [];
  const strictlyRedundant = [];
  const keptDetails = [];
  const notExecutedByJudge = [];

  for (const f of areaTestFiles) {
    const lines = lineCounts.get(f) ?? 0;
    const kills = [...(killsByFile.get(f) ?? [])];
    if (browserProtected.has(f)) {
      notExecutedByJudge.push({ file: f, lines, reason: "browser-test-not-executed-by-judge" });
      continue;
    }
    if (unexercisedProtected.has(f)) {
      notExecutedByJudge.push({
        file: f,
        lines,
        reason: unmutatedNonAstProtected.has(f)
          ? "non-ast-product-not-mutated"
          : "not-executed-by-judge",
      });
      continue;
    }
    if (unmutatedNonAstProtected.has(f) && kills.length === 0) {
      notExecutedByJudge.push({ file: f, lines, reason: "non-ast-product-not-mutated" });
      continue;
    }
    if (lockedFiles.has(f)) {
      keptDetails.push({ file: f, lines, catches: kills.length, reason: "locked-by-open-pr" });
      continue;
    }
    if (kills.length === 0) {
      zeroCatch.push({ file: f, lines, catches: 0 });
    } else if (!kept.has(f)) {
      strictlyRedundant.push({
        file: f,
        lines,
        catches: kills.length,
        sampleSpecimens: kills.slice(0, 5),
      });
    } else {
      const uniqueSpecimens = [];
      for (const id of kills) {
        const spec = caughtSpecimens.find((s) => s.id === id);
        if (!spec) continue;
        if ((coverCount.get(id) ?? 0) - 1 < requiredCoverage(spec)) {
          uniqueSpecimens.push({ id, description: spec.description });
        }
      }
      keptDetails.push({
        file: f,
        lines,
        catches: kills.length,
        uniqueCount: uniqueSpecimens.length,
        uniqueSpecimens: uniqueSpecimens.slice(0, 10),
        ...(unmutatedNonAstProtected.has(f) ? { reason: "covers-non-ast-product" } : {}),
      });
    }
  }

  return {
    totalAreaFiles: areaTestFiles.length,
    totalAreaLines: [...lineCounts.values()].reduce((a, b) => a + b, 0),
    caughtSpecimens: caughtSpecimens.length,
    zeroCatch: zeroCatch.sort((a, b) => b.lines - a.lines),
    strictlyRedundant: strictlyRedundant.sort((a, b) => b.lines - a.lines),
    kept: keptDetails.sort((a, b) => (a.uniqueCount ?? 999) - (b.uniqueCount ?? 999)),
    notExecutedByJudge,
    reducibleLinesZeroPlusRedundant:
      zeroCatch.reduce((a, b) => a + b.lines, 0) +
      strictlyRedundant.reduce((a, b) => a + b.lines, 0),
  };
}

export async function runVerifyBatch(repoRoot, baseline, catalog, opts = {}) {
  const catalogSpecimens = catalog?.specimens ?? [];
  const baselineResults = baseline?.results ?? [];
  const baselineCaught = baselineResults.filter((r) => r.status === "caught");

  const duplicateCatalogIds = findDuplicateIds(catalogSpecimens);
  const duplicateBaselineIds = findDuplicateIds(baselineResults);
  if (duplicateCatalogIds.length > 0 || duplicateBaselineIds.length > 0) {
    const regressions = [
      ...duplicateBaselineIds.map((id) => ({
        id,
        kind: "baseline",
        sensitivity: "standard",
        files: [],
        rule: "DUPLICATE_SPECIMEN_ID",
        beforeFiles: [],
        afterFiles: [],
        description: `Duplicate specimen ID in baseline results: ${id}`,
      })),
      ...duplicateCatalogIds.map((id) => ({
        id,
        kind: "catalog",
        sensitivity: "standard",
        files: [],
        rule: "DUPLICATE_SPECIMEN_ID",
        beforeFiles: [],
        afterFiles: [],
        description: `Duplicate specimen ID in catalog: ${id}`,
      })),
    ];
    return {
      ok: false,
      affectedRerun: 0,
      baselineCaught: baselineCaught.length,
      currentCaught: 0,
      incompleteReasons: [`duplicate-specimen-ids:${regressions.length}`],
      missingFromCatalog: [],
      regressions,
    };
  }

  const catalogById = new Map(catalogSpecimens.map((s) => [s.id, s]));

  const baselineHasErrors = baselineResults.some((r) => r.status === "error");
  if (baselineCaught.length === 0 || baseline?.complete === false || baselineHasErrors) {
    const verdict = verifyResults(baseline, {
      head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
      finishedAt: new Date().toISOString(),
      complete: false,
      incompleteReasons: ["invalid-baseline"],
      results: [],
    });
    return { affectedRerun: 0, missingFromCatalog: [], ...verdict };
  }

  const missingFromCatalog = baselineCaught
    .filter((r) => !catalogById.has(r.id))
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      sensitivity: r.sensitivity,
      files: r.files,
      rule: "MISSING_SPECIMEN_IN_CATALOG",
      beforeFiles: r.catchingFiles,
      afterFiles: [],
      description: `Baseline specimen ${r.id} is absent from the current catalog; rebuild the baseline on current HEAD.`,
    }));

  if (missingFromCatalog.length > 0) {
    return {
      ok: false,
      affectedRerun: 0,
      baselineCaught: baselineCaught.length,
      currentCaught: 0,
      incompleteReasons: [`missing-from-catalog:${missingFromCatalog.length}`],
      missingFromCatalog: missingFromCatalog.map((m) => m.id),
      regressions: missingFromCatalog,
    };
  }

  const baseRef = opts.baseRef ?? baseline.head;
  let changed;
  try {
    changed = new Set(
      gitLines(repoRoot, ["diff", "--no-renames", "--name-only", baseRef]).concat(
        gitLines(repoRoot, ["ls-files", "--others", "--exclude-standard"]),
      ),
    );
  } catch (err) {
    return {
      ok: false,
      affectedRerun: 0,
      baselineCaught: baselineCaught.length,
      currentCaught: 0,
      incompleteReasons: [`invalid-base-ref:${baseRef}`],
      missingFromCatalog: [],
      regressions: [
        {
          id: "*",
          kind: "baseline",
          sensitivity: "standard",
          files: [],
          rule: "INVALID_BASE_REF",
          beforeFiles: [],
          afterFiles: [],
          description: `Unable to diff against baseRef ${baseRef}: ${err.message}`,
        },
      ],
    };
  }
  const excludedSet = opts.excludedTests ? new Set(opts.excludedTests) : null;
  const allowedSet = opts.allowedTests ? new Set(opts.allowedTests) : null;
  const globalInfraChanged = [...changed].some((f) => GLOBAL_TEST_INFRA_RE.test(f));

  const affectedIds = new Set();
  if (globalInfraChanged) {
    for (const r of baselineCaught) affectedIds.add(r.id);
  } else {
    for (const r of baselineCaught) {
      if (
        r.catchingFiles.some((f) => changed.has(f) || !existsSync(join(repoRoot, f))) ||
        r.files.some((f) => changed.has(f) || !existsSync(join(repoRoot, f))) ||
        (excludedSet && r.catchingFiles.some((f) => excludedSet.has(f))) ||
        (allowedSet && r.catchingFiles.some((f) => !allowedSet.has(f)))
      ) {
        affectedIds.add(r.id);
      }
    }
    const changedHelpers = [...changed].filter((f) => SHARED_HELPER_RE.test(f));
    const deletedHelpers = changedHelpers.filter((f) => !existsSync(join(repoRoot, f)));
    if (deletedHelpers.length > 0) {
      for (const r of baselineCaught) affectedIds.add(r.id);
    } else if (changedHelpers.length > 0) {
      const graph = buildDependencyGraph(repoRoot);
      const helperUsers = new Set(graph.productToTests(changedHelpers));
      for (const r of baselineCaught) {
        if (r.catchingFiles.some((f) => helperUsers.has(f))) {
          affectedIds.add(r.id);
        }
      }
    }
  }

  const priorityBySpecimen = new Map();
  for (const r of baselineCaught) {
    priorityBySpecimen.set(r.id, r.catchingFiles);
  }

  let mergedResults = baselineResults;
  let rerunComplete = true;
  let rerunIncompleteReasons = [];
  if (affectedIds.size > 0) {
    const rerun = await runJudge(repoRoot, catalog, {
      ...opts,
      onlyIds: affectedIds,
      priorityBySpecimen,
    });
    rerunComplete = rerun.complete;
    rerunIncompleteReasons = rerun.incompleteReasons ?? [];
    const byId = new Map(rerun.results.map((r) => [r.id, r]));
    mergedResults = baselineResults.map((r) => {
      if (!affectedIds.has(r.id)) return r;
      return (
        byId.get(r.id) ?? {
          ...r,
          status: "error",
          reason: "affected-specimen-missing-from-rerun",
          catchingFiles: [],
          catchingTests: {},
        }
      );
    });
  }

  const current = {
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
    finishedAt: new Date().toISOString(),
    complete: rerunComplete,
    incompleteReasons: rerunIncompleteReasons,
    results: mergedResults,
  };
  const verdict = verifyResults(baseline, current);
  return {
    affectedRerun: affectedIds.size,
    missingFromCatalog: [],
    current,
    ...verdict,
  };
}

function readListFlag(raw) {
  const value = String(raw);
  return value.startsWith("@")
    ? readFileSync(resolve(value.slice(1)), "utf8")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
    : value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[tok.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[tok.slice(2)] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { cmd: positional[0], rest: positional.slice(1), flags };
}

function selftest() {
  let cases = 0;
  const check = (name, fn) => {
    fn();
    cases += 1;
    console.log(`ok: ${name}`);
  };

  check("classifySensitivity flags privacy, sign-in, price and deletion paths", () => {
    assert.equal(classifySensitivity(["src/privacy-history.ts"]), "sensitive");
    assert.equal(classifySensitivity(["src/sessions.ts"]), "sensitive");
    assert.equal(classifySensitivity(["src/games/deals-hub.ts"]), "sensitive");
    assert.equal(classifySensitivity(["src/jobs/retention.ts"]), "sensitive");
    assert.equal(classifySensitivity(["src/events/calendar-screen-state.ts"]), "standard");
    assert.equal(classifySensitivity(["src/agent-events/service.ts"]), "sensitive");
  });

  check("generateAstMutantsForFile generates valid non-overlapping behavioral edits", () => {
    const sample = `
export function checkAccess(member: boolean, count: number) {
  if (!member) return { status: 403 };
  if (count >= 10 && member) return { status: 429 };
  return { ok: true, next: count + 1 };
}
`;
    const edits = generateAstMutantsForFile("src/sample.ts", sample, 10);
    assert.ok(edits.length >= 3, `expected >= 3 edits, got ${edits.length}`);
    for (const e of edits) {
      assert.equal(sample.slice(e.start, e.end), e.original);
      assert.notEqual(e.original, e.replacement);
    }
  });

  check(
    "verifyResults fails closed on empty/incomplete runs, lost catches, and sensitive drops",
    () => {
      const empty = verifyResults({ results: [] }, { results: [] });
      assert.equal(empty.ok, false);
      assert.equal(empty.regressions[0].rule, "EMPTY_BASELINE_CATCHES");

      const baseline = {
        complete: true,
        results: [
          {
            id: "STD-1",
            kind: "ast-mutant",
            sensitivity: "standard",
            files: ["src/events/keys.ts"],
            status: "caught",
            catchingFiles: ["test/a.test.ts", "test/b.test.ts"],
            catchingTests: { "test/a.test.ts": ["t1"], "test/b.test.ts": ["t2"] },
          },
          {
            id: "SENS-1",
            kind: "ast-mutant",
            sensitivity: "sensitive",
            files: ["src/sessions.ts"],
            status: "caught",
            catchingFiles: ["test/s1.test.ts", "test/s2.test.ts"],
            catchingTests: { "test/s1.test.ts": ["t1"], "test/s2.test.ts": ["t2"] },
          },
        ],
      };
      const okCurrent = {
        complete: true,
        results: [
          {
            ...baseline.results[0],
            catchingFiles: ["test/b.test.ts"],
            catchingTests: { "test/b.test.ts": ["t2"] },
          },
          baseline.results[1],
        ],
      };
      assert.equal(verifyResults(baseline, okCurrent).ok, true);

      const incompleteCurrent = {
        ...okCurrent,
        complete: false,
        incompleteReasons: ["specimen-errors:1"],
      };
      assert.equal(verifyResults(baseline, incompleteCurrent).ok, false);

      const droppedStd = {
        complete: true,
        results: [
          { ...baseline.results[0], status: "uncaught", catchingFiles: [], catchingTests: {} },
          baseline.results[1],
        ],
      };
      const v1 = verifyResults(baseline, droppedStd);
      assert.equal(v1.ok, false);
      assert.equal(v1.regressions[0].rule, "LOST_CATCH");

      const droppedSensitiveSecond = {
        complete: true,
        results: [
          okCurrent.results[0],
          {
            ...baseline.results[1],
            catchingFiles: ["test/s1.test.ts"],
            catchingTests: { "test/s1.test.ts": ["t1"] },
          },
        ],
      };
      const v2 = verifyResults(baseline, droppedSensitiveSecond);
      assert.equal(v2.ok, false);
      assert.equal(v2.regressions[0].rule, "SENSITIVE_NEEDS_TWO_INDEPENDENT_CATCHES");
    },
  );

  check("analyzeRedundancy respects dual-catch rule and protects Playwright specs", () => {
    const mockJudge = {
      results: [
        {
          id: "M1",
          sensitivity: "standard",
          status: "caught",
          catchingFiles: ["test/a.test.ts", "test/b.test.ts"],
        },
        {
          id: "M2",
          sensitivity: "sensitive",
          status: "caught",
          catchingFiles: ["test/a.test.ts", "test/b.test.ts"],
        },
      ],
    };
    const analysis = analyzeRedundancy(
      DEFAULT_ROOT,
      ["test/a.test.ts", "test/b.test.ts", "e2e/sample.spec.ts"],
      mockJudge,
    );
    assert.equal(analysis.strictlyRedundant.length, 0);
    assert.equal(analysis.kept.length, 2);
    assert.equal(analysis.zeroCatch.length, 0);
    assert.equal(analysis.notExecutedByJudge.length, 1);
  });

  console.log(`test-judge selftest: ${cases} cases passed.`);
  return 0;
}

async function main() {
  const { cmd, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.selftest || cmd === "selftest") {
    process.exitCode = selftest();
    return;
  }

  if (cmd === "inventory") {
    const inv = computeInventory(DEFAULT_ROOT);
    console.log(JSON.stringify(inv, null, 2));
    return;
  }

  if (cmd === "build-specimens") {
    const maxPerFile = flags["max-per-file"] !== undefined ? Number(flags["max-per-file"]) : "auto";
    const fixLimit = flags["fix-limit"] ? Number(flags["fix-limit"]) : 100;
    const productFiles = flags.products ? String(flags.products).split(",").filter(Boolean) : null;
    const catalog = buildSpecimens(DEFAULT_ROOT, {
      maxPerFile,
      fixLimit,
      productFiles,
      includeHistorical: !flags["no-historical"],
      includeCurated: !flags["no-curated"],
    });
    if (flags.out) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(catalog, null, 2)}\n`);
    }
    console.log(JSON.stringify(catalog.summary, null, 2));
    return;
  }

  if (cmd === "run") {
    assert.ok(flags.specimens, "--specimens <path> is required");
    const catalog = JSON.parse(readFileSync(resolve(flags.specimens), "utf8"));
    const workers = flags.workers ? Number(flags.workers) : 6;
    const onlyIds = flags["only-ids"]
      ? new Set(
          String(flags["only-ids"])
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null;
    const out = await runJudge(DEFAULT_ROOT, catalog, {
      workers,
      workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
      dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
      onlyIds,
      allowedTests: flags["allowed-tests"] ? readListFlag(flags["allowed-tests"]) : undefined,
      excludedTests: flags["exclude-tests"] ? readListFlag(flags["exclude-tests"]) : undefined,
      maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 0,
      stopAfterCatch: flags["stop-after-catch"] ? Number(flags["stop-after-catch"]) : 0,
      testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 12_000,
      allowNoDb: Boolean(flags["allow-no-db"]),
      onProgress: (done, total, last) => {
        console.error(
          `[judge] ${done}/${total} ${last.id}: ${last.status} (${last.catchingFiles.length} files, ${last.durationMs}ms)`,
        );
      },
    });
    if (flags.out) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(out, null, 2)}\n`);
    }
    console.log(
      JSON.stringify(
        { complete: out.complete, incompleteReasons: out.incompleteReasons, ...out.summary },
        null,
        2,
      ),
    );
    if (!out.complete && !flags["allow-incomplete"]) process.exitCode = 1;
    return;
  }

  if (cmd === "verify") {
    assert.ok(flags.baseline && flags.current, "--baseline and --current are required");
    const baseline = JSON.parse(readFileSync(resolve(flags.baseline), "utf8"));
    const current = JSON.parse(readFileSync(resolve(flags.current), "utf8"));
    const verdict = verifyResults(baseline, current);
    console.log(JSON.stringify(verdict, null, 2));
    if (!verdict.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "verify-batch") {
    assert.ok(flags.baseline && flags.specimens, "--baseline and --specimens are required");
    const baseline = JSON.parse(readFileSync(resolve(flags.baseline), "utf8"));
    const catalog = JSON.parse(readFileSync(resolve(flags.specimens), "utf8"));
    const res = await runVerifyBatch(DEFAULT_ROOT, baseline, catalog, {
      workers: flags.workers ? Number(flags.workers) : 6,
      baseRef: flags["base-ref"] ? String(flags["base-ref"]) : baseline.head,
      workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
      dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
      allowedTests: flags["allowed-tests"] ? readListFlag(flags["allowed-tests"]) : undefined,
      excludedTests: flags["exclude-tests"] ? readListFlag(flags["exclude-tests"]) : undefined,
      maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 0,
      testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 10_000,
      stopAfterCatch: flags["stop-after-catch"] ? Number(flags["stop-after-catch"]) : 0,
      allowNoDb: Boolean(flags["allow-no-db"]),
      onProgress: (done, total, last) => {
        console.error(
          `[verify-batch] ${done}/${total} ${last.id}: ${last.status} (${last.catchingFiles.length} files)`,
        );
      },
    });
    if (flags.out && res.current) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(res.current, null, 2)}\n`);
    }
    const { current: _ignored, ...printed } = res;
    console.log(JSON.stringify(printed, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "audit-area") {
    assert.ok(flags.tests, "--tests <comma-separated-or-@file> is required");
    const areaTests = readListFlag(flags.tests);
    const locked = flags.locked
      ? new Set(
          readFileSync(resolve(flags.locked), "utf8")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : new Set();

    const graph = buildDependencyGraph(DEFAULT_ROOT);
    const productList = flags.products
      ? String(flags.products).split(",").filter(Boolean)
      : graph.testToProducts(areaTests);

    const catalog = buildSpecimens(DEFAULT_ROOT, {
      productFiles: productList,
      maxPerFile: flags["max-per-file"] !== undefined ? Number(flags["max-per-file"]) : "area",
      fixLimit: flags["fix-limit"] ? Number(flags["fix-limit"]) : 100,
      includeHistorical: !flags["no-historical"],
      includeCurated: !flags["no-curated"],
    });
    console.error(
      `[audit-area] ${areaTests.length} test files -> ${productList.length} transitive product files -> ${catalog.specimens.length} specimens (${catalog.summary.historicalApplicable} historical, ${catalog.summary.curatedCount} curated, ${catalog.summary.astCount} AST)`,
    );

    const scopedAllowed = new Set([...areaTests, ...graph.productToTests(productList)]);

    const judgeOut = await runJudge(DEFAULT_ROOT, catalog, {
      workers: flags.workers ? Number(flags.workers) : 6,
      workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
      dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
      allowedTests: flags.wide ? undefined : [...scopedAllowed],
      excludedTests: flags["exclude-tests"] ? readListFlag(flags["exclude-tests"]) : undefined,
      maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 0,
      testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 10_000,
      allowNoDb: Boolean(flags["allow-no-db"]),
      onProgress: (done, total, last) => {
        console.error(
          `[audit-area] ${done}/${total} ${last.id}: ${last.status} (${last.catchingFiles.length} files)`,
        );
      },
    });

    const analysis = analyzeRedundancy(DEFAULT_ROOT, areaTests, judgeOut, locked, { graph });
    const report = {
      head: judgeOut.head,
      areaTests,
      productList,
      complete: judgeOut.complete,
      incompleteReasons: judgeOut.incompleteReasons,
      catalogSummary: catalog.summary,
      judgeSummary: judgeOut.summary,
      omissions: judgeOut.omissions,
      analysis,
      specimens: catalog.specimens,
      results: judgeOut.results,
    };
    if (flags.out) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(
      JSON.stringify(
        {
          complete: judgeOut.complete,
          incompleteReasons: judgeOut.incompleteReasons,
          totalAreaFiles: analysis.totalAreaFiles,
          totalAreaLines: analysis.totalAreaLines,
          specimensRun: judgeOut.summary.total,
          caughtSpecimens: analysis.caughtSpecimens,
          zeroCatchCount: analysis.zeroCatch.length,
          strictlyRedundantCount: analysis.strictlyRedundant.length,
          notExecutedByJudgeCount: analysis.notExecutedByJudge.length,
          reducibleLinesZeroPlusRedundant: analysis.reducibleLinesZeroPlusRedundant,
        },
        null,
        2,
      ),
    );
    if (!judgeOut.complete && !flags["allow-incomplete"]) process.exitCode = 1;
    return;
  }

  console.error(
    "Usage: node ci/test-judge.mjs <inventory|build-specimens|run|verify|verify-batch|audit-area|--selftest>",
  );
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
