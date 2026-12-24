#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
]);

const GENERATED_PRODUCT_RE =
  /^(?:public\/|assets\/.*\.min\.|web\/src\/lib\/generated|package-lock\.json|web\/package-lock\.json|drizzle\/meta\/)/;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|svelte|sql|css)$/;
const PRODUCT_PREFIX_RE =
  /^(?:src|web\/src|tail|bin|edge|lib|integrations|assets\/islands|drizzle|sql)\//;
const TEST_FILE_RE = /^(?:test|e2e|tier0)\/|\.(?:test|spec)\.|selftest/;

const SENSITIVE_PATH_RE =
  /(?:privacy|erasure|erase|retention|deletion|gdpr|optout|opt-out|consent|prune|purge|policy|auth|session|signin|sign-in|login|oauth|join|cookie|csrf|role|moderator|member-read|member-access|access-log|price|deal|alert|offer|gda|edition|steam|discount|wishlist|saved-game|account-list)/i;

const HTTP_REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409, 413, 422, 429, 500, 503]);

export function classifySensitivity(files) {
  return files.some((file) => SENSITIVE_PATH_RE.test(file)) ? "sensitive" : "standard";
}

export function runnerForTestFile(file) {
  if (SMOKE_EXCLUDED.has(file)) return "node-test";
  if (/^test\/.*\.test\.(?:ts|mjs)$/.test(file) || file === "ci/audit-lifecycle.test.mjs") {
    return "vitest";
  }
  if (/^tier0\/.*\.test\.ts$/.test(file)) return "tier0";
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
  if (!CODE_EXT_RE.test(file)) return false;
  if (TEST_FILE_RE.test(file)) return false;
  if (GENERATED_PRODUCT_RE.test(file)) return false;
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

const GRAPH_HUBS = new Set([
  "src/index.tsx",
  "test/app.ts",
  "web/src/hooks.server.ts",
  "src/env.ts",
  "src/db/index.ts",
  "src/db/schema.ts",
  "src/db/admin-schema.ts",
  "src/db/connection.ts",
  "src/sessions.ts",
  "src/member-reads.ts",
  "src/errors.tsx",
  "src/seo.ts",
  "src/jobs/types.ts",
  "src/jobs/constants.ts",
  "src/islands/contracts.ts",
  "src/alerts.ts",
  "src/qa.ts",
  "src/request-log.ts",
  "src/route-ownership.ts",
  "test/helpers/fetch-app.ts",
  "test/helpers/member-data.ts",
  "test/helpers/member-data-db.ts",
]);

function domainTokensFor(file) {
  const stem = file
    .replace(/^(?:src|web\/src\/routes|web\/src\/lib|ci|bin|assets\/islands)\//, "")
    .replace(/\.[a-z]+$/i, "")
    .replaceAll("/+page.server", "")
    .replaceAll("/+page", "")
    .replaceAll("/+server", "");
  const parts = stem
    .split(/[/._-]+/)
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
          "shared",
          "utils",
          "helpers",
          "kit",
        ].includes(p),
    );
  return [...new Set(parts)];
}

function extractModuleRefs(file, content, fileSet) {
  const refs = new Set();
  const staticImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;"']*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicImportRe = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  const urlRefRe = /new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
  for (const re of [staticImportRe, dynamicImportRe, urlRefRe]) {
    for (const m of content.matchAll(re)) {
      const target = resolveRelativeImport(file, m[1], fileSet);
      if (target) refs.add(target);
    }
  }
  const literalPathRe =
    /["'`]((?:\.\.\/)*(?:src|web\/src|tail|bin|edge|lib|integrations|ci|assets\/islands|public\/islands|drizzle|sql|\.github\/scripts|test\/helpers|test\/fixtures)\/[A-Za-z0-9_./[\]-]+\.(?:ts|tsx|js|mjs|cjs|svelte|sql|css|json|jsonc))["'`]/g;
  for (const m of content.matchAll(literalPathRe)) {
    const raw = m[1];
    const resolved = raw.startsWith(".")
      ? posix.normalize(posix.join(posix.dirname(file), raw))
      : raw;
    if (fileSet.has(resolved)) refs.add(resolved);
    if (resolved.startsWith("public/islands/")) {
      const assetPath = `assets/islands/${resolved.slice("public/islands/".length)}`;
      if (fileSet.has(assetPath)) refs.add(assetPath);
    }
  }
  if (file.startsWith("web/src/")) {
    for (const m of content.matchAll(/from\s+["']\$lib\/([^"']+)["']/g)) {
      const target = resolveRelativeImport("web/src/lib/placeholder.ts", `./${m[1]}`, fileSet);
      if (target) refs.add(target);
    }
  }
  return refs;
}

export function buildDependencyGraph(repoRoot = DEFAULT_ROOT) {
  const allFiles = listTrackedFiles(repoRoot);
  const fileSet = new Set(allFiles);
  const directDeps = new Map();
  const reverseDeps = new Map();

  for (const file of allFiles) {
    if (!/\.(?:[cm]?[jt]sx?|svelte)$/.test(file)) continue;
    const content = readFileSync(join(repoRoot, file), "utf8");
    const refs = extractModuleRefs(file, content, fileSet);
    directDeps.set(file, refs);
    for (const target of refs) {
      if (!reverseDeps.has(target)) reverseDeps.set(target, new Set());
      reverseDeps.get(target).add(file);
    }
  }

  const runnableTests = allFiles.filter((f) => {
    const r = runnerForTestFile(f);
    return r === "vitest" || r === "node-test" || r === "tier0";
  });
  const runnableSet = new Set(runnableTests);

  const uniqueBasenameToFile = new Map();
  const basenameCounts = new Map();
  for (const file of allFiles) {
    if (!isProductCodeFile(file)) continue;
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
  const dbTests = new Set();
  const DB_TEST_RE =
    /DATABASE_URL|createMemberDataFixture|testDatabaseUrl|ciVitestPostgres|withTestDb|AUDIT_IMPORT_TEST_DATABASE_URL|LEGACY_DATABASE_URL|agent-testdb/;
  for (const tf of runnableTests) {
    const content = readFileSync(join(repoRoot, tf), "utf8");
    if (DB_TEST_RE.test(content)) dbTests.add(tf);
    for (const [base, prodFile] of uniqueBasenameToFile.entries()) {
      if (basenameCounts.get(base) !== 1) continue;
      if (content.includes(base)) {
        if (!reverseDeps.has(prodFile)) reverseDeps.set(prodFile, new Set());
        reverseDeps.get(prodFile).add(tf);
        directDeps.get(tf)?.add(prodFile);
      }
    }
  }

  const productToTests = (productFiles) => {
    const targetSet = new Set(productFiles);
    const visited = new Set();
    const queue = [...productFiles];
    const directTests = new Set();
    let hitAppHub = false;

    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (runnableSet.has(cur)) {
        directTests.add(cur);
        continue;
      }
      if (!targetSet.has(cur) && GRAPH_HUBS.has(cur)) {
        if (
          cur === "src/index.tsx" ||
          cur === "src/route-ownership.ts" ||
          cur === "web/src/hooks.server.ts"
        ) {
          hitAppHub = true;
        }
        continue;
      }
      const callers = reverseDeps.get(cur);
      if (!callers) continue;
      for (const caller of callers) {
        if (!visited.has(caller)) queue.push(caller);
      }
    }

    if (hitAppHub) {
      const tokens = new Set(productFiles.flatMap(domainTokensFor));
      if (tokens.size > 0) {
        const appCallers = new Set();
        const hubQueue = [
          "src/index.tsx",
          "test/app.ts",
          "src/route-ownership.ts",
          "web/src/hooks.server.ts",
        ];
        const hubSeen = new Set();
        while (hubQueue.length > 0) {
          const cur = hubQueue.pop();
          if (hubSeen.has(cur)) continue;
          hubSeen.add(cur);
          if (runnableSet.has(cur)) {
            appCallers.add(cur);
            continue;
          }
          for (const caller of reverseDeps.get(cur) ?? []) {
            if (
              !hubSeen.has(caller) &&
              (runnableSet.has(caller) || caller.startsWith("test/helpers/"))
            ) {
              hubQueue.push(caller);
            }
          }
        }
        for (const testFile of appCallers) {
          const lower = testFile.toLowerCase();
          for (const tok of tokens) {
            if (lower.includes(tok)) {
              directTests.add(testFile);
              break;
            }
          }
        }
      }
    }

    return [...directTests].sort();
  };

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

  return { directDeps, reverseDeps, runnableTests, dbTests, productToTests, testToProducts };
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

export function extractHistoricalFixes(repoRoot = DEFAULT_ROOT, limit = 100) {
  const logLines = gitLines(repoRoot, [
    "log",
    "--first-parent",
    "-n",
    String(limit * 8),
    "--format=%H\t%s",
  ]);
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

  for (let i = 0; i < fixes.length; i += 1) {
    const { sha, subject } = fixes[i];
    const prMatch = subject.match(/\(#(\d+)\)\s*$/);
    const pr = prMatch ? Number(prMatch[1]) : null;
    const id = `FIX-${String(i + 1).padStart(3, "0")}-${pr ?? sha.slice(0, 7)}`;

    const touched = gitLines(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]);
    const prodFiles = touched.filter(
      (f) =>
        /\.(?:[cm]?[jt]sx?|svelte|sql|css|json|jsonc)$/.test(f) &&
        !TEST_FILE_RE.test(f) &&
        !f.startsWith("docs/") &&
        !GENERATED_PRODUCT_RE.test(f) &&
        existsSync(join(repoRoot, f)),
    );

    if (prodFiles.length === 0) {
      unapplicable.push({ id, commit: sha.slice(0, 9), pr, subject, reason: "test-or-docs-only" });
      continue;
    }

    const appliedPatches = [];
    const appliedFiles = [];

    for (const file of prodFiles) {
      let patch = "";
      try {
        patch = execFileSync("git", ["diff", sha, `${sha}^`, "--", file], {
          cwd: repoRoot,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch {
        continue;
      }
      if (!patch.trim()) continue;
      if (checkGitApply(repoRoot, patch)) {
        appliedPatches.push(patch);
        appliedFiles.push(file);
        continue;
      }
      const cleanHunks = [];
      for (const hunkPatch of splitPatchByHunk(patch)) {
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
          appliedPatches.push(combined);
          appliedFiles.push(file);
        } else {
          appliedPatches.push(cleanHunks[0]);
          appliedFiles.push(file);
        }
      }
    }

    if (appliedPatches.length === 0) {
      unapplicable.push({
        id,
        commit: sha.slice(0, 9),
        pr,
        subject,
        files: prodFiles,
        reason: "superseded-conflict",
      });
      continue;
    }

    const commitTests = touched.filter((f) => {
      if (!existsSync(join(repoRoot, f))) return false;
      const r = runnerForTestFile(f);
      return r === "vitest" || r === "node-test" || r === "tier0";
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
      partial: appliedFiles.length < prodFiles.length,
    });
  }

  return { totalFixesChecked: fixes.length, specimens, unapplicable };
}

export function extractCuratedMutants(repoRoot = DEFAULT_ROOT) {
  const specimens = [];
  for (const mutant of CURATED_MUTANTS) {
    const abs = join(repoRoot, mutant.file);
    if (!existsSync(abs)) continue;
    const source = readFileSync(abs, "utf8");
    const idx = source.indexOf(mutant.find);
    if (idx === -1 || source.indexOf(mutant.find, idx + 1) !== -1) continue;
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
  return specimens;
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

function findScriptClose(source, lower, from) {
  let pos = from;
  while (pos < source.length) {
    const closeStart = lower.indexOf("</script", pos);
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
  const lower = source.toLowerCase();
  let pos = 0;
  while (pos < source.length) {
    const openStart = lower.indexOf("<script", pos);
    if (openStart === -1) break;
    const commentStart = source.indexOf("<!--", pos);
    if (commentStart !== -1 && commentStart < openStart) {
      const commentEnd = source.indexOf("-->", commentStart + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
      continue;
    }
    const afterName = openStart + "<script".length;
    if (!isTagNameDelimiter(source[afterName])) {
      pos = afterName;
      continue;
    }
    const tagEnd = findTagEnd(source, afterName);
    if (tagEnd === -1) break;
    let prev = tagEnd - 1;
    while (prev >= afterName && isAsciiWhitespace(source[prev])) prev -= 1;
    if (source[prev] === "/") {
      pos = tagEnd + 1;
      continue;
    }
    const offset = tagEnd + 1;
    const close = findScriptClose(source, lower, offset);
    if (!close) break;
    const lineOffset = source.slice(0, offset).split("\n").length - 1;
    blocks.push({
      code: source.slice(offset, close.closeStart),
      offset,
      lineOffset,
      plugins: ["typescript"],
    });
    pos = close.closeEnd;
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

export function generateAstMutantsForFile(file, source, maxPerFile = 2) {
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
        if (inIgnoredContext(path)) return;
        const test = path.node.test;
        if (!test || test.start == null || test.end == null) return;
        const raw = block.code.slice(test.start, test.end);
        if (raw.length > 140) return;
        if (test.type === "UnaryExpression" && test.operator === "!") {
          const inner = block.code.slice(test.argument.start, test.argument.end);
          add(test, `(${inner})`, "if-unnegate");
        } else {
          add(test, `!(${raw})`, "if-negate");
        }
      },
      LogicalExpression(path) {
        if (inIgnoredContext(path)) return;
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
          if (leftRaw.length > 100) return;
          add(path.node, `(${leftRaw})`, "nullish-drop");
        }
      },
      BinaryExpression(path) {
        if (inIgnoredContext(path)) return;
        const { operator, left, right } = path.node;
        if (operator in BINARY_FLIPS) {
          const leftRaw = block.code.slice(left.start, left.end);
          const rightRaw = block.code.slice(right.start, right.end);
          if (leftRaw.length + rightRaw.length > 140) return;
          add(path.node, `(${leftRaw} ${BINARY_FLIPS[operator]} ${rightRaw})`, "cmp-flip");
        } else if (
          (operator === "+" || operator === "-") &&
          right.type === "NumericLiteral" &&
          right.value === 1
        ) {
          const leftRaw = block.code.slice(left.start, left.end);
          if (leftRaw.length > 80) return;
          add(path.node, `(${leftRaw} ${operator === "+" ? "-" : "+"} 1)`, "arith-boundary");
        }
      },
      NumericLiteral(path) {
        if (inIgnoredContext(path)) return;
        if (!HTTP_REFUSAL_STATUSES.has(path.node.value)) return;
        const parentType = path.parent?.type;
        if (
          parentType === "CallExpression" ||
          parentType === "ObjectProperty" ||
          parentType === "ReturnStatement"
        ) {
          add(path.node, "200", "http-status-flip");
        }
      },
      BooleanLiteral(path) {
        if (inIgnoredContext(path)) return;
        const parentType = path.parent?.type;
        if (
          parentType === "ReturnStatement" ||
          parentType === "ObjectProperty" ||
          parentType === "ConditionalExpression"
        ) {
          add(path.node, path.node.value ? "false" : "true", "bool-flip");
        }
      },
    });
  }

  if (candidates.length === 0) return [];

  const byLine = new Map();
  const priority = {
    "http-status-flip": 0,
    "if-negate": 1,
    "if-unnegate": 1,
    "cmp-flip": 2,
    "logic-flip": 3,
    "bool-flip": 4,
    "nullish-drop": 5,
    "arith-boundary": 6,
  };
  for (const c of candidates) {
    const existing = byLine.get(c.line);
    if (!existing || (priority[c.op] ?? 9) < (priority[existing.op] ?? 9)) {
      byLine.set(c.line, c);
    }
  }
  const unique = [...byLine.values()].sort((a, b) => a.line - b.line);
  if (unique.length <= maxPerFile) return unique;

  const picked = [];
  for (let i = 0; i < maxPerFile; i += 1) {
    const idx = Math.floor((i * (unique.length - 1)) / Math.max(1, maxPerFile - 1));
    picked.push(unique[idx]);
  }
  return picked;
}

export function buildSpecimens(repoRoot = DEFAULT_ROOT, opts = {}) {
  const maxPerFile = opts.maxPerFile ?? 2;
  const targetProducts = opts.productFiles ?? null;
  const includeHistorical = opts.includeHistorical !== false;
  const includeCurated = opts.includeCurated !== false;

  const graph = buildDependencyGraph(repoRoot);
  const historical = includeHistorical
    ? extractHistoricalFixes(repoRoot, opts.fixLimit ?? 100)
    : { totalFixesChecked: 0, specimens: [], unapplicable: [] };
  const curated = includeCurated ? extractCuratedMutants(repoRoot) : [];

  const productList =
    targetProducts ??
    listTrackedFiles(repoRoot).filter((f) => {
      if (!isProductCodeFile(f)) return false;
      if (f.startsWith("drizzle/") || f.startsWith("sql/") || f.endsWith(".css")) return false;
      return graph.productToTests([f]).length > 0;
    });

  const astSpecimens = [];
  for (const file of productList) {
    if (!existsSync(join(repoRoot, file))) continue;
    const source = readFileSync(join(repoRoot, file), "utf8");
    const edits = generateAstMutantsForFile(file, source, maxPerFile);
    const slug = file.replace(/[^A-Za-z0-9]+/g, "_");
    for (const edit of edits) {
      astSpecimens.push({
        id: `AST-${slug}-L${edit.line}-${edit.op}`,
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
    summary: {
      historicalChecked: historical.totalFixesChecked,
      historicalApplicable: historical.specimens.length,
      historicalUnapplicable: historical.unapplicable.length,
      curatedCount: curated.length,
      astCount: astSpecimens.length,
      totalSpecimens: historical.specimens.length + curated.length + astSpecimens.length,
    },
    unapplicableFixes: historical.unapplicable,
    specimens: [...historical.specimens, ...curated, ...astSpecimens],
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

function createHardlinkWorker(repoRoot, workerDir) {
  rmSync(workerDir, { recursive: true, force: true });
  mkdirSync(workerDir, { recursive: true });
  for (const entry of readdirSync(repoRoot)) {
    if (entry === ".git" || entry === "artifacts" || entry === "dist" || entry === "coverage") {
      continue;
    }
    const src = join(repoRoot, entry);
    const dst = join(workerDir, entry);
    if (entry === "node_modules") {
      symlinkSync(src, dst);
      continue;
    }
    if (entry === "web") {
      mkdirSync(dst, { recursive: true });
      for (const we of readdirSync(src)) {
        const wsrc = join(src, we);
        const wdst = join(dst, we);
        if (we === "node_modules" || we === ".svelte-kit") {
          symlinkSync(wsrc, wdst);
        } else {
          cpSync(wsrc, wdst, { recursive: true, verbatimSymlinks: true });
        }
      }
      continue;
    }
    const res = spawnSync("cp", ["-al", src, dst], { encoding: "utf8" });
    if (res.status !== 0) {
      cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    }
  }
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
      try {
        linkSync(src, dst);
      } catch {
        cpSync(src, dst);
      }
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

function spawnAsync(cmd, args, opts) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : null;
    child.stdout.on("data", (d) => {
      if (stdout.length < 256_000) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 256_000) stderr += d.toString("utf8");
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code, signal, timedOut, stdout, stderr });
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: null, signal: null, timedOut, stdout, stderr: err.message });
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
      "--reporter=json",
      `--outputFile=${reportFile}`,
      ...files,
    ],
    { cwd: workerDir, env, timeoutMs },
  );
  const catchingTests = {};
  if (existsSync(reportFile)) {
    try {
      const report = JSON.parse(readFileSync(reportFile, "utf8"));
      for (const fileResult of report.testResults ?? []) {
        if (fileResult.status !== "failed") continue;
        const rel = relative(workerDir, fileResult.name).replaceAll("\\", "/");
        const failedNames = (fileResult.assertionResults ?? [])
          .filter((a) => a.status === "failed")
          .map((a) => a.fullName || a.title);
        catchingTests[rel] =
          failedNames.length > 0
            ? failedNames
            : [
                `[suite-load-error] ${(fileResult.message || "failed").split("\n")[0].slice(0, 120)}`,
              ];
      }
    } catch {
      return { error: "malformed vitest json report", catchingTests };
    }
  } else if (res.timedOut) {
    return { error: "timeout", catchingTests };
  } else if (res.code !== 0) {
    return { error: `vitest exited ${res.code} without report`, catchingTests };
  }
  return { error: null, catchingTests };
}

async function runNodeTestFile(workerDir, file, env, timeoutMs = 45_000) {
  const res = await spawnAsync(process.execPath, ["--test", file], {
    cwd: workerDir,
    env,
    timeoutMs,
  });
  if (res.timedOut) return { failed: true, tests: ["[timeout]"] };
  if (res.code === 0) return { failed: false, tests: [] };
  const failing = [];
  for (const line of `${res.stdout}\n${res.stderr}`.split("\n")) {
    const m = line.match(/(?:✖|not ok \d+ -)\s+(.+)/);
    if (m) failing.push(m[1].trim());
  }
  return { failed: true, tests: failing.length > 0 ? failing : [`[exit ${res.code}]`] };
}

async function evaluateSpecimenInWorker(
  repoRoot,
  workerDir,
  specimen,
  candidateFiles,
  workerEnv,
  dbTests,
  opts,
) {
  const started = Date.now();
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
      catchingFiles: [],
      catchingTests: {},
      durationMs: Date.now() - started,
    };
  }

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
      catchingFiles: [],
      catchingTests: {},
      durationMs: Date.now() - started,
    };
  }

  const catchingTests = {};
  let error = null;
  try {
    const vitestFiles = candidateFiles.filter((f) => runnerForTestFile(f) === "vitest");
    const nonDbVitest = vitestFiles.filter((f) => !dbTests.has(f));
    const dbVitest = vitestFiles.filter((f) => dbTests.has(f));
    const tier0Files = candidateFiles.filter((f) => runnerForTestFile(f) === "tier0");
    const nodeFiles = candidateFiles.filter((f) => runnerForTestFile(f) === "node-test");

    const chunkSize = opts.chunkSize ?? 60;
    const reportFile = join(workerDir, ".judge-vitest-report.json");
    const noDbEnv = { ...workerEnv };
    delete noDbEnv.DATABASE_URL;
    delete noDbEnv.AUDIT_IMPORT_TEST_DATABASE_URL;
    delete noDbEnv.LEGACY_DATABASE_URL;

    const targetStop = opts.stopAfterCatch
      ? specimen.sensitivity === "sensitive"
        ? Math.max(2, opts.stopAfterCatch)
        : opts.stopAfterCatch
      : 0;

    const nonDbTimeoutArgs = opts.testTimeoutMs ? [`--testTimeout=${opts.testTimeoutMs}`] : [];
    for (let i = 0; i < nonDbVitest.length; i += chunkSize) {
      const chunk = nonDbVitest.slice(i, i + chunkSize);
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
      );
      Object.assign(catchingTests, r.catchingTests);
      if (r.error && !error) error = r.error;
      if (targetStop && Object.keys(catchingTests).length >= targetStop) break;
    }

    for (let i = 0; i < dbVitest.length; i += chunkSize) {
      if (targetStop && Object.keys(catchingTests).length >= targetStop) break;
      const chunk = dbVitest.slice(i, i + chunkSize);
      const r = await runVitestChunk(
        workerDir,
        chunk,
        workerEnv,
        reportFile,
        [],
        opts.timeoutMs ?? 180_000,
      );
      Object.assign(catchingTests, r.catchingTests);
      if (r.error && !error) error = r.error;
    }

    if (tier0Files.length > 0 && !(targetStop && Object.keys(catchingTests).length >= targetStop)) {
      const r = await runVitestChunk(
        workerDir,
        tier0Files,
        workerEnv,
        reportFile,
        ["--config", "tier0/vitest.config.ts"],
        opts.timeoutMs ?? 90_000,
      );
      Object.assign(catchingTests, r.catchingTests);
      if (r.error && !error) error = r.error;
    }

    for (const nf of nodeFiles) {
      if (targetStop && Object.keys(catchingTests).length >= targetStop) break;
      const r = await runNodeTestFile(workerDir, nf, workerEnv, opts.nodeTimeoutMs ?? 45_000);
      if (r.failed) catchingTests[nf] = r.tests;
    }
  } finally {
    restoreWorkerFiles(repoRoot, workerDir, specimen.files);
  }

  const catchingFiles = Object.keys(catchingTests).sort();
  const status = catchingFiles.length > 0 ? "caught" : error ? "error" : "uncaught";
  return {
    id: specimen.id,
    kind: specimen.kind,
    sensitivity: specimen.sensitivity,
    files: specimen.files,
    description: specimen.description,
    status,
    reason: error ?? undefined,
    candidateFiles: candidateFiles.length,
    catchingFiles,
    catchingTests,
    durationMs: Date.now() - started,
  };
}

export async function runJudge(repoRoot, catalog, opts = {}) {
  const workers = Math.max(1, opts.workers ?? 6);
  const workBase = opts.workDir ?? join(dirname(repoRoot), `.judge-workers-${process.pid}`);
  const dbTemplate = opts.dbTemplate ?? process.env.JUDGE_DB_TEMPLATE ?? "";
  const allowedTests = opts.allowedTests ? new Set(opts.allowedTests) : null;
  const excludedTests = opts.excludedTests ? new Set(opts.excludedTests) : null;
  const maxCandidates = opts.maxCandidates ?? 180;

  ensureGeneratedAssets(repoRoot);
  const graph = buildDependencyGraph(repoRoot);
  const specimens = opts.onlyIds
    ? catalog.specimens.filter((s) => opts.onlyIds.has(s.id))
    : catalog.specimens;

  mkdirSync(workBase, { recursive: true });
  const workerDirs = [];
  const cleanup = () => {
    rmSync(workBase, { recursive: true, force: true });
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  try {
    const actualWorkers = Math.min(workers, Math.max(1, specimens.length));
    for (let i = 0; i < actualWorkers; i += 1) {
      const dir = join(workBase, `w${i + 1}`);
      createHardlinkWorker(repoRoot, dir);
      workerDirs.push(dir);
    }

    const results = new Array(specimens.length);
    let nextIdx = 0;
    let doneCount = 0;

    const workerLoop = async (workerSlot) => {
      const dir = workerDirs[workerSlot];
      const workerEnv = { ...process.env };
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
        const graphCandidates = opts.candidatesForSpecimen
          ? opts.candidatesForSpecimen(specimen, graph)
          : graph.productToTests(specimen.files);
        const commitExisting = (specimen.commitTests ?? []).filter((f) =>
          existsSync(join(repoRoot, f)),
        );
        let candidates = [...new Set([...commitExisting, ...graphCandidates])];
        if (allowedTests) {
          candidates = candidates.filter((f) => allowedTests.has(f));
        }
        if (excludedTests) {
          candidates = candidates.filter((f) => !excludedTests.has(f));
        }
        if (candidates.length > maxCandidates) {
          const priority = new Set(commitExisting);
          for (const f of specimen.files) {
            for (const caller of graph.reverseDeps.get(f) ?? []) {
              if (runnerForTestFile(caller) !== "other") priority.add(caller);
            }
          }
          const score = (c) =>
            (commitExisting.includes(c) ? 0 : priority.has(c) ? 1 : 2) * 2 +
            (graph.dbTests.has(c) ? 1 : 0);
          candidates = [...candidates]
            .sort((a, b) => score(a) - score(b) || a.localeCompare(b))
            .slice(0, maxCandidates);
        }
        results[idx] = await evaluateSpecimenInWorker(
          repoRoot,
          dir,
          specimen,
          candidates,
          workerEnv,
          graph.dbTests,
          opts,
        );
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

    return {
      head: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim(),
      finishedAt: new Date().toISOString(),
      summary: { total: results.length, caught, uncaught, errors, unapplicable },
      results,
    };
  } finally {
    cleanup();
  }
}

export function verifyResults(baseline, current) {
  const currentById = new Map(current.results.map((r) => [r.id, r]));
  const regressions = [];

  for (const base of baseline.results) {
    if (base.status !== "caught") continue;
    const cur = currentById.get(base.id);
    if (!cur || cur.status !== "caught" || cur.catchingFiles.length === 0) {
      regressions.push({
        id: base.id,
        kind: base.kind,
        sensitivity: base.sensitivity,
        files: base.files,
        rule: "LOST_CATCH",
        beforeFiles: base.catchingFiles,
        afterFiles: cur?.catchingFiles ?? [],
        description: base.description,
      });
      continue;
    }
    if (base.sensitivity === "sensitive") {
      const baseFilesCount = base.catchingFiles.length;
      const curFilesCount = cur.catchingFiles.length;
      const baseTestsCount = Object.values(base.catchingTests).reduce((a, b) => a + b.length, 0);
      const curTestsCount = Object.values(cur.catchingTests).reduce((a, b) => a + b.length, 0);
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
    baselineCaught: baseline.results.filter((r) => r.status === "caught").length,
    currentCaught: current.results.filter((r) => r.status === "caught").length,
    regressions,
  };
}

export function analyzeRedundancy(repoRoot, areaTestFiles, judgeOutput, lockedFiles = new Set()) {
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

  const kept = new Set(areaTestFiles.filter((f) => lockedFiles.has(f)));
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

  for (const f of areaTestFiles) {
    const lines = lineCounts.get(f) ?? 0;
    const kills = [...(killsByFile.get(f) ?? [])];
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
    reducibleLinesZeroPlusRedundant:
      zeroCatch.reduce((a, b) => a + b.lines, 0) +
      strictlyRedundant.reduce((a, b) => a + b.lines, 0),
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
    assert.equal(classifySensitivity(["src/agent-events/service.ts"]), "standard");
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

  check("verifyResults rejects any lost catch and any sensitive drop below two catches", () => {
    const baseline = {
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

    const droppedStd = {
      results: [
        { ...baseline.results[0], status: "uncaught", catchingFiles: [], catchingTests: {} },
        baseline.results[1],
      ],
    };
    const v1 = verifyResults(baseline, droppedStd);
    assert.equal(v1.ok, false);
    assert.equal(v1.regressions[0].rule, "LOST_CATCH");

    const droppedSensitiveSecond = {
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
  });

  check("analyzeRedundancy respects dual-catch rule for sensitive specimens", () => {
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
      ["test/a.test.ts", "test/b.test.ts"],
      mockJudge,
    );
    assert.equal(analysis.strictlyRedundant.length, 0);
    assert.equal(analysis.kept.length, 2);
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
    const maxPerFile = flags["max-per-file"] ? Number(flags["max-per-file"]) : 2;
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
    const onlyIds = flags["only-ids"] ? new Set(String(flags["only-ids"]).split(",")) : null;
    const out = await runJudge(DEFAULT_ROOT, catalog, {
      workers,
      workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
      dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
      onlyIds,
      allowedTests: flags["allowed-tests"] ? readListFlag(flags["allowed-tests"]) : undefined,
      excludedTests: flags["exclude-tests"] ? readListFlag(flags["exclude-tests"]) : undefined,
      maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 180,
      stopAfterCatch: flags["stop-after-catch"] ? Number(flags["stop-after-catch"]) : 0,
      testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 12_000,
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
    console.log(JSON.stringify(out.summary, null, 2));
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
    const workers = flags.workers ? Number(flags.workers) : 6;
    const baseRef = flags["base-ref"] ? String(flags["base-ref"]) : baseline.head;

    const changed = new Set(
      gitLines(DEFAULT_ROOT, ["diff", "--name-only", baseRef]).concat(
        gitLines(DEFAULT_ROOT, ["ls-files", "--others", "--exclude-standard"]),
      ),
    );
    const affectedIds = new Set();
    for (const r of baseline.results) {
      if (r.status !== "caught") continue;
      if (r.catchingFiles.some((f) => changed.has(f)) || r.files.some((f) => changed.has(f))) {
        affectedIds.add(r.id);
      }
    }
    const helperChanged = [...changed].some(
      (f) => f.startsWith("test/helpers/") || f.startsWith("test/fixtures/"),
    );
    if (helperChanged) {
      const graph = buildDependencyGraph(DEFAULT_ROOT);
      const changedHelpers = [...changed].filter(
        (f) => f.startsWith("test/helpers/") || f.startsWith("test/fixtures/"),
      );
      const helperUsers = new Set(graph.productToTests(changedHelpers));
      for (const r of baseline.results) {
        if (r.status === "caught" && r.catchingFiles.some((f) => helperUsers.has(f))) {
          affectedIds.add(r.id);
        }
      }
    }

    console.error(
      `[verify-batch] ${changed.size} changed files -> re-running ${affectedIds.size} affected caught specimens`,
    );
    let mergedResults = baseline.results;
    if (affectedIds.size > 0) {
      const rerun = await runJudge(DEFAULT_ROOT, catalog, {
        workers,
        workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
        dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
        onlyIds: affectedIds,
        maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 120,
        testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 10_000,
        stopAfterCatch: flags["stop-after-catch"] ? Number(flags["stop-after-catch"]) : 0,
        onProgress: (done, total, last) => {
          console.error(
            `[verify-batch] ${done}/${total} ${last.id}: ${last.status} (${last.catchingFiles.length} files)`,
          );
        },
      });
      const byId = new Map(rerun.results.map((r) => [r.id, r]));
      mergedResults = baseline.results.map((r) => byId.get(r.id) ?? r);
    }

    const current = {
      head: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: DEFAULT_ROOT,
        encoding: "utf8",
      }).trim(),
      finishedAt: new Date().toISOString(),
      results: mergedResults,
    };
    if (flags.out) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(current, null, 2)}\n`);
    }
    const verdict = verifyResults(baseline, current);
    console.log(JSON.stringify({ affectedRerun: affectedIds.size, ...verdict }, null, 2));
    if (!verdict.ok) process.exitCode = 1;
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
    const directProducts = new Set();
    for (const tf of areaTests) {
      const deps = graph.directDeps.get(tf) ?? new Set();
      for (const d of deps) {
        if (isProductCodeFile(d)) directProducts.add(d);
      }
    }
    const productList = flags.products
      ? String(flags.products).split(",").filter(Boolean)
      : [...directProducts].sort();

    const catalog = buildSpecimens(DEFAULT_ROOT, {
      productFiles: productList,
      maxPerFile: flags["max-per-file"] ? Number(flags["max-per-file"]) : 10,
      includeHistorical: false,
      includeCurated: false,
    });
    console.error(
      `[audit-area] ${areaTests.length} test files -> ${productList.length} directly imported product files -> ${catalog.specimens.length} AST specimens`,
    );

    const scopedAllowed = new Set(areaTests);
    for (const prod of productList) {
      for (const caller of graph.reverseDeps.get(prod) ?? []) {
        if (runnerForTestFile(caller) !== "other") scopedAllowed.add(caller);
      }
    }

    const judgeOut = await runJudge(DEFAULT_ROOT, catalog, {
      workers: flags.workers ? Number(flags.workers) : 6,
      workDir: flags["work-dir"] ? resolve(flags["work-dir"]) : undefined,
      dbTemplate: flags["db-template"] ? String(flags["db-template"]) : undefined,
      allowedTests: flags.wide ? undefined : [...scopedAllowed],
      maxCandidates: flags["max-candidates"] ? Number(flags["max-candidates"]) : 120,
      testTimeoutMs: flags["test-timeout"] ? Number(flags["test-timeout"]) : 10_000,
      onProgress: (done, total, last) => {
        console.error(
          `[audit-area] ${done}/${total} ${last.id}: ${last.status} (${last.catchingFiles.length} files)`,
        );
      },
    });

    const analysis = analyzeRedundancy(DEFAULT_ROOT, areaTests, judgeOut, locked);
    const report = {
      areaTests,
      productList,
      judgeSummary: judgeOut.summary,
      analysis,
      results: judgeOut.results,
    };
    if (flags.out) {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(
      JSON.stringify(
        {
          totalAreaFiles: analysis.totalAreaFiles,
          totalAreaLines: analysis.totalAreaLines,
          specimensRun: judgeOut.summary.total,
          caughtSpecimens: analysis.caughtSpecimens,
          zeroCatchCount: analysis.zeroCatch.length,
          strictlyRedundantCount: analysis.strictlyRedundant.length,
          reducibleLinesZeroPlusRedundant: analysis.reducibleLinesZeroPlusRedundant,
        },
        null,
        2,
      ),
    );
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
