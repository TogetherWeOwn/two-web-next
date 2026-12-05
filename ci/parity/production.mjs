// Hosted, source-only replay at the production origin. The replay transport and
// DB stay on loopback. Only the credential-free upload dry run uses raw config.
import { CATALOG_LEDGER_STATE } from "../kit-cutover-evidence.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANION_NAME, ENTRY_NAME } from "../../web/scripts/kit-facade-transaction.mjs";
import { KIT_RUN_WORKER_FIRST, publicAssetPaths } from "../kit-asset-routing.mjs";
import { packageCutover } from "../kit-cutover-package.mjs";
import { prepareInstalledKitWorker } from "../kit-worker-installed-output.mjs";
import { assertKitProductionCandidate } from "../production-deploy-gate.mjs";
import { readWranglerConfig } from "../wrangler-config.mjs";
import {
  compareRecordings,
  diffResponse,
  EXCEPTIONS_DOC,
  loadRecording,
  parseExceptions,
  report,
} from "./compare.mjs";
import { productionConfig, rehearsalContext, rehearseUpload } from "./upload-rehearsal.mjs";
import { verifyUploadRehearsal } from "./verify-upload-rehearsal.mjs";
import { listPublicFiles, METHODS, slug } from "./vectors.mjs";

const repo = resolve(import.meta.dirname, "../..");
const build = ".svelte-kit/cloudflare";
const families = ["ARCHIVE", "STATIC", "EVENTS", "HOME", "JOIN"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function productionTargets(root, kit) {
  const production = root.env?.production;
  assert.equal(production?.name, "two-web-next-production");
  const hono = { ...root, ...production };
  assert.equal(hono.main, "src/worker.ts", "expected the pure Hono entry");
  assert.equal(hono.assets?.directory, "./public", "expected the pure Hono assets");
  assert.equal(kit.name, production.name, "candidate script must match production");
  const origin = new URL(production.vars.APP_URL);
  assert.equal(origin.protocol, "https:");
  assert.equal(kit.vars?.APP_URL, origin.origin, "candidate must use the production origin");
  assert.equal(production.vars.APP_URL, origin.origin);
  const keys = Object.keys(kit.vars).filter((key) => key.startsWith("KIT_ROUTE_"));
  const flags = {};
  for (const flag of new Set([...families.map((name) => `KIT_ROUTE_${name}`), ...keys])) {
    assert.equal(kit.vars[flag], "false", `production parity requires ${flag}=false`);
    flags[flag] = kit.vars[flag];
  }
  assert.equal(kit.main, `${build}/${ENTRY_NAME}`);
  assert.equal(kit.assets?.directory, build);
  for (const assets of [hono.assets, kit.assets]) assert.equal(assets?.binding, "ASSETS");
  assert.equal(hono.assets.run_worker_first, true);
  // Worker-first (inherited from Hono) or edge-served (ci/kit-asset-routing.mjs).
  assert.ok(
    [true, KIT_RUN_WORKER_FIRST].includes(kit.assets.run_worker_first),
    "unreviewed Kit run_worker_first",
  );
  // Select only runtime inputs consumed by the local recording harness.
  const local = (config, main, directory) => {
    const { compatibility_date, compatibility_flags, queues, vars } = config;
    const assets = { ...config.assets, directory };
    return { main, compatibility_date, compatibility_flags, assets, queues, vars };
  };
  return {
    flags,
    hono: local(hono, join(repo, hono.main), join(repo, hono.assets.directory)),
    kit: (worker, assets) => local(kit, worker, assets),
  };
}

async function outputIdentity({ assets, worker }) {
  assert.equal(worker, join(assets, ENTRY_NAME));
  const root = dirname(assets);
  const files = {};
  for (const name of [basename(assets), "cloudflare-tmp", "output"]) {
    const directory = join(root, name);
    assert.ok((await lstat(directory)).isDirectory(), `expected installed directory ${name}`);
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    const leaves = entries.filter((entry) => !entry.isDirectory());
    assert.ok(leaves.length, `missing built output in ${name}`);
    for (const entry of leaves) {
      const path = join(entry.parentPath, entry.name);
      assert.ok(entry.isFile(), `expected regular output: ${path}`);
      files[relative(root, path)] = hash(await readFile(path));
    }
  }
  for (const name of [ENTRY_NAME, COMPANION_NAME, "_headers", ".assetsignore"])
    assert.ok(files[join(basename(assets), name)], `missing installed ${name}`);
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

async function preHookAssets(assets) {
  const generated = new Set((await readFile(join(assets, "_headers"), "utf8")).split("\n"));
  const policy = await readFile(join(repo, "web/_headers"), "utf8");
  const reviewed = policy
    .split("\n")
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  const csp = /^  Content-Security-Policy: (.+)$/m.exec(policy)?.[1];
  assert.ok(
    reviewed.includes("/_app/*") && reviewed.every((line) => generated.has(line)),
    "built _headers must retain every reviewed /_app rule",
  );
  const paths = listPublicFiles(join(assets, "_app")).map((path) => `/_app${path}`);
  const version = "/_app/version.json";
  const immutable = paths.filter((path) => path.startsWith("/_app/immutable/"));
  assert.ok(paths.includes(version) && immutable.length, "missing pre-hook adapter assets");
  return { paths: [version, ...immutable], csp };
}

// Kit-only assets lack a Hono body counterpart. Check the static CSP against
// the reviewed rule; Hono's dynamic policy can include approved image hosts.
export function comparePreHookAssets(hono, kit, paths, headerNames, csp) {
  assert.ok(paths.length && csp && headerNames.includes("content-security-policy"));
  const required = { GET: 200, HEAD: 200, "GET if-none-match:exact": 304 };
  const rows = [];
  const failures = [];
  for (const path of paths) {
    const file = `static/${slug(path)}`;
    const a = hono.get(file) ?? {};
    const b = kit.get(file) ?? {};
    for (const id of new Set([...Object.keys(required), ...Object.keys(a), ...Object.keys(b)])) {
      const key = `${file}#${id}`;
      const fail = (field, baseline, candidate) =>
        failures.push({ key, field, baseline, candidate });
      const recorded = a[id]?.response;
      const after = b[id]?.response;
      // Hono's default revalidation header becomes the five-minute TTL on the
      // listed paths; any other recorded value stays and fails the compare.
      const before =
        recorded && SHORT_ASSET.test(path) && recorded.headers["cache-control"] === HONO_ASSET_CACHE
          ? { ...recorded, headers: { ...recorded.headers, "cache-control": SHORT_ASSET_CACHE } }
          : recorded;
      if (!before || !after) {
        fail("missing", !!before, !!after);
        continue;
      }
      if (required[id] && after.status !== required[id]) fail("status", required[id], after.status);
      if (id === "GET if-none-match:exact") {
        const etag = b.GET?.response.headers.etag;
        const supplied = b[id].request?.headers["if-none-match"];
        if (!etag || etag !== supplied) fail("request.if-none-match", etag, supplied);
      }
      if (after.setCookies?.length !== 0) fail("setCookies", 0, after.setCookies?.length);
      rows.push({ key, path, hono: before.status, kit: after.status });
      for (const name of headerNames) {
        const expected = name === "content-security-policy" ? csp : before.headers[name];
        if (typeof before.headers[name] !== "string" || expected !== after.headers[name])
          fail(`headers.${name}`, expected, after.headers[name]);
      }
    }
  }
  return { rows, failures };
}

const EDGE_READS = new Set([
  "GET",
  "HEAD",
  "GET accept:html",
  "GET accept:json",
  "GET if-none-match:exact",
  "GET if-none-match:weak",
  "GET if-none-match:star",
]);
// src/pinned-assets.ts, mirrored by web/_headers /fonts/:file.woff2.
const PINNED_FONT = /^\/fonts\/[^/]+\.woff2$/;
const PINNED_FONT_CACHE = "public, max-age=31536000, immutable";
// Unhashed public/ files, mirrored by web/_headers. Hono still answers them
// with the asset layer default, so the Kit edge differs from it in this header
// alone, and only on these paths.
const SHORT_ASSET =
  /^\/(?:[^/]+\.css|islands\/[^/]+\.js|icons\/[^/]+\.png|favicon\.svg|favicon\.ico|logo\.svg|site\.webmanifest)$/;
const SHORT_ASSET_CACHE = "public, max-age=300";
const HONO_ASSET_CACHE = "public, max-age=0, must-revalidate";
const EDGE_REFUSALS = new Set(METHODS.filter((method) => !["GET", "HEAD"].includes(method)));

// The Kit facade adds exactly these sources to apex HTML. Derive the expected
// policy from the Hono recording and compare every header against the candidate.
export function expectedApexDocumentResponse(response) {
  if (!/^text\/html\s*(?:;|$)/i.test(response.headers["content-type"] ?? "")) return response;
  const name = "content-security-policy";
  const policy = response.headers[name];
  const directive = /(^|; )script-src 'self'(?=;|$)/;
  assert.match(policy ?? "", directive, "expected the Hono document script policy");
  const beacon = "https://static.cloudflareinsights.com/beacon.min.js";
  return {
    ...response,
    headers: { ...response.headers, [name]: policy.replace(directive, `$& ${beacon} ${beacon}/`) },
  };
}

// Edge-served public/ reads must match Hono's bytes and headers with no Worker
// evidence (request id, route, Tail label); other methods get the edge's 405.
// Non-file paths (trailing slash) still reach the Worker: full parity.
export function compareEdgeAssets(hono, kit, paths, headerNames, csp) {
  assert.ok(paths.length && csp && headerNames.includes("content-security-policy"));
  const rows = [];
  const failures = [];
  for (const path of paths) {
    const file = `static/${slug(path)}`;
    const a = hono.get(file) ?? {};
    const b = kit.get(file) ?? {};
    for (const id of new Set([...EDGE_READS, ...Object.keys(a), ...Object.keys(b)])) {
      const key = `${file}#${id}`;
      const fail = (field, baseline, candidate) =>
        failures.push({ key, field, baseline, candidate });
      const recorded = a[id]?.response;
      const after = b[id]?.response;
      // Hono's default revalidation header becomes the five-minute TTL on the
      // listed paths; any other recorded value stays and fails the compare.
      const before =
        recorded && SHORT_ASSET.test(path) && recorded.headers["cache-control"] === HONO_ASSET_CACHE
          ? { ...recorded, headers: { ...recorded.headers, "cache-control": SHORT_ASSET_CACHE } }
          : recorded;
      if (!before || !after) {
        fail("missing", !!before, !!after);
        continue;
      }
      rows.push({ key, path, hono: before.status, kit: after.status });
      const ran = [after.headers["x-request-id"], after.route, after.tailLabel].some(
        (v) => v != null,
      );
      if ((EDGE_READS.has(id) || EDGE_REFUSALS.has(id)) && ran)
        fail("edge", "asset layer", "Worker");
      if (EDGE_READS.has(id)) {
        for (const diff of diffResponse(before, after)) {
          if (["headers.x-request-id", "route", "tailLabel"].includes(diff.field)) continue;
          fail(diff.field, diff.baseline, diff.candidate);
        }
        const bodied = id !== "HEAD" && after.status === 200;
        if (bodied && (!before.rawSha256 || before.rawSha256 !== after.rawSha256))
          fail("rawSha256", before.rawSha256, after.rawSha256);
      } else if (EDGE_REFUSALS.has(id)) {
        if (after.status !== 405) fail("status", 405, after.status);
        if (after.setCookies?.length !== 0) fail("setCookies", 0, after.setCookies?.length);
        if (after.body?.kind !== "empty") fail("body", "empty", after.body?.kind);
        for (const name of headerNames) {
          const expected = name === "content-security-policy" ? csp : before.headers[name];
          if (typeof before.headers[name] !== "string" || expected !== after.headers[name])
            fail(`headers.${name}`, expected, after.headers[name]);
        }
        // Only the file's own _headers policy: the pinned-font cache, no robots.
        const cache = PINNED_FONT.test(path)
          ? PINNED_FONT_CACHE
          : SHORT_ASSET.test(path)
            ? SHORT_ASSET_CACHE
            : undefined;
        if (after.headers["cache-control"] !== cache)
          fail("headers.cache-control", cache, after.headers["cache-control"]);
        if (after.headers["x-robots-tag"] !== undefined)
          fail("headers.x-robots-tag", undefined, after.headers["x-robots-tag"]);
      } else {
        for (const diff of diffResponse(expectedApexDocumentResponse(before), after))
          fail(diff.field, diff.baseline, diff.candidate);
      }
    }
  }
  return { rows, failures };
}

// Kit's own /_app files have no Hono counterpart, so pin their reads to the
// built bytes and to the generated header policy production serves today
// (adapter rules merged with web/_headers). The same check holds whether the
// Worker or the edge answers, so it proves the switch keeps them identical.
export const GENERATED_ASSET_HEADERS = {
  immutable: {
    "cache-control": "public, immutable, max-age=31536000",
    "x-robots-tag": "noindex, noindex, nofollow",
  },
  mutable: { "cache-control": "no-cache", "x-robots-tag": "noindex, noindex, nofollow" },
};

export function compareGeneratedAssetReads(kit, paths, digests) {
  const failures = [];
  for (const path of paths) {
    const file = `static/${slug(path)}`;
    const expected = path.startsWith("/_app/immutable/")
      ? GENERATED_ASSET_HEADERS.immutable
      : GENERATED_ASSET_HEADERS.mutable;
    for (const id of ["GET", "HEAD", "GET if-none-match:exact"]) {
      const key = `${file}#${id}`;
      const response = kit.get(file)?.[id]?.response;
      if (!response) {
        failures.push({ key, field: "missing", baseline: true, candidate: false });
        continue;
      }
      for (const [name, value] of Object.entries(expected)) {
        if (response.headers[name] !== value)
          failures.push({
            key,
            field: `headers.${name}`,
            baseline: value,
            candidate: response.headers[name],
          });
      }
      if (id === "GET" && (!digests[path] || response.rawSha256 !== digests[path]))
        failures.push({
          key,
          field: "rawSha256",
          baseline: digests[path],
          candidate: response.rawSha256,
        });
    }
  }
  return failures;
}

export function assertFixtureAdmission(recording, target) {
  const status = (file, id) => recording.get(`routes/${file}`)?.[id]?.response.status;
  // Same authenticated reads as the Hono golden check.
  for (const file of ["profile", "members_user", "admin"]) {
    const id = `GET identity:${file === "profile" ? "member" : "moderator"}`;
    assert.equal(status(file, id), 200, `${target}: routes/${file}#${id}`);
    const forged = status(file, "GET identity:forged");
    assert.ok(forged && forged !== 200, `${target}: ${file} must reject the forged cookie`);
  }
  const logout = (id, expected) =>
    assert.equal(status("logout", id), expected, `${target}: routes/logout#${id}`);
  logout("POST", 303);
  logout("POST origin:cross", 403);
  logout("POST origin:missing", 403);
}

// Feed the installed Worker synthetic projection rows in the disposable
// parity clone. The separate web-readiness rehearsal owns schema and ACL proof.
async function checkCutoverReadiness(sql, readUp, catalog) {
  const { entries } = JSON.parse(readFileSync(join(repo, "drizzle/meta/_journal.json"), "utf8"));
  const end = (prefix) => {
    const index = entries.findIndex(({ tag }) => tag.startsWith(`${prefix}_`));
    assert.ok(index >= 0, "missing cutover journal boundary");
    return index;
  };
  const through = (prefix) => entries.slice(0, end(prefix) + 1).map(({ when }) => String(when));
  const first = catalog ? CATALOG_LEDGER_STATE : "1033";
  const last = catalog ? CATALOG_LEDGER_STATE : "1037";
  const transition = catalog
    ? ["short-1037", through("1037"), 503, end(last) - end("1037")]
    : ["transition-1037", through("1037"), 200, 0];
  const cases = [
    [`prefix-${first}`, through(first), 200, 0],
    transition,
    ["missing-1034", through(last).filter((_, i) => i !== end("1034")), 503, 1],
    ["malformed", [...through(first), "invalid"], 503, null],
  ];
  await sql`CREATE SCHEMA web_readiness`;
  try {
    await sql`CREATE TABLE web_readiness.parity_ledger (created_at text NOT NULL)`;
    await sql`CREATE VIEW web_readiness.migration_timestamps
      AS SELECT created_at FROM web_readiness.parity_ledger`;
    const results = [];
    for (const [name, ledger, expectedStatus, expectedPending] of cases) {
      await sql.begin(async (tx) => {
        await tx`TRUNCATE web_readiness.parity_ledger`;
        await tx`INSERT INTO web_readiness.parity_ledger SELECT unnest(${ledger}::text[])`;
      });
      const { status, body } = await readUp();
      assert.equal(status, expectedStatus, `${name} /up status`);
      const data = JSON.parse(body.toString("utf8"));
      assert.equal(data.db, "ok", `${name} /up database`);
      assert.equal(data.pending_migrations, expectedPending, `${name} /up pending`);
      const timestamps = expectedPending === null ? null : ledger.map(Number).sort((a, b) => a - b);
      assert.deepEqual(data.migration_ledger, timestamps, `${name} /up ledger`);
      results.push({ name, status, pending: data.pending_migrations });
    }
    return results;
  } finally {
    await sql`DROP SCHEMA web_readiness CASCADE`;
  }
}

async function main() {
  const { record } = await import("./record.mjs");
  const { securityHeadersFor } = await import("../../src/headers.ts");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.equal(head, process.env.EXPECTED_HEAD_SHA, "production parity requires the exact head");
  const out = join(repo, "artifacts/production-kit-parity");
  await mkdir(out, { recursive: true });
  const save = (name, data) => writeFile(join(out, name), `${JSON.stringify(data, null, 2)}\n`);
  const rootBytes = readFileSync(join(repo, "wrangler.jsonc"));
  const kitBytes = readFileSync(join(repo, productionConfig));
  const rootText = rootBytes.toString();
  const kitText = kitBytes.toString();
  assertKitProductionCandidate(rootText, kitText);
  const { hono, kit, flags } = productionTargets(
    readWranglerConfig(rootText),
    readWranglerConfig(kitText),
  );
  const context = rehearsalContext(head);
  const catalog = process.env.CUTOVER_PROFILE === "catalog";
  const installed = await prepareInstalledKitWorker(repo, { productionCutover: true });
  const files = await outputIdentity(installed);
  const candidate = kit(installed.worker, installed.assets);
  const identity = {
    ...context,
    productionOrigin: hono.vars.APP_URL,
    flags,
    honoConfigSha256: hash(rootBytes),
    kitConfigSha256: hash(kitBytes),
    installedOutputSha256: hash(JSON.stringify(files)),
    files,
  };
  await save("identity.json", identity);
  const { paths, csp } = await preHookAssets(installed.assets);
  const names = securityHeadersFor({ path: paths[0], method: "GET" }).map(([name]) =>
    name.toLowerCase(),
  );
  const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, "production-parity-"));
  try {
    let cutoverReadiness;
    const capture = async (name, config) => {
      const targetConfig = join(scratch, `${name}.jsonc`);
      const dir = join(out, name);
      await writeFile(targetConfig, JSON.stringify(config));
      const { meta } = await record({
        out: dir,
        targetConfig,
        databaseUrl: process.env.PARITY_DATABASE_URL,
        extraPublicFiles: paths,
        rawStaticBodies: true,
        beforeRecording:
          name === "kit"
            ? async (sql, readUp) => {
                cutoverReadiness = await checkCutoverReadiness(sql, readUp, catalog);
              }
            : undefined,
      });
      const recording = loadRecording(dir);
      assert.ok(meta.vectorCount > 0 && meta.coverage.length > 0, "empty route inventory");
      for (const row of meta.coverage) assert.ok(recording.get(row.file)?.[row.vector], row.entry);
      const count = [...recording.values()].reduce((n, row) => n + Object.keys(row).length, 0);
      assert.equal(count, meta.vectorCount, `${name}: incomplete recording`);
      return { meta, recording };
    };
    const baseline = await capture("hono", hono);
    const built = await capture("kit", candidate);
    assertFixtureAdmission(baseline.recording, "hono");
    assertFixtureAdmission(built.recording, "kit");
    assert.deepEqual(built.meta.coverage, baseline.meta.coverage);
    assert.equal(built.meta.vectorCount, baseline.meta.vectorCount);
    const finalFiles = await outputIdentity(installed);
    assert.deepEqual(finalFiles, files, "installed output changed during replay");
    // Worker-first public/ files stay in the shared route comparison.
    const publicPaths = candidate.assets.run_worker_first === false ? publicAssetPaths() : [];
    const assetFiles = new Set([...paths, ...publicPaths].map((path) => `static/${slug(path)}`));
    const shared = (recording) => new Map([...recording].filter(([file]) => !assetFiles.has(file)));
    const expected = shared(baseline.recording);
    for (const [file, vectors] of expected) {
      expected.set(
        file,
        Object.fromEntries(
          Object.entries(vectors).map(([id, vector]) => [
            id,
            { ...vector, response: expectedApexDocumentResponse(vector.response) },
          ]),
        ),
      );
    }
    const exceptions = parseExceptions(readFileSync(join(repo, EXCEPTIONS_DOC), "utf8"));
    const diff = compareRecordings(expected, shared(built.recording), exceptions);
    const preHook = comparePreHookAssets(baseline.recording, built.recording, paths, names, csp);
    const digests = {};
    for (const path of paths) digests[path] = hash(await readFile(join(installed.assets, path)));
    preHook.failures.push(...compareGeneratedAssetReads(built.recording, paths, digests));
    const edge = publicPaths.length
      ? compareEdgeAssets(baseline.recording, built.recording, publicPaths, names, csp)
      : { rows: [], failures: [] };
    const assets = {
      rows: [...preHook.rows, ...edge.rows],
      failures: [...preHook.failures, ...edge.failures],
    };
    const comparison = {
      ...context,
      kitConfigSha256: identity.kitConfigSha256,
      installedOutputSha256: identity.installedOutputSha256,
      honoRuntimePin: baseline.meta.pinnedSha,
      vectorCount: built.meta.vectorCount,
      ...diff,
      assets,
      cutoverReadiness,
    };
    await save("comparison.json", comparison);
    console.log(report(diff, "Hono vs installed Kit (production origin, all families off)"));
    console.log(report({ ...assets, approved: [], unused: [] }, "pre-hook and edge asset parity"));
    if (diff.failures.length || assets.failures.length) {
      process.exitCode = 1;
      return;
    }
    const rehearsal = await rehearseUpload({
      repo,
      installed,
      identity,
      context,
      outputIdentity,
    });
    await save("upload-rehearsal.json", rehearsal);
    if (process.env.CUTOVER_PACKET_DIR) {
      verifyUploadRehearsal(rehearsal, comparison, identity, context, kitBytes, { catalog });
      await packageCutover(
        process.env.CUTOVER_PACKET_DIR,
        repo,
        installed,
        identity,
        context,
        catalog,
      );
    }
    // The hosted verifier fails on a refusal after XFS cleanup.
    if (rehearsal.outcome === "matched") console.log("Dry-run module bytes match parity inputs");
    else
      console.warn(`No upload rehearsal match (${rehearsal.outcome}); see upload-rehearsal.json`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
