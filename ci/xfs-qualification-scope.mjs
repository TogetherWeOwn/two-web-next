// Select the XFS qualification proofs a pull request can affect. Reads the
// NUL-separated changed-file list on stdin and prints `xfs_fixture=` and
// `live_socket=` flags. The live socket inputs include the relative import
// closure of the Worker live entry points, so a new import is covered without
// editing a list here.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SELF = [".github/workflows/xfs-qualification.yml", "ci/xfs-qualification-scope.mjs"];

const XFS_FIXTURE =
  /^(ci\/xfs-qualification-fixture[^/]*|ci\/kit-lock-xfs\.test\.mjs|web\/scripts\/kit-lock[^/]*)$/;

const LIVE_SOCKET =
  /^(\.npmrc|package(-lock)?\.json|web\/\.npmrc|web\/package(-lock)?\.json|wrangler[^/]*\.jsonc|web\/wrangler[^/]*\.jsonc|drizzle\/.*|migrations\.lock|src\/live\/.*|web\/scripts\/.*|web\/src\/hooks[^/]*|web\/svelte\.config\.[^/]*|ci\/kit-worker-e2e\.mjs|ci\/kit-worker-installed-output\.[^/]*|ci\/kit-worker-loopback\.[^/]*|ci\/xfs-qualification-fixture\.sh|ci\/disposable-runtime-role\.sql)$/s;

// The live facade profile in web/scripts/kit-facade-compiler.mjs, and the
// socket proof's own harness.
const LIVE_ENTRIES = [
  "src/live/socket-route.ts",
  "src/live/guild-hub.ts",
  "src/kit-worker-facade.ts",
  "ci/kit-live-socket.mjs",
  "ci/fixtures/kit-live-fanout.mjs",
];

const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts"];

function resolveImport(from, specifier, base) {
  const target = normalize(join(dirname(from), specifier));
  for (const extension of EXTENSIONS) {
    const candidate = target + extension;
    const path = join(base, candidate);
    if (existsSync(path) && statSync(path).isFile()) return candidate;
  }
  return undefined;
}

function importClosure(entries, base = root) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    const path = join(base, file);
    if (!existsSync(path)) continue;
    seen.add(file);
    if (!/\.(ts|tsx|mjs|js)$/.test(file)) continue;
    for (const [, specifier] of readFileSync(path, "utf8").matchAll(IMPORT)) {
      const resolved = resolveImport(file, specifier, base);
      if (resolved && !relative(".", resolved).startsWith("..")) pending.push(resolved);
    }
  }
  return seen;
}

function selectProofs(changed, base = root) {
  if (changed.some((file) => SELF.includes(file))) {
    return { xfs_fixture: true, live_socket: true };
  }
  const live = importClosure(LIVE_ENTRIES, base);
  return {
    xfs_fixture: changed.some((file) => XFS_FIXTURE.test(file)),
    live_socket: changed.some((file) => LIVE_SOCKET.test(file) || live.has(file)),
  };
}

const changed = readFileSync(0, "utf8").split("\0").filter(Boolean);
for (const [name, selected] of Object.entries(selectProofs(changed))) {
  console.log(`${name}=${selected}`);
}
