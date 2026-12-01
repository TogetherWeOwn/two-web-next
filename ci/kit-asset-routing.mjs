// Kit Worker asset routing. Kit's deployed configs set
// `assets.run_worker_first: false`: a request for a file that exists in the
// asset directory (Kit's /_app output and the files copied from public/) is
// served by Cloudflare's asset layer with web/_headers, without the Worker.
// Every other request, including a missing /_app chunk or font, still runs the
// Worker and gets its no-store branded 404.
//
// That is safe only while no asset can answer a path the Worker owns. The
// asset layer's html_handling also maps /x to x.html or x/index.html, so
// public/ must hold only plain static files: no HTML, no extensionless names,
// and nothing at a route the route inventory declares. The production deploy
// gate and test/kit-staging-rollout.test.ts enforce that against the
// candidate checkout.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));

/** The reviewed `assets.run_worker_first` value for the Kit Worker. */
export const KIT_RUN_WORKER_FIRST = false;

// Static types the site ships from public/. Anything else needs review here.
const STATIC_EXTENSION = /\.(?:css|js|woff2|png|svg|ico|webmanifest|txt)$/;

/** Sorted URL paths of every file in public/. */
export function publicAssetPaths(root = join(repo, "public")) {
  const out = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`public/ must hold regular files: ${entry.name}`);
    out.push(`/${relative(root, join(entry.parentPath, entry.name)).split(sep).join("/")}`);
  }
  return out.sort();
}

/** Exact (non-wildcard) route templates as anchored, case-insensitive patterns. */
function routePatterns(inventory) {
  return inventory
    .map(({ path }) => path)
    .filter((path) => !path.includes("*"))
    .map((path) => {
      const source = path
        .split("/")
        .map((part) =>
          part.startsWith(":") ? "[^/]+" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
        )
        .join("/");
      return { path, pattern: new RegExp(`^${source}/?$`, "i") };
    });
}

/** First path segments the Worker owns: route inventory plus Kit route dirs. */
function reservedSegments(inventory, kitRouteDirs) {
  const segments = inventory.map(({ path }) => path.split("/")[1] ?? "");
  return new Set(
    [...segments, ...kitRouteDirs]
      .filter((segment) => segment && !/^[*:[(]/.test(segment))
      .map((segment) => segment.toLowerCase()),
  );
}

/**
 * Throws unless every public/ file is a plain static asset that cannot answer
 * a Worker path. `inventory` is test/fixtures/route-inventory.json and
 * `kitRouteDirs` the directory names under web/src/routes. A file may not sit
 * at, or under, any first segment the Worker owns (/api/..., /robots.txt).
 */
export function assertEdgeServablePublicFiles(paths, inventory, kitRouteDirs = []) {
  const routes = routePatterns(inventory);
  const reserved = reservedSegments(inventory, kitRouteDirs);
  for (const path of paths) {
    if (!/^\/[\w./-]+$/.test(path) || path.startsWith("/_app/") || path.includes("/.")) {
      throw new Error(`Unsupported public asset path: ${path}`);
    }
    if (!STATIC_EXTENSION.test(path)) {
      throw new Error(`public/ file is not a reviewed static type: ${path}`);
    }
    const owner = routes.find(({ pattern }) => pattern.test(path));
    if (owner) throw new Error(`public/ file ${path} would shadow the route ${owner.path}`);
    const segment = path.split("/")[1].toLowerCase();
    if (reserved.has(segment))
      throw new Error(`public/ file ${path} is inside the Worker namespace /${segment}`);
  }
}

/** Reads public/ and the route inventory from one checkout and checks them. */
export function assertCheckoutEdgeAssets(root = repo) {
  // Kit's static dir would also land in the asset directory, unreviewed.
  if (existsSync(join(root, "web/static"))) throw new Error("web/static is not edge-reviewed");
  const inventory = JSON.parse(
    readFileSync(join(root, "test/fixtures/route-inventory.json"), "utf8"),
  );
  const kitRouteDirs = readdirSync(join(root, "web/src/routes"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assertEdgeServablePublicFiles(publicAssetPaths(join(root, "public")), inventory, kitRouteDirs);
}
