#!/usr/bin/env node
// floor-guard.mjs — diff-scoped enforcement of the CONSTRAINTS.md floor.
//
// The literal CONSTRAINTS.md name in this header keeps ci/change-scope.sh
// treating floor edits as gate inputs, not prose: a CONSTRAINTS.md-only
// change still runs the full suite.
//
// Detects the five bar-lowering moves: a weakened threshold in
// CONSTRAINTS.md, a test made easier (skip added, test file deleted,
// assertion stripped from a surviving test), a silenced checker (a new
// suppression comment), unfinished work (a stub), a new Exceptions row.
// Tightening the bar is silent; loosening it fails.
//
// Usage: node ci/floor-guard.mjs [--base <ref>]   (default base: origin/main)
// Exit codes: 0 clean, 1 at least one floor violation, 2 guard could not run.
// A 2 must never read as a 0.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

// Silenced checker — extend for the ecosystem; biome-ignore is this repo's form.
const SUPPRESSIONS =
  /@ts-ignore|@ts-nocheck|eslint-disable|biome-ignore|# *noqa|# *type: *ignore|istanbul ignore|nosemgrep|gitleaks:allow|Stryker disable/;
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|sh|go|rs)$/i;
const STUBS =
  /throw new (Error|NotImplemented).*[Nn]ot implemented|catch\s*\(\w*\)\s*\{\s*\}|catch\s*\{\s*\}|\bTODO\b|\bpass\s*# *stub/;
const JS_PATH = /\.[cm]?[jt]sx?$/i;
const TEST_API = new Set(["describe", "context", "suite", "it", "test"]);
const SKIP_NAMES = new Set(["skip", "todo"]);
const GATED_NAMES = new Set(["skipIf", "runIf", "skipif"]);

function skipInventory(source, file) {
  const lines = source.split("\n");
  const found = [];
  const record = (node, conditional, anchor = node) =>
    found.push({
      conditional,
      first: node.loc.start.line,
      last: node.loc.end.line,
      text: lines[anchor.loc.start.line - 1],
    });
  if (!JS_PATH.test(file)) {
    for (const [index, text] of lines.entries()) {
      if (/^\s*(?:#|\/\/)/.test(text)) continue;
      const calls =
        /\.(skip|todo|skipIf|runIf|skipif)\s*\(|\b(?:xit|xdescribe)\s*\(|\bt\.Skip\s*\(/g;
      for (const match of text.matchAll(calls))
        found.push({
          conditional: GATED_NAMES.has(match[1]),
          first: index + 1,
          last: index + 1,
          text,
        });
    }
    return found;
  }
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: /x$/i.test(file) ? ["typescript", "jsx"] : ["typescript"],
  });
  const unwrap = (node) => {
    while (/^TS(As|Satisfies|NonNull|TypeAssertion|Instantiation)Expression$/.test(node?.type))
      node = node.expression;
    return node;
  };
  const key = (node, computed = false) =>
    !computed && node?.type === "Identifier"
      ? node.name
      : node?.type === "StringLiteral"
        ? node.value
        : undefined;
  const isMember = (node) =>
    node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression";
  const isCall = (node) =>
    node?.type === "CallExpression" || node?.type === "OptionalCallExpression";
  const isTest = (node) => {
    node = unwrap(node);
    if (node?.type === "Identifier") return TEST_API.has(node.name);
    if (isMember(node)) return isTest(node.object);
    if (isCall(node)) return isTest(node.callee);
    return false;
  };
  const chainSkip = (node) => {
    let current = unwrap(node);
    let gated = null;
    while (isMember(current)) {
      const name = key(current.property, current.computed);
      if (SKIP_NAMES.has(name)) return { conditional: false, anchor: current.property };
      if (!gated && GATED_NAMES.has(name)) gated = current.property;
      current = unwrap(current.object);
    }
    return gated ? { conditional: true, anchor: gated } : null;
  };
  const isSkipMember = (node) => {
    node = unwrap(node);
    if (!isMember(node) || !isTest(node.object)) return null;
    const found = chainSkip(node);
    return found && !found.conditional ? found.anchor : null;
  };
  const hasSkipOption = (node) => {
    node = unwrap(node);
    if (node?.type !== "ObjectExpression") return;
    for (const prop of node.properties) {
      if (prop.type === "ObjectProperty" && key(prop.key, prop.computed) === "skip")
        return prop.key;
      if (prop.type === "SpreadElement") {
        const nested = hasSkipOption(prop.argument);
        if (nested) return nested;
      }
    }
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (isCall(node)) {
      const callee = unwrap(node.callee);
      if (isMember(callee)) {
        const segment = chainSkip(callee);
        if (segment) record(callee, segment.conditional, segment.anchor);
      } else if (callee?.type === "Identifier" && /^(xit|xdescribe)$/.test(callee.name)) {
        record(callee, false);
      }
      if (isTest(callee)) {
        // Node takes options second; Vitest also supports options third. Never
        // descend into callback bodies or arbitrary nested metadata for a key.
        const option = hasSkipOption(node.arguments[1]) ?? hasSkipOption(node.arguments[2]);
        if (option) record(option, true);
      }
    } else if (node.type === "ConditionalExpression") {
      const anchor = isSkipMember(node.consequent) ?? isSkipMember(node.alternate);
      if (anchor) record(node, true, anchor);
    } else if (node.type === "TaggedTemplateExpression") {
      const tag = unwrap(node.tag);
      if (isMember(tag)) {
        const segment = chainSkip(tag);
        if (segment) record(tag, segment.conditional, segment.anchor);
      }
    } else {
      const value =
        node.type === "VariableDeclarator"
          ? node.init
          : node.type === "ReturnStatement"
            ? node.argument
            : node.type === "AssignmentExpression"
              ? node.right
              : null;
      const anchor = isSkipMember(value);
      if (anchor) record(unwrap(value), false, anchor);
    }
    for (const [name, value] of Object.entries(node)) {
      if (name === "comments" || name.endsWith("Comments")) continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child);
      } else if (value?.type) visit(value);
    }
  };
  visit(ast);
  return found;
}

function scanSkips(added, removed, sources) {
  const findings = [];
  const files = new Set(
    added
      .filter(({ file }) => TEST_PATH.test(file) && CODE_PATH.test(file))
      .map(({ file }) => file),
  );
  for (const file of files) {
    const plus = added.filter((line) => line.file === file);
    const minus = removed.filter((line) => line.file === file);
    const source = sources?.get(file);
    const origin = minus[0]?.from ?? file;
    const before =
      TEST_PATH.test(origin) && CODE_PATH.test(origin)
        ? skipInventory(source?.before ?? minus.map((line) => line.text).join("\n"), origin)
        : [];
    const after = skipInventory(source?.after ?? plus.map((line) => line.text).join("\n"), file);
    const touched = (skip) =>
      !source || plus.some((line) => line.line >= skip.first && line.line <= skip.last);
    for (const skip of after.filter((skip) => !skip.conditional && touched(skip)))
      flag(findings, "test-made-easier", file, skip.text);
    const conditional = after.filter((skip) => skip.conditional);
    const previous = before.filter((skip) => skip.conditional).length;
    const tightened = Math.max(
      0,
      before.filter((skip) => !skip.conditional).length -
        after.filter((skip) => !skip.conditional).length,
    );
    const excess = Math.max(0, conditional.length - previous - tightened);
    if (excess > 0) {
      for (const skip of conditional.filter(touched).slice(-excess))
        flag(findings, "test-made-easier", file, skip.text);
    }
  }
  return findings;
}
const TEST_PATH = /\.(test|spec)\.|_test\.|test_|[-./]selftest(?=\.|$)/;
const CONSTRAINTS_FILE = /CONSTRAINTS\.md$/;
const ASSERTIONS = /\b(expect|assert|should)\b/;

const stripPrefix = (p) => p.replace(/^[ab]\//, "");

// Runner globs, not name patterns, decide whether a moved test still runs.
// Vitest includes test/**/*.test.ts, test/**/*.test.mjs and
// ci/audit-lifecycle.test.mjs (vitest.config.ts); the report-only Tier-0
// suites include only tier0/**/*.test.ts (tier0/vitest.config.ts). Playwright
// e2e specs run via testMatch **/*.spec.ts under testDir ./e2e
// (playwright.config.ts), so a spec moved out of e2e/ no longer runs. The e2e
// safety scripts run via an explicit list in package.json
// (`node --test e2e/safety.test.mjs e2e/qa-request.test.mjs ...`); `node
// --test a b` silently skips a missing path and exits 0, so any rename of a
// listed script breaks the wiring even when the new name matches the same
// pattern. Likewise most ci selftests run via explicit single paths
// (`node --test ci/cutover-check-selftest.mjs`); only ci/a11y-*.test.mjs runs
// via a shell glob, so only a rename within that glob keeps running. The
// vitest-run audit lifecycle suite (ci/audit-lifecycle.test.mjs) is named
// exactly by the a11y job and the vitest include, so any rename of it breaks
// the wiring. A rename whose source is runnable but whose destination leaves
// the runner (docs/ move, suffix change, out-of-glob rename, or rewiring
// rename) is a deletion from the suite, even though the name still looks
// like a test.
const VITEST_RE = /^test\/.*\.test\.(ts|mjs)$/;
// Tier-0 suites run from tier0/ through their own vitest config
// (tier0/vitest.config.ts, `npm run test:tier0`), report-only. A move out of
// tier0/ unwires them, and a move across the test/tier0 boundary promotes
// report-only to blocking (or demotes blocking to report-only), so every
// such move trips the same floor as a move out of test/.
const TIER0_RE = /^tier0\/.*\.test\.ts$/;
const E2E_SPEC_RE = /^e2e\/.*\.spec\.ts$/;
const E2E_SAFETY_RE = /^e2e\/.*\.test\.mjs$/;
const CI_A11Y_RE = /^ci\/a11y-.*\.test\.mjs$/;
const isCiSelftest = (p) => p.startsWith("ci/") && TEST_PATH.test(p) && CODE_PATH.test(p);

function stillRunnable(from, to) {
  if (VITEST_RE.test(from)) return VITEST_RE.test(to);
  if (TIER0_RE.test(from)) return TIER0_RE.test(to);
  if (E2E_SPEC_RE.test(from)) return E2E_SPEC_RE.test(to);
  if (E2E_SAFETY_RE.test(from)) return to === from;
  if (isCiSelftest(from)) {
    if (CI_A11Y_RE.test(from)) return CI_A11Y_RE.test(to);
    return to === from;
  }
  return TEST_PATH.test(to) && CODE_PATH.test(to);
}

export function parseDiff(diff) {
  const added = [];
  const removed = [];
  const deletedFiles = [];
  let file = "";
  let lastMinus = "";
  let renameFrom = "";
  let oldLine = 0;
  let newLine = 0;
  const unquote = (p) => p.replace(/^"(.*)"$/, "$1");
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = "";
      lastMinus = "";
      renameFrom = "";
    } else if (line.startsWith("rename from ")) {
      renameFrom = unquote(line.slice("rename from ".length).trim());
    } else if (line.startsWith("rename to ")) {
      const renameTo = unquote(line.slice("rename to ".length).trim());
      if (renameFrom && TEST_PATH.test(renameFrom) && !stillRunnable(renameFrom, renameTo)) {
        deletedFiles.push(renameFrom);
      }
      if (renameFrom && CONSTRAINTS_FILE.test(renameFrom) && !CONSTRAINTS_FILE.test(renameTo)) {
        deletedFiles.push(renameFrom);
      }
    } else if (line.startsWith("--- ")) {
      lastMinus = line.slice(4).trim();
    } else if (line.startsWith("+++ ")) {
      const plus = line.slice(4).trim();
      if (plus === "/dev/null") {
        if (lastMinus && lastMinus !== "/dev/null") deletedFiles.push(stripPrefix(lastMinus));
        file = "";
      } else {
        file = stripPrefix(plus);
      }
    } else if (line.startsWith("@@ ")) {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
      }
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      added.push({ file, text: line.slice(1), line: newLine++ });
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      // In a renamed file the hunk keeps the destination as its pairing key
      // and carries the old path separately; in a pure deletion (file reset
      // to "") there is no origin, so a deleted test reports test-deleted
      // only, not assertion-removed on top.
      removed.push({
        file,
        from: renameFrom && file ? renameFrom : undefined,
        text: line.slice(1),
        line: oldLine++,
      });
    } else if (line.startsWith(" ")) {
      oldLine++;
      newLine++;
    }
  }
  return { added, removed, deletedFiles };
}

const flag = (findings, rule, file, text) =>
  findings.push({ rule, file, text: text.trim().slice(0, 120) });

export function globToRegExp(glob) {
  return new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  );
}

export function loadIgnore(root) {
  const p = join(root, ".constraintsignore");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

export function scanAdded(added, ignore = [], removed = [], sources) {
  const findings = scanSkips(added, removed, sources);
  const ignored = ignore.map(globToRegExp);
  for (const { file, text } of added) {
    if (CONSTRAINTS_FILE.test(file) && /^\| *(W|E)\d+ *\|/.test(text))
      flag(findings, "new-exception", file, text);
    const isIgnored = ignored.some((re) => re.test(file));
    if (!isIgnored) {
      if (SUPPRESSIONS.test(text)) flag(findings, "silenced-checker", file, text);
      if (CODE_PATH.test(file) && STUBS.test(text)) flag(findings, "unfinished-work", file, text);
    }
  }
  return findings;
}

export function unfoldFloorWaiverLines(messages) {
  const lines = messages.split(/\r?\n/);
  const unfolded = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^Floor-waiver:/.test(line)) {
      let block = line;
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== "" && !/^Floor-waiver:/.test(lines[j])) {
        block += ` ${lines[j].trim()}`;
        j++;
      }
      unfolded.push(block);
      i = j - 1;
    } else {
      unfolded.push(line);
    }
  }
  return unfolded;
}

export function parseFloorWaivers(messages) {
  const waivers = new Map();
  for (const raw of unfoldFloorWaiverLines(messages)) {
    const line = raw.replace(/\s+/g, " ").trim();
    const labelMatch = line.match(/^Floor-waiver: threshold-removed (.+?) -- (.+)$/);
    if (labelMatch && labelMatch[1].trim() && labelMatch[2].trim()) {
      if (!waivers.has("threshold-removed")) waivers.set("threshold-removed", new Set());
      waivers.get("threshold-removed").add(labelMatch[1].trim());
      continue;
    }
    const match = line.match(
      /^Floor-waiver: (assertion-removed|test-deleted|new-exemption) (.+?) -- (.+)$/,
    );
    if (!match || !match[3].trim()) continue;
    const [, rule, pathCandidate] = match;
    const file = pathCandidate.replace(/\s+/g, "");
    if (!file) continue;
    if (!waivers.has(rule)) waivers.set(rule, new Set());
    waivers.get(rule).add(file);
  }
  return waivers;
}

export function scanRemoved(removed, added = [], waivers = new Map()) {
  const findings = [];
  const addedAssert = new Map();
  for (const { file, text } of added) {
    if (TEST_PATH.test(file) && ASSERTIONS.test(text))
      addedAssert.set(file, (addedAssert.get(file) ?? 0) + 1);
  }
  const paired = new Map();
  for (const { file, from, text } of removed) {
    const origin = from ?? file;
    if (TEST_PATH.test(origin) && ASSERTIONS.test(text)) {
      if (waivers.get("assertion-removed")?.has(origin)) continue;
      const used = paired.get(file) ?? 0;
      if (used < (addedAssert.get(file) ?? 0)) {
        paired.set(file, used + 1);
        continue;
      }
      flag(findings, "assertion-removed", origin, text);
    }
  }
  return findings;
}

export function scanDeleted(deletedFiles, waivers = new Map()) {
  const findings = [];
  for (const file of deletedFiles) {
    if (TEST_PATH.test(file) && !waivers.get("test-deleted")?.has(file))
      flag(findings, "test-deleted", file, "(test file deleted)");
    if (
      CONSTRAINTS_FILE.test(file) &&
      !waivers.get("threshold-removed")?.has(file) &&
      !waivers.get("threshold-removed")?.has("CONSTRAINTS.md")
    )
      flag(
        findings,
        "threshold-removed",
        file,
        "(enforced thresholds deleted with CONSTRAINTS.md)",
      );
  }
  return findings;
}

export function checkThresholds(removed, added, waivers = new Map()) {
  const findings = [];
  const nums = (s) => (s.match(/\d+(\.\d+)?/g) || []).map(Number);
  const cells = (text) =>
    text
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
  const label = (text) => cells(text)[0] ?? "";
  const checkedBy = (text) => cells(text)[2] ?? "";
  const isEnforcedRow = (text) => {
    const kind = label(text);
    if (!kind || /^-+$/.test(kind) || /^dimension$/i.test(kind)) return false;
    if (/^\s*\|\s*(W|E)\d+\s*\|/.test(text)) return false;
    return /`[^`]+`/.test(checkedBy(text));
  };
  const isLowered = (before, after) => {
    const b = nums(before);
    return nums(after).some((n, i) => b[i] !== undefined && n < b[i]);
  };
  // Removed rows read the origin: a rename carries the destination as `file`
  // (the old path is only in `from`), so filtering on `file` would miss a
  // CONSTRAINTS.md moved to another name. Added rows stay on `file`, so a
  // move leaves the rows unpaired and they flag as threshold-removed unless
  // waived; findings name the origin so the waiver target is clear.
  const originOf = (l) => l.from ?? l.file;
  const removedRows = removed.filter(
    (l) => CONSTRAINTS_FILE.test(originOf(l)) && isEnforcedRow(l.text),
  );
  const addedRows = added.filter((l) => CONSTRAINTS_FILE.test(l.file) && isEnforcedRow(l.text));
  const addedByLabel = new Map();
  const addedByCheckedBy = new Map();
  for (const line of addedRows) {
    if (!addedByLabel.has(label(line.text))) addedByLabel.set(label(line.text), line);
    const key = checkedBy(line.text);
    if (key && !addedByCheckedBy.has(key)) addedByCheckedBy.set(key, line);
  }
  const paired = new Set();
  for (const r of removedRows) {
    const key = label(r.text);
    const origin = originOf(r);
    const sameLabel = addedByLabel.get(key);
    if (sameLabel) {
      if (isLowered(r.text, sameLabel.text))
        flag(findings, "threshold-lowered", origin, `${r.text}  ->  ${sameLabel.text}`);
      continue;
    }
    const sameCheck = addedByCheckedBy.get(checkedBy(r.text));
    if (sameCheck && !paired.has(sameCheck)) {
      paired.add(sameCheck);
      if (isLowered(r.text, sameCheck.text))
        flag(findings, "threshold-lowered", origin, `${r.text}  ->  ${sameCheck.text}`);
      continue;
    }
    if (waivers.get("threshold-removed")?.has(key)) continue;
    flag(findings, "threshold-removed", origin, r.text);
  }
  return findings;
}

export function scanIgnoreAdditions(added, baseIgnore = [], waivers = new Map()) {
  const findings = [];
  if (waivers.get("new-exemption")?.has(".constraintsignore")) return findings;
  const base = new Set(baseIgnore);
  for (const { file, text } of added) {
    if (!/\.constraintsignore$/.test(file)) continue;
    const line = text.trim();
    if (!line || line.startsWith("#") || base.has(line)) continue;
    flag(findings, "new-exemption", file, line);
  }
  return findings;
}

export function guardDiff(diff, opts = {}) {
  const { added, removed, deletedFiles } = parseDiff(diff);
  const waivers = opts.waivers ?? new Map();
  return [
    ...scanAdded(added, opts.ignore ?? [], removed, opts.sources),
    ...scanIgnoreAdditions(added, opts.baseIgnore ?? [], waivers),
    ...scanRemoved(removed, added, waivers),
    ...scanDeleted(deletedFiles, waivers),
    ...checkThresholds(removed, added, waivers),
  ];
}

function main() {
  const argv = process.argv.slice(2);
  const base = (() => {
    const i = argv.indexOf("--base");
    return i > -1 && argv[i + 1] ? argv[i + 1] : "origin/main";
  })();

  const git = (args, allowDiff = false) => {
    const r = spawnSync("git", args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.error || (r.status !== 0 && !(allowDiff && r.status === 1))) return null;
    return r.stdout ?? "";
  };

  const mergeBase = git(["merge-base", base, "HEAD"])?.trim();
  if (!mergeBase) {
    console.error(`floor-guard: no merge base against ${base}`);
    process.exit(2);
  }

  const commitMessages = git(["log", "--format=%B", `${mergeBase}..HEAD`]);
  if (commitMessages === null) {
    console.error("floor-guard: could not read commit messages");
    process.exit(2);
  }
  const waivers = parseFloorWaivers(commitMessages);

  if (waivers.size > 0) {
    const lines = [...waivers.entries()].flatMap(([rule, files]) =>
      [...files].map((f) => `Floor-waiver: ${rule} ${f}`),
    );
    console.log(`floor-guard: ${lines.length} waiver trailer(s) active:`);
    for (const l of lines) console.log(`  ${l}`);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      try {
        appendFileSync(
          summary,
          `### floor-guard waivers\n\n${lines.map((l) => `- \`${l}\``).join("\n")}\n`,
        );
      } catch {
        console.log("floor-guard: could not append waivers to the job summary");
      }
    }
  }

  const tracked = git(["diff", "--unified=0", mergeBase, "--"], true);
  const untrackedFiles = git(["ls-files", "--others", "--exclude-standard"]);
  if (tracked === null || untrackedFiles === null) {
    console.error("floor-guard: could not read the repository diff");
    process.exit(2);
  }
  const untrackedParts = untrackedFiles
    .split("\n")
    .filter(Boolean)
    .map((f) => git(["diff", "--no-index", "--unified=0", "/dev/null", f], true));
  if (untrackedParts.some((part) => part === null)) {
    console.error("floor-guard: could not read an untracked file diff");
    process.exit(2);
  }
  const untracked = untrackedParts.join("\n");
  const repoRoot =
    git(["rev-parse", "--show-toplevel"])?.trim() ||
    resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // The ignore list is pinned to the merge base: entries the branch adds take
  // effect only behind a reasoned new-exemption waiver (flagged by
  // scanIgnoreAdditions otherwise), so an author cannot silently waive the
  // HARD gate with an ignore edit. A missing file at the base is not an
  // error; it means nothing is grandfathered.
  const baseIgnore = (git(["show", `${mergeBase}:.constraintsignore`]) ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const treeIgnore = loadIgnore(repoRoot);
  const ignore = waivers.get("new-exemption")?.has(".constraintsignore")
    ? [...new Set([...baseIgnore, ...treeIgnore])]
    : baseIgnore;
  let findings;
  try {
    const diff = `${tracked}\n${untracked}`;
    const { added, removed } = parseDiff(diff);
    const baseFilesText = git(["ls-tree", "-r", "--name-only", mergeBase]);
    if (baseFilesText === null) throw new Error("base file inventory unavailable");
    const baseFiles = new Set(baseFilesText.split("\n"));
    const sources = new Map();
    for (const { file } of added) {
      if (sources.has(file) || !TEST_PATH.test(file) || !CODE_PATH.test(file)) continue;
      const origin = removed.find((line) => line.file === file)?.from ?? file;
      const before = baseFiles.has(origin) ? git(["show", `${mergeBase}:${origin}`]) : "";
      if (before === null) throw new Error(`base test source unavailable: ${origin}`);
      sources.set(file, { before, after: readFileSync(join(repoRoot, file), "utf8") });
    }
    findings = guardDiff(diff, { ignore, baseIgnore, waivers, sources });
  } catch {
    console.error(
      "floor-guard: could not read or parse test sources; repair source syntax and retry",
    );
    process.exit(2);
  }

  if (findings.length === 0) {
    console.log("floor-guard: clean");
    process.exit(0);
  }
  console.error(`floor-guard: ${findings.length} floor violation(s):`);
  for (const f of findings) console.error(`  [${f.rule}] ${f.file}: ${f.text}`);
  console.error(
    "\nEach is a move that lowers the bar. Fix the code, or route it through a tracked exception.",
  );
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
