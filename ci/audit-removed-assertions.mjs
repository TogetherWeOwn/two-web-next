#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as babelParse } from "@babel/parser";
import traverseModule from "@babel/traverse";

const traverse = traverseModule.default ?? traverseModule;
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TEST_BLOCK_NAMES = new Set(["describe", "it", "test"]);
const TEST_LEAF_NAMES = new Set(["it", "test"]);
const IGNORE_TOKENS = new Set([
  "expect",
  "assert",
  "toBe",
  "toEqual",
  "toMatchObject",
  "toContain",
  "toHaveLength",
  "toBeTruthy",
  "toBeFalsy",
  "toBeNull",
  "toBeUndefined",
  "toBeDefined",
  "toBeGreaterThan",
  "toBeGreaterThanOrEqual",
  "toBeLessThan",
  "toBeLessThanOrEqual",
  "toThrow",
  "toMatch",
  "toHaveBeenCalled",
  "toHaveBeenCalledTimes",
  "toHaveBeenCalledWith",
  "toHaveProperty",
  "not",
  "resolves",
  "rejects",
  "equal",
  "deepEqual",
  "strictEqual",
  "ok",
  "true",
  "false",
  "null",
  "undefined",
  "await",
  "async",
  "const",
  "let",
  "return",
  "body",
  "status",
  "result",
  "answer",
  "res",
  "response",
  "row",
  "rows",
]);

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function getCalleeRoot(node) {
  let cur = node;
  while (cur) {
    if (cur.type === "Identifier") return cur.name;
    if (cur.type === "MemberExpression") cur = cur.object;
    else if (cur.type === "CallExpression") cur = cur.callee;
    else return null;
  }
  return null;
}

function getBlockKind(callee) {
  const root = getCalleeRoot(callee);
  if (!root || !TEST_BLOCK_NAMES.has(root)) return null;
  return root;
}

function readTitleArg(callNode, source) {
  const first = callNode.arguments?.[0];
  if (!first) return "(untitled)";
  if (first.type === "StringLiteral") return first.value;
  if (first.type === "TemplateLiteral" && first.expressions.length === 0) {
    return first.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
  }
  return source.slice(first.start, first.end).replace(/\s+/g, " ").trim().slice(0, 120);
}

function isAssertionCall(node) {
  if (node.type !== "CallExpression") return null;
  const root = getCalleeRoot(node.callee);
  if (!root) return null;
  if (root === "expect") return "expect";
  if (root === "assert") return "assert";
  if (/^(?:expect|assert)[A-Z]/.test(root) && node.callee.type === "Identifier") return "helper";
  return null;
}

function isNestedInsideAssertionChain(path) {
  let p = path.parentPath;
  while (p) {
    if (p.node.type === "CallExpression" && isAssertionCall(p.node)) return true;
    if (
      p.node.type === "MemberExpression" ||
      p.node.type === "AwaitExpression" ||
      p.node.type === "OptionalMemberExpression"
    ) {
      p = p.parentPath;
      continue;
    }
    break;
  }
  return false;
}

export function extractTokens(snippet) {
  const tokens = new Set();
  for (const m of snippet.matchAll(/["'`]([^"'`\n]{2,80})["'`]/g)) {
    const val = m[1].trim();
    if (val.length >= 2) tokens.add(val);
  }
  for (const m of snippet.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,}|[1-5]\d{2})\b/g)) {
    const tok = m[1];
    if (!IGNORE_TOKENS.has(tok)) tokens.add(tok);
  }
  return [...tokens];
}

export function extractAssertionsFromSource(file, source) {
  const ast = babelParse(source, {
    sourceType: "module",
    errorRecovery: true,
    plugins: ["typescript", "jsx"],
  });

  const blocks = [];
  const assertions = [];
  const scopeStack = [];

  traverse(ast, {
    CallExpression: {
      enter(path) {
        const blockKind = getBlockKind(path.node.callee);
        if (blockKind) {
          const isEach =
            path.node.callee.type === "CallExpression" &&
            path.node.callee.callee?.type === "MemberExpression" &&
            path.node.callee.callee.property?.name === "each";
          const title = readTitleArg(path.node, source);
          const isLeaf = TEST_LEAF_NAMES.has(blockKind);
          if (!isEach || path.node.arguments.length >= 2) {
            const entry = {
              kind: blockKind,
              isLeaf,
              title,
              line: path.node.loc?.start.line ?? 0,
              fullTitle: [...scopeStack.map((s) => s.title), title].join(" > "),
            };
            scopeStack.push({ node: path.node, ...entry });
            if (isLeaf) blocks.push(entry);
          }
          return;
        }

        const kind = isAssertionCall(path.node);
        if (!kind || isNestedInsideAssertionChain(path)) return;
        const raw = source.slice(path.node.start, path.node.end).replace(/\s+/g, " ").trim();
        const leaf = [...scopeStack].reverse().find((s) => s.isLeaf);
        const testTitle =
          leaf?.fullTitle ??
          (scopeStack.length > 0
            ? scopeStack.map((s) => s.title).join(" > ")
            : "(top-level / helper)");
        assertions.push({
          file,
          line: path.node.loc?.start.line ?? 0,
          testTitle,
          kind,
          source: raw,
          tokens: extractTokens(raw),
        });
      },
      exit(path) {
        if (scopeStack.length > 0 && scopeStack.at(-1).node === path.node) {
          scopeStack.pop();
        }
      },
    },
  });

  return { file, testCount: blocks.length, tests: blocks, assertions };
}

export function listDeletedTestFiles(root, baseRef, headRef = null, pathPrefix = null) {
  const diffArgs = headRef
    ? ["diff", "--diff-filter=D", "--name-only", `${baseRef}..${headRef}`, "--"]
    : ["diff", "--diff-filter=D", "--name-only", baseRef, "--"];
  diffArgs.push("test/", "e2e/", "tier0/", "ci/");
  const deleted = git(root, diffArgs)
    .split("\n")
    .map((s) => s.trim())
    .filter((f) => f && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f))
    .filter((f) => !pathPrefix || f.startsWith(pathPrefix))
    .sort();
  return deleted;
}

export function listKeptTestFiles(root, baseRef, headRef = null, pathPrefix = null) {
  const changedArgs = headRef
    ? ["diff", "--diff-filter=AM", "--name-only", `${baseRef}..${headRef}`, "--"]
    : ["diff", "--diff-filter=AM", "--name-only", baseRef, "--"];
  changedArgs.push("test/", "e2e/", "tier0/", "ci/");
  const files = new Set(
    git(root, changedArgs)
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (pathPrefix) {
    const tracked = git(root, ["ls-files", "--", "test/", "e2e/", "tier0/", "ci/"])
      .split("\n")
      .map((s) => s.trim())
      .filter((f) => f.startsWith(pathPrefix));
    for (const f of tracked) files.add(f);
  }
  return [...files].filter((f) => existsSync(resolve(root, f))).sort();
}

export function auditRemovedAssertions({
  root = DEFAULT_ROOT,
  baseRef = "origin/main",
  headRef = null,
  pathPrefix = null,
  deletedFiles = null,
  keptFiles = null,
} = {}) {
  const delList = deletedFiles ?? listDeletedTestFiles(root, baseRef, headRef, pathPrefix);
  const keptList = keptFiles ?? listKeptTestFiles(root, baseRef, headRef, pathPrefix);

  const keptIndex = [];
  for (const kf of keptList) {
    const src = readFileSync(resolve(root, kf), "utf8");
    const parsed = extractAssertionsFromSource(kf, src);
    for (const a of parsed.assertions) {
      keptIndex.push({
        file: kf,
        line: a.line,
        testTitle: a.testTitle,
        tokens: new Set(a.tokens),
        raw: a.source,
      });
    }
  }
  const keptCorpus = keptList.map((kf) => ({
    file: kf,
    text: readFileSync(resolve(root, kf), "utf8"),
  }));

  const fileReports = [];
  let totalTests = 0;
  let totalAssertions = 0;
  let reviewFlagged = 0;

  for (const df of delList) {
    const src = git(root, ["show", `${baseRef}:${df}`]);
    const parsed = extractAssertionsFromSource(df, src);
    totalTests += parsed.testCount;
    const enriched = parsed.assertions.map((a) => {
      let bestMatch = null;
      let bestScore = 0;
      const missingTokens = [];
      for (const tok of a.tokens) {
        const present = keptCorpus.some((k) => k.text.includes(tok));
        if (!present) missingTokens.push(tok);
      }
      if (a.tokens.length > 0) {
        for (const ka of keptIndex) {
          let hits = 0;
          for (const tok of a.tokens) if (ka.tokens.has(tok)) hits++;
          const score = hits / a.tokens.length;
          if (score > bestScore) {
            bestScore = score;
            bestMatch = { file: ka.file, line: ka.line, testTitle: ka.testTitle };
          }
        }
      }
      const needsCheck = missingTokens.length > 0 || bestScore < 0.5;
      if (needsCheck) reviewFlagged++;
      return {
        ...a,
        bestMatch,
        bestScore: Number(bestScore.toFixed(2)),
        missingTokens,
        needsCheck,
      };
    });
    totalAssertions += enriched.length;
    fileReports.push({
      file: df,
      testCount: parsed.testCount,
      assertionCount: enriched.length,
      flaggedCount: enriched.filter((a) => a.needsCheck).length,
      tests: parsed.tests,
      assertions: enriched,
    });
  }

  return {
    baseRef,
    headRef: headRef ?? "WORKTREE",
    deletedFileCount: delList.length,
    keptFileCount: keptList.length,
    totalTests,
    totalAssertions,
    reviewFlagged,
    files: fileReports,
  };
}

function formatMarkdown(report) {
  const lines = [
    `# Removed-File Assertion Audit (\`${report.baseRef}\` -> \`${report.headRef}\`)`,
    "",
    `- Deleted test files: **${report.deletedFileCount}**`,
    `- Kept/indexed files: **${report.keptFileCount}**`,
    `- Removed tests: **${report.totalTests}**`,
    `- Removed assertions: **${report.totalAssertions}** (auto-flagged for manual/fault verification: **${report.reviewFlagged}**)`,
    "",
    "| Deleted file | Tests | Assertions | Flagged |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const f of report.files) {
    lines.push(`| \`${f.file}\` | ${f.testCount} | ${f.assertionCount} | ${f.flaggedCount} |`);
  }
  lines.push("");
  for (const f of report.files) {
    lines.push(`## \`${f.file}\` (${f.testCount} tests, ${f.assertionCount} assertions)`);
    for (const a of f.assertions) {
      const tag = a.needsCheck ? "CHECK" : "MATCH";
      const matchRef = a.bestMatch
        ? `\`${a.bestMatch.file}:${a.bestMatch.line}\` (${a.bestScore})`
        : "none";
      const miss = a.missingTokens.length
        ? ` missing=[${a.missingTokens.slice(0, 6).join(", ")}]`
        : "";
      lines.push(
        `- [${tag}] L${a.line} (${a.testTitle}) :: \`${a.source.slice(0, 140)}\` -> ${matchRef}${miss}`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name, def = null) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : def;
  };
  const root = resolve(flag("repo", DEFAULT_ROOT));
  const baseRef = flag("base", "origin/main");
  const headRef = flag("head", null);
  const pathPrefix = flag("prefix", null);
  const outJson = flag("out-json", null);
  const outMd = flag("out-md", null);

  const report = auditRemovedAssertions({ root, baseRef, headRef, pathPrefix });
  if (outJson) {
    const abs = resolve(outJson);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify(report, null, 2));
  }
  if (outMd) {
    const abs = resolve(outMd);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, formatMarkdown(report));
  }
  console.log(
    JSON.stringify(
      {
        deletedFileCount: report.deletedFileCount,
        keptFileCount: report.keptFileCount,
        totalTests: report.totalTests,
        totalAssertions: report.totalAssertions,
        reviewFlagged: report.reviewFlagged,
        perFile: report.files.map((f) => ({
          file: f.file,
          tests: f.testCount,
          assertions: f.assertionCount,
          flagged: f.flaggedCount,
        })),
      },
      null,
      2,
    ),
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
