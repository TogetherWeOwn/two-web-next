#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

const ref = process.argv[2];
const ROOTS = "ci|bin|scripts|test|e2e|tier0|tools|spike|lib|sg-rules|sg-tests|\\.github/scripts";
const EXT = "mjs|cjs|jsonc|json|js|tsx|ts|sh|py|sql";
const PATH = new RegExp(
  `(?:^|[\\s"'=(])((?:\\.{1,2}/)*)((?:${ROOTS})/[\\w./@-]+\\.(?:${EXT}))(?![\\w.])`,
  "g",
);
const LOCAL = "(?!<?(?:[a-z][a-z\\d+.-]*:|[#/]))<?([^)\\s#?>]+)";
const LINK = new RegExp(`\\]\\(${LOCAL}|^ {0,3}\\[[^\\]]+\\]:\\s+${LOCAL}`, "gim");
// The stack from #3590 to #3593 edits these lines. Fixing them before it lands would conflict.
const PENDING = new Set([
  "docs/config.md links to docs/kit-route-map.md",
  "docs/cutover-gates.md links to docs/cutover-migration-ledger.md",
  "docs/cutover-rollback.md links to .github/workflows/db-migrate.yml",
  "docs/cutover-rollback.md links to docs/cutover-migration-ledger.md",
  "docs/runbook.md links to .github/workflows/db-migrate.yml",
]);
const COMMAND_FILE = /^(?:Makefile|scripts\/[^/]+\.sh|\.github\/(?:workflows|actions)\/.+\.ya?ml)$/;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const files = (ref ? git("ls-tree", "-rt", "--name-only", ref) : git("ls-files")).split("\n");
const tracked = new Set(files);
const exists = (path) => (ref ? tracked.has(path.replace(/\/$/, "")) : existsSync(path));
const read = (path) => {
  if (!tracked.has(path)) return null;
  return ref ? git("show", `${ref}:${path}`) : readFileSync(path, "utf8");
};

const sources = [];
for (const pkg of ["package.json", "web/package.json"]) {
  const text = read(pkg);
  if (!text) continue;
  for (const [name, command] of Object.entries(JSON.parse(text).scripts ?? {})) {
    sources.push({ where: `${pkg} script "${name}"`, text: command, dir: posix.dirname(pkg) });
  }
}
for (const file of files.filter((f) => COMMAND_FILE.test(f))) {
  sources.push({ where: file, text: read(file), dir: "." });
}

const problems = new Set();
for (const { where, text, dir } of sources) {
  for (const [, up, path] of text.matchAll(PATH)) {
    const target = posix.normalize(posix.join(dir, up, path));
    if (!exists(target)) problems.add(`${where} runs ${target}, which does not exist.`);
  }
}

/** Drops fenced code. Only a bare run of the same marker, at least as long, closes a fence. */
function withoutFences(text) {
  let open;
  const prose = text.split("\n").filter((line) => {
    const [, space, marker] = /^([ \t]*)(`{3,}(?!.*`)|~{3,})/.exec(line) ?? [];
    if (!open && !marker) return true;
    const indent = space?.replaceAll("\t", "    ").length;
    const bare = line.trim() === marker;
    if (!open) open = { marker, indent };
    else if (bare && marker.startsWith(open.marker) && indent < open.indent + 4) open = undefined;
    return false;
  });
  return prose.join("\n");
}

const docs = files.filter((file) => file.endsWith(".md"));
for (const file of docs) {
  const prose = withoutFences(read(file)).replace(/`[^`\n]*`/g, "");
  for (const [, inline, reference] of prose.matchAll(LINK)) {
    const target = posix.join(posix.dirname(file), decodeURIComponent(inline ?? reference));
    const link = `${file} links to ${target}`;
    if (!exists(target) && !PENDING.has(link)) problems.add(`${link}, which does not exist.`);
  }
}

if (problems.size) {
  for (const p of problems) console.error(p);
  console.error("Restore the file, or delete or fix the command or link that names it.");
  process.exit(1);
}
console.log(
  `script paths: ok (${sources.length} commands and files, ${docs.length} documents checked)`,
);
