// Select the XFS qualification proofs a pull request can affect. Reads the
// NUL-separated `git diff --name-only base...head` list on stdin and prints
// `xfs_fixture=` and `live_socket=` flags. The live socket inputs include the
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
  /^(\.npmrc|package(-lock)?\.json|web\/\.npmrc|web\/package(-lock)?\.json|wrangler[^/]*\.jsonc|web\/wrangler[^/]*\.jsonc|drizzle\/.*|migrations\.lock|src\/live\/.*|web\/scripts\/.*|web\/src\/hooks[^/]*|web\/svelte\.config\.[^/]*|tsconfig[^/]*\.json|web\/tsconfig[^/]*\.json|public\/favicon\.ico|web\/vite\.config\.[^/]*|drizzle\.config\.ts|ci\/kit-worker-e2e\.mjs|ci\/kit-worker-installed-output\.[^/]*|ci\/kit-worker-loopback\.[^/]*|ci\/xfs-qualification-fixture\.sh|ci\/disposable-runtime-role\.sql)$/s;

// The live facade profile in web/scripts/kit-facade-compiler.mjs, and the
// socket proof's own harness.
const LIVE_ENTRIES = [
  "src/live/socket-route.ts",
  "src/live/guild-hub.ts",
  "src/kit-worker-facade.ts",
  "ci/kit-live-socket.mjs",
  "ci/fixtures/kit-live-fanout.mjs",
  "ci/fixtures/kit-live-source.mjs",
  "ci/kit-worker-installed-output.mjs",
  "ci/kit-worker-loopback.mjs",
  "ci/fixtures/kit-worker-lifecycle.mjs",
  "lib/loopback-hosts.mjs",
  "ci/parity/fixture.mjs",
];

// Static and dynamic imports, re-exports, and `new URL("./x", import.meta.url)`.
const IMPORT = /(?:\bfrom|\bimport|\bnew URL)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts"];

// A missing target still counts as an input: deleting a file the socket
// proof loads must select the proof.
function importTargets(from, specifier) {
  const target = normalize(join(dirname(from), specifier));
  const candidates = EXTENSIONS.map((extension) => target + extension);
  const found = candidates.find((candidate) => {
    const path = join(root, candidate);
    return existsSync(path) && statSync(path).isFile();
  });
  return found ? [found] : candidates;
}

function importClosure(entries) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file) || relative(".", file).startsWith("..")) continue;
    seen.add(file);
    const path = join(root, file);
    if (!/\.(ts|tsx|mjs|js)$/.test(file) || !existsSync(path)) continue;
    for (const [, specifier] of readFileSync(path, "utf8").matchAll(IMPORT)) {
      pending.push(...importTargets(file, specifier));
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

const changed = readFileSync(0, "utf8").split("\0");
if (changed.at(-1) === "") changed.pop();
if (changed.some((name) => name === "")) throw new Error("empty path in the changed-file list");
for (const [name, selected] of Object.entries(selectProofs(changed))) {
  console.log(`${name}=${selected}`);
}
