// Select the XFS qualification proofs a pull request can affect.
//   node ci/xfs-qualification-scope.mjs <pulls-files.json> <changed_files>
// The JSON is `gh api --paginate --slurp` output of the pull request files
// API, which lists the PR's own changes (merge base to head) with both sides
// of a rename. It prints `xfs_fixture=` and `live_socket=` flags and exits
// non-zero when the listing is incomplete. The live socket inputs include the
// relative import closure of the Worker live entry points and the socket
// harness, so a new import is covered without editing a list here.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SELF = [".github/workflows/xfs-qualification.yml", "ci/xfs-qualification-scope.mjs"];

const XFS_FIXTURE =
  /^(ci\/xfs-qualification-fixture[^/]*|ci\/kit-lock-xfs\.test\.mjs|web\/scripts\/kit-lock[^/]*)$/;

const LIVE_SOCKET =
  /^(\.npmrc|package(-lock)?\.json|web\/\.npmrc|web\/package(-lock)?\.json|wrangler[^/]*\.jsonc|web\/wrangler[^/]*\.jsonc|drizzle\/.*|migrations\.lock|src\/live\/.*|web\/scripts\/.*|web\/src\/hooks[^/]*|web\/svelte\.config\.[^/]*|web\/vite\.config\.[^/]*|drizzle\.config\.ts|ci\/kit-worker-e2e\.mjs|ci\/kit-worker-installed-output\.[^/]*|ci\/kit-worker-loopback\.[^/]*|ci\/xfs-qualification-fixture\.sh|ci\/disposable-runtime-role\.sql)$/s;

// The live facade profile in web/scripts/kit-facade-compiler.mjs, and the
// socket proof's own harness.
const LIVE_ENTRIES = [
  "src/live/socket-route.ts",
  "src/live/guild-hub.ts",
  "src/kit-worker-facade.ts",
  "ci/kit-live-socket.mjs",
  "ci/fixtures/kit-live-fanout.mjs",
  "ci/kit-worker-installed-output.mjs",
  "ci/kit-worker-loopback.mjs",
  "ci/fixtures/kit-worker-lifecycle.mjs",
  "lib/loopback-hosts.mjs",
  "ci/parity/fixture.mjs",
];

const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts"];

function resolveImport(from, specifier) {
  const target = normalize(join(dirname(from), specifier));
  for (const extension of EXTENSIONS) {
    const candidate = target + extension;
    const path = join(root, candidate);
    if (existsSync(path) && statSync(path).isFile()) return candidate;
  }
  return undefined;
}

function importClosure(entries) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    const path = join(root, file);
    if (!existsSync(path)) continue;
    seen.add(file);
    if (!/\.(ts|tsx|mjs|js)$/.test(file)) continue;
    for (const [, specifier] of readFileSync(path, "utf8").matchAll(IMPORT)) {
      const resolved = resolveImport(file, specifier);
      if (resolved && !relative(".", resolved).startsWith("..")) pending.push(resolved);
    }
  }
  return seen;
}

function selectProofs(changed) {
  if (changed.some((file) => SELF.includes(file))) {
    return { xfs_fixture: true, live_socket: true };
  }
  const live = importClosure(LIVE_ENTRIES);
  return {
    xfs_fixture: changed.some((file) => XFS_FIXTURE.test(file)),
    live_socket: changed.some((file) => LIVE_SOCKET.test(file) || live.has(file)),
  };
}

const [listing, expected] = process.argv.slice(2);
const files = JSON.parse(readFileSync(listing, "utf8")).flat();
if (!/^\d+$/.test(expected ?? "") || files.length !== Number(expected)) {
  throw new Error(`listed ${files.length} changed files, the pull request reports ${expected}`);
}
const changed = files.flatMap(({ filename, previous_filename }) =>
  [filename, previous_filename].filter((name) => typeof name === "string"),
);
for (const [name, selected] of Object.entries(selectProofs(changed))) {
  console.log(`${name}=${selected}`);
}
