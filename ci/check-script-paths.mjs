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
const COMMAND_FILE = /^(?:Makefile|scripts\/[^/]+\.sh|\.github\/(?:workflows|actions)\/.+\.ya?ml)$/;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const files = (ref ? git("ls-tree", "-r", "--name-only", ref) : git("ls-files")).split("\n");
const tracked = new Set(files);
const exists = (path) => (ref ? tracked.has(path) : existsSync(path));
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

if (problems.size) {
  for (const p of problems) console.error(p);
  console.error("Restore the file, or delete or fix the command that names it.");
  process.exit(1);
}
console.log(`script paths: ok (${sources.length} commands and files checked)`);
