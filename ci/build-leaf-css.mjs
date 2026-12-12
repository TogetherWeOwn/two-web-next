#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packCss } from "./css-dictionary.mjs";

const script = fileURLToPath(import.meta.url);
const candidateRoot = process.argv[1] === script ? process.argv[2] : undefined;
const repoRoot = resolve(candidateRoot ?? join(dirname(script), ".."));
const SOURCES = [
  "public/styles.css",
  "public/theme-tokens.css",
  "public/theme.css",
  "web/src/lib/site-header.css",
];
const OUT = "src/leaf-critical-css.ts";

export function build() {
  const css = SOURCES.map((entry) => readFileSync(join(repoRoot, entry), "utf8")).join("\n");
  if (/<\/style/i.test(css)) {
    throw new Error("refusing to inline CSS containing a closing style tag");
  }
  const sha256 = createHash("sha256").update(css, "utf8").digest("base64");
  const encoded = css.length <= 100_000 && !/[\u0080-Ï]/u.test(css) ? packCss(css) : null;
  const initializer = encoded
    ? `decodeCssDictionary(${JSON.stringify(encoded.packed)}, ${JSON.stringify(encoded.dictionary)})`
    : JSON.stringify(css);
  const text =
    `// GENERATED from ${SOURCES.join(", ")} — do not hand-edit.\n` +
    `// Regen: node ci/build-leaf-css.mjs (drift is pinned by test/leaf-css-drift.test.ts).\n` +
    (encoded ? `import { decodeCssDictionary } from "./css-dictionary";\n` : "") +
    `export const LEAF_CRITICAL_CSS: string =\n  ${initializer};\n` +
    `export const LEAF_CRITICAL_CSS_SHA256: string = ${JSON.stringify(sha256)};\n`;
  return { text, sha256 };
}

const { text, sha256 } = build();
const output = join(repoRoot, OUT);
const temporary = `${output}.${randomUUID()}.tmp`;
let fd = openSync(temporary, "wx");
try {
  writeFileSync(fd, text);
  closeSync(fd);
  fd = undefined;
  renameSync(temporary, output);
} finally {
  if (fd !== undefined) closeSync(fd);
  rmSync(temporary, { force: true });
}
console.log(`${OUT}: ${text.length} chars, sha256 ${sha256}`);
