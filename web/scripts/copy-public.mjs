import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("..", import.meta.url));
const src = join(web, "..", "public");
const build = join(web, ".svelte-kit");
const dest = join(build, "cloudflare");
const client = join(dest, "client");
const worker = join(dest, "worker");
const entry = readFileSync(join(worker, "index.js"), "utf8");
const serverImport = "import { server } from './server.js';";
assert.ok(entry.startsWith(`${serverImport}\n`), "unexpected Cloudflare adapter entry");
assert.ok(lstatSync(join(worker, "server.js")).isFile(), "missing Cloudflare adapter server");

const deployPath = join(web, ".wrangler/deploy/config.json");
const deploy = JSON.parse(readFileSync(deployPath, "utf8"));
assert.equal(deploy.configPath, "../../.svelte-kit/cloudflare/worker/wrangler.json");
const config = JSON.parse(readFileSync(join(worker, "wrangler.json"), "utf8"));
assert.equal(config.main, "index.js");
assert.equal(config.assets.directory, "../client");
assert.equal(config.assets.binding, "ASSETS");
assert.equal(config.assets.run_worker_first, true);
assert.equal(config.no_bundle, true);
assert.deepEqual(config.rules, [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }]);
const ignored = readFileSync(join(client, ".assetsignore"), "utf8").split(/\r?\n/);
assert.ok(ignored.includes("_worker.js"), "asset inventory must exclude the Worker entry");

const files = readdirSync(src);
const clashes = files.filter((name) => name === "_worker.js" || existsSync(join(client, name)));
if (clashes.length > 0)
  throw new Error(`public/ entries clash with Kit output: ${clashes.join(", ")}`);

const runtime = join(build, "cloudflare-tmp");
const scratch = mkdtempSync(join(build, "cloudflare-layout-"));
try {
  for (const name of files) {
    cpSync(join(src, name), join(client, name), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }
  const control = new Set(["_headers", ".assetsignore"]);
  const kitPaths = [];
  for (const entry of readdirSync(client, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const name = relative(client, join(entry.parentPath, entry.name)).split(sep).join("/");
    const kit = name.startsWith("_app/") && !/\.html?$/i.test(name);
    if (kit) kitPaths.push(`/${name}`);
    else if (!control.has(name) && !existsSync(join(src, name)))
      throw new Error(`unreviewed edge asset in the Kit output: ${name}`);
  }
  // The adapter treats every immutable URL as a hit. Only delegate files
  // emitted by this build, in both the preview and deployed entry points.
  const generated = /pathname === version_file \|\|\s+pathname\.startsWith\(immutable\)/;
  assert.match(entry, generated, "unexpected Cloudflare adapter asset check");
  const respond = "return await server.respond(req, {";
  assert.ok(entry.includes(respond), "unexpected Cloudflare adapter request dispatch");
  writeFileSync(
    join(worker, "kit-assets.js"),
    `export const kitAssets = new Set(${JSON.stringify(kitPaths.sort())});\n`,
    { flag: "wx" },
  );
  // Kit classifies protocol suffixes before reroute. Give immutable misses
  // a neutral route and keep the original Request for admission and logging.
  const assetPath = String.raw`pathname.replace(/\/+/g, "/")`;
  const adapter = entry
    .replace(generated, `kitAssets.has(${assetPath})`)
    .replace(
      respond,
      `const miss = (req.method === "GET" || req.method === "HEAD") && ${assetPath}.startsWith(immutable);
		return await server.respond(miss ? new Request(new URL("/404", req.url), req) : req, {
			platform: miss ? { assetMiss: req } : undefined,`,
    )
    .replace(serverImport, `${serverImport}\nimport { kitAssets } from './kit-assets.js';`);
  writeFileSync(join(worker, "index.js"), adapter);
  writeFileSync(
    join(client, "_worker.js"),
    adapter.replaceAll("from './", "from '../cloudflare-tmp/worker/"),
    { flag: "wx" },
  );
  if (lstatSync(runtime, { throwIfNoEntry: false })) {
    renameSync(runtime, join(scratch, "previous"));
  }
  renameSync(client, join(scratch, "assets"));
  renameSync(dest, runtime);
  renameSync(join(scratch, "assets"), dest);
  config.assets.directory = "../../cloudflare";
  // Bundle preview as before so Wrangler resolves the external Postgres import
  // to its Worker implementation, just as it does for the staging entry.
  config.no_bundle = false;
  delete config.rules;
  writeFileSync(join(runtime, "worker/wrangler.json"), JSON.stringify(config));
  deploy.configPath = "../../.svelte-kit/cloudflare-tmp/worker/wrangler.json";
  const redirect = join(scratch, "config.json");
  writeFileSync(redirect, JSON.stringify(deploy), { flag: "wx" });
  renameSync(redirect, deployPath);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`copied ${files.length} public/ entries into ${dest}`);
