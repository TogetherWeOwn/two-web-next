import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, opendir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertKitProductionCandidate,
  assertRollbackVersionId,
} from "./production-deploy-gate.mjs";
import { readWranglerOutput, sha256 } from "./worker-bundle-evidence.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

export const STAGING_WORKER = "two-web-kit-cutover-proof";
const CATALOG_LEDGER_STATES = ["1058", "1057", "1056", "1055", "1054", "1053"];
export const CATALOG_LEDGER_STATE = CATALOG_LEDGER_STATES[0];
export const LEDGER_STATES = ["1033", "1037"];
export const PROFILES = ["hono", "kit"];
export const EMBER_CUTOVER_VARS = Object.freeze({
  KIT_ROUTE_EMBER_PAGES: "true",
  KIT_ROUTE_AUTH: "false",
  KIT_ROUTE_FEEDS: "false",
  KIT_ROUTE_SEO: "false",
  KIT_ROUTE_SECURITY_TXT: "false",
  DISCORD_LIVE_SOCKET_ENABLED: "false",
});
export const CATALOG_CUTOVER_VARS = Object.freeze({
  KIT_ROUTE_SEO: "true",
  DEALS_HUB_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
});
export const CATALOG_BROWSE_FLAGS = Object.freeze([
  "GAMES_INDEX_ENABLED",
  "GAMES_FILTERS_ENABLED",
  "GAMES_COLLECTIONS_ENABLED",
]);
export const GAME_REVIEWS_BINDING = "GAME_REVIEWS_ENABLED";

export async function verifyReviewServing(origin, enabled, fetchImpl = fetch) {
  const response = await fetchImpl(new URL("/game-reviews/cyberpunk-2077", origin), {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, enabled ? 200 : 404, "unexpected game review route status");
  if (enabled) assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
  await response.body?.cancel();
}
export const ADMIN_STAGING_CHECKS = ["default-denied", "credential-separation", "ownership-undo"];
export const AUTH_STAGING_CHECKS = [
  "session-continuity",
  "one-shot-oauth-both-directions",
  "logout-after-undo",
];
const maxFileBytes = 32 * 1024 * 1024;
const maxPacketBytes = 128 * 1024 * 1024;
const maxReadinessBytes = 16 * 1024;
// Measured installed profiles contain 54 Hono entries and 147 Kit entries, including directories.
const maxInventoryEntries = 512;
const hex = /^[a-f0-9]{64}$/;

export async function sourceInputs(root = ".", { catalog = false } = {}) {
  const path = (file) => join(root, file);
  const rootBytes = await readFile(path("wrangler.jsonc"));
  const kitBytes = await readFile(path("web/wrangler.production.jsonc"));
  const journalBytes = await readFile(path("drizzle/meta/_journal.json"));
  assertKitProductionCandidate(rootBytes.toString(), kitBytes.toString(), root);
  const rootConfig = readWranglerConfig(rootBytes.toString());
  const kit = readWranglerConfig(kitBytes.toString());
  const jobsBytes = catalog ? await readFile(path("wrangler.jobs.jsonc")) : undefined;
  const jobs = jobsBytes && readWranglerConfig(jobsBytes.toString());
  const production = { ...rootConfig, ...rootConfig.env.production };
  for (const key of [
    "compatibility_date",
    "compatibility_flags",
    "observability",
    "placement",
    "keep_vars",
  ]) {
    assert.deepEqual(kit[key], production[key], `unexpected Kit production ${key}`);
  }
  assert.equal(kit.main, ".svelte-kit/cloudflare/_worker.js");
  assert.equal(production.main, "src/worker.ts");
  const lock = JSON.parse(await readFile(path("package-lock.json"), "utf8"));
  const honoBuild = {
    define: "__TWO_WEB_1033_COMPAT__:true",
    wrangler: lock.packages["node_modules/wrangler"].version,
  };
  assert.match(honoBuild.wrangler, /^\d+\.\d+\.\d+$/);
  return {
    honoBuild,
    root: rootConfig,
    kit,
    ...(jobs && {
      catalogProductMap: jobs.vars?.DEALS_PRODUCT_MAP,
      catalogGameRanks: jobs.env?.production?.vars?.GAME_RANKS_ENABLED,
    }),
    journal: JSON.parse(journalBytes).entries,
    digests: {
      honoConfig: sha256(rootBytes),
      kitConfig: sha256(kitBytes),
      journal: sha256(journalBytes),
      ...(jobsBytes && { jobsConfig: sha256(jobsBytes) }),
    },
  };
}

export async function inventory(dir) {
  assert.ok((await lstat(dir)).isDirectory(), "cutover package directory is unsafe");
  const files = {};
  let total = 0;
  let entryCount = 0;
  const walk = async (prefix) => {
    const directory = await opendir(join(dir, prefix));
    const entries = [];
    for await (const entry of directory) {
      entryCount += 1;
      assert.ok(entryCount <= maxInventoryEntries, "cutover package entry count limit");
      entries.push(entry);
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      assert.match(entry.name, /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/, "unsafe cutover asset name");
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(key);
        continue;
      }
      assert.ok(entry.isFile(), "cutover package requires regular files");
      const path = join(dir, key);
      const { size } = await lstat(path);
      total += size;
      assert.ok(size <= maxFileBytes && total <= maxPacketBytes, "cutover package size limit");
      // Define an own entry even when the filename matches an inherited setter.
      Object.defineProperty(files, key, {
        value: sha256(await readFile(path)),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  };
  await walk("");
  return files;
}

export async function writeManifest(dir, context, inputs) {
  const files = Object.fromEntries(
    await Promise.all(
      PROFILES.map(async (profile) => [profile, await inventory(join(dir, profile))]),
    ),
  );
  const manifest = {
    schema: 1,
    ...context,
    configs: inputs.digests,
    honoBuild: inputs.honoBuild,
    files,
  };
  const bytes = JSON.stringify(manifest);
  await writeFile(join(dir, "manifest.json"), bytes, { flag: "wx" });
  return sha256(bytes);
}

export async function verifyPackage(dir, pin, inputs) {
  assert.ok((await lstat(dir)).isDirectory(), "cutover packet directory is unsafe");
  assert.deepEqual((await readdir(dir)).sort(), ["hono", "kit", "manifest.json"]);
  const path = join(dir, "manifest.json");
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.size <= 1024 * 1024, "invalid cutover manifest");
  const bytes = await readFile(path);
  assert.ok(
    hex.test(pin.digest) && sha256(bytes) === pin.digest,
    "cutover manifest digest mismatch",
  );
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.schema, 1);
  for (const field of ["sourceSha", "runId", "runAttempt"]) {
    assert.equal(manifest[field], pin[field], `cutover package ${field} mismatch`);
  }
  assert.deepEqual(
    manifest.configs,
    inputs.digests,
    "cutover source config or journal digest mismatch",
  );
  assert.deepEqual(manifest.honoBuild, inputs.honoBuild, "cutover Hono build profile mismatch");
  for (const profile of PROFILES) {
    const files = await inventory(join(dir, profile));
    assert.ok(
      Object.keys(files).some((name) => name.startsWith("assets/")),
      "missing Worker assets",
    );
    assert.deepEqual(
      Object.keys(files)
        .filter((name) => name.startsWith("modules/"))
        .sort(),
      profile === "hono" ? ["modules/worker.js"] : ["modules/_worker.js", "modules/kit-adapter.js"],
      `unexpected ${profile} module set`,
    );
    assert.deepEqual(files, manifest.files[profile], `cutover ${profile} bytes mismatch`);
  }
  return manifest;
}

export function ledgerPrefixes(journal, mode) {
  const expectedTail = [
    "1033_session-roles-checked-at",
    "1034_event-echoes",
    "1035_bot-reconciliation-intents",
    "1036_event-sync-claim-started",
    "1037_waitlist-offers",
    "1038_announcement-send-claims",
    "1039_profile-leaderboard-sync",
    "1040_game-catalog",
    "1041_deal-price-tracking",
    "1042_member-steam",
    "1043_steam-library-sync",
    "1044_affiliate-program-writes",
    "1045_launch-game-catalog",
    "1046_game-details",
    "1047_game-store-extras",
    "1048_account-game-lists",
    "1049_game-reviews",
    "1050_account-price-alerts",
    "1051_popular-game-catalog",
    "1052_store-affiliate-methods",
    "1053_affiliate-accounts",
    "1054_game-review-decision-retention",
    "1055_member-alert-emails",
    "1056_games-published-genres-index",
    "1057_game-steam-chart-state",
    "1058_game-sitemap-slug-index",
  ];
  const start = journal.findIndex((entry) => entry?.tag === expectedTail[0]);
  assert.ok(start > 0, "cutover prefix missing");
  const earliestTag =
    mode === "reissue"
      ? "1038_announcement-send-claims"
      : mode === "auth-refresh"
        ? "1039_profile-leaderboard-sync"
        : "1053_affiliate-accounts";
  const end = Math.max(journal.length - start, expectedTail.indexOf(earliestTag) + 1);
  assert.deepEqual(
    journal.slice(start).map(({ tag }) => tag),
    expectedTail.slice(0, end),
    "unexpected migration beyond the approved cutover window",
  );
  const timestamps = journal.map((entry) => entry?.when);
  assert.ok(
    timestamps.every((when, i) => Number.isSafeInteger(when) && when > (timestamps[i - 1] ?? 0)),
    "invalid canonical ledger timestamps",
  );
  // Pin the ordered Drizzle entries through 1058. The rehearsal and the
  // readiness contract otherwise both take their history from the same input.
  const canonicalEntries = journal.map(({ idx, version, when, tag, breakpoints }) => ({
    idx,
    version,
    when,
    tag,
    breakpoints,
  }));
  const digests = [
    "8e0601590e41e8dcc4cdbedd1919a14df7275907c7ba2cdc4d5ad33e6199e909",
    "0d3c522597d129b244b91d2d334a3556ca807edb46533d07ae897bccf825f5b1",
    "debe663e2cd86c4d269e234de25ef7e1486261003d717c6b28d4ce630386aa19",
    "2ba9ddf0688981afcb7a6f3ad55abd1bb2f99afdcee8d68d90bde1321d1bccaf",
    "ffc1cc76b3931241909db5e47ee557e186c1ca2767b27be5eff92fc879a397bf",
    "314cea761dd4d9cf670471f7dc7defb35607c615e4b0ab24deef4a1815799deb",
    "f3af89d3c5f9c5b51ac291d6c16eb2a9d3bc664c75009e8a874cece2f03aca26",
    "8592e95f1ca139bf6e9ea5f3884895b6488549cf7fa18a92c0a3f57b5b9f21c2",
    "4297888158f8dee781a36c46efcbbcdce3f599d7b1d159d2033301cad7a08481",
    "0c983729b3f7dc6c651d34c8b64ef303d4acecb30c0e09e586c084bc5d36caf9",
    "3f7f7a83ca87d3b3b8a23f3473c530d7ca6418a684faa858fa7e2819f7581166",
    "f1b551f367b08fa48e1b844ab3a92e6ae368abb27371c11143db7ccf6f140419",
    "b99265e73cbfa7c372bed34b5960fb3b373fb72d0067368ab8fd1acd3c31ffed",
    "a09bf83e46a0d1c21aaac08cceafca83676f0d81f3d9250e0afe4a13a55d02fc",
    "76743ffdec7bd338b57cdbc868d4a1041d4c5e51a4dae21354249aa3695d57f9",
    "2e845a1fe912c6ef16fe5eec384aff7047d7671898fd8b718928dd2745614668",
    "e4ba8ec11efa7d6edbfcb42da06a5d105bc4ad43bbf079b4e008b67772daa28f",
    "db9b8125af817a899ebc325a38d5c47944307c5297a62694f38b499824f4c627",
    "76e796fd70efe59481b22065496471ca251956d55c83e76751d18f05853ed09d",
    "de62aef40d647f3a128c68b747cf8d43dca76b5deeec5fbc07d70e6d50476eb5",
    "77c3066bd536ab24c020ca57296533985a724a1a17bd11ba9bf18fc1c88a257d",
  ];
  assert.equal(
    sha256(JSON.stringify(canonicalEntries)),
    digests[expectedTail.length - end],
    "noncanonical cutover migration journal",
  );
  if (mode === "catalog") {
    const state = journal.at(-1)?.tag.split("_")[0];
    assert.ok(CATALOG_LEDGER_STATES.includes(state), "catalog requires a pinned ledger");
    return { [state]: timestamps };
  }
  return {
    1033: timestamps.slice(0, start + 1),
    1037: timestamps.slice(0, start + 5),
  };
}

export function verifyReady(status, body, prefixes, expectedIdentity = {}) {
  const { version, commit, state, allowDeferred } = expectedIdentity;
  const pending = body?.pending_migrations;
  const deferred = allowDeferred && status === 503 && Number.isInteger(pending) && pending > 0;
  assert.ok(
    body?.db === "ok" && ((status === 200 && pending === 0) || deferred),
    "Worker readiness did not report HTTP 200, db ok and zero pending",
  );
  if (version || commit) {
    assert.ok(
      (!version || body.revision?.version_id === version) &&
        (!commit || body.revision?.commit === commit),
      "Worker readiness version or commit mismatch",
    );
  }
  const rows = body.migration_ledger;
  assert.ok(Array.isArray(rows), "missing canonical migration ledger");
  const catalogState = CATALOG_LEDGER_STATES.find((key) => Object.hasOwn(prefixes, key));
  for (const candidate of catalogState ? [catalogState] : LEDGER_STATES) {
    const expected = prefixes[candidate];
    if (rows.length === expected.length && rows.every((when, i) => when === expected[i])) {
      assert.ok(!state || state === candidate, "Worker readiness ledger state mismatch");
      const deferredLimit = catalogState ? 0 : prefixes["1037"].length - expected.length + 1;
      assert.ok(pending <= deferredLimit, "unexpected deferred migration count");
      return candidate;
    }
  }
  throw new Error(
    catalogState
      ? `Worker ledger is not the canonical ${catalogState} prefix`
      : "Worker ledger is neither the canonical 1033 nor 1037 prefix",
  );
}

export async function readReady(origin, prefixes, expected, fetchImpl = fetch) {
  const response = await fetchImpl(new URL("/up", origin), {
    headers: { "cache-control": "no-cache" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.body, "Missing readiness response body");
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxReadinessBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      assert.ok(
        value.byteLength <= maxReadinessBytes - size,
        "Worker readiness response exceeds 16 KiB",
      );
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    // Stream cancellation can stall or fail after a refusal.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch {
    throw new Error("Invalid readiness JSON");
  }
  return verifyReady(response.status, body, prefixes, expected);
}

export function verifyStagingProof(proof, pin) {
  assert.equal(proof.gameReviews ?? false, pin.gameReviews ?? false, "staged review flag differs");
  const { sourceSha, runId, runAttempt, digest } = pin;
  assert.deepEqual(
    proof.identity,
    { sourceSha, runId, runAttempt, digest },
    "staging proof identity mismatch",
  );
  assert.equal(proof.schema, 1);
  assert.equal(proof.worker, `${STAGING_WORKER}-${runId}-${runAttempt}`);
  // Refresh uploads the same Auth-on configuration exercised by the Auth proof.
  // Production separately checks the actual Auth-on rollback version.
  const mode = pin.mode === "auth-refresh" ? "auth" : pin.mode;
  const catalog = mode === "catalog";
  const auth = mode === "auth" || catalog;
  const admin = mode === "admin" || auth;
  const baseline = catalog ? "auth" : auth ? "admin" : admin ? "ember" : "hono";
  assertRollbackVersionId(proof[baseline]);
  assertRollbackVersionId(proof.kit);
  assert.notEqual(proof[baseline], proof.kit, "staging requires distinct versions on one Worker");
  assert.ok(
    hex.test(proof.configs?.[baseline]) && hex.test(proof.configs?.kit),
    "invalid staged config digests",
  );
  assert.ok(
    Number.isSafeInteger(proof.routeCount) && proof.routeCount > 0,
    "empty staged route smoke",
  );
  const bindingCheck = `isolated-and-${admin || mode === "ember" ? mode : "all-off"}`;
  assert.ok(
    proof.bindingCheck === bindingCheck ||
      (mode === "hono" && proof.bindingCheck === "isolated-and-ember"),
    "staged bindings do not match the requested cutover profile",
  );
  assert.equal(proof.kitReadinessSamples, admin ? 3 : 6);
  const states = catalog
    ? [pin.catalogLedgerState ?? CATALOG_LEDGER_STATE]
    : admin
      ? ["1037"]
      : LEDGER_STATES;
  assert.deepEqual(
    proof.checks,
    states.flatMap((state) =>
      [baseline, "kit", "undo"].map((step) => ({
        state,
        step,
        version: step === "kit" ? proof.kit : proof[baseline],
        status: 200,
        pending: 0,
        smoke: "passed",
      })),
    ),
    "staging must prove the required ledger states and exact undos",
  );
  if (admin) assert.deepEqual(proof.adminChecks, ADMIN_STAGING_CHECKS);
  if (auth) assert.deepEqual(proof.authChecks, AUTH_STAGING_CHECKS);
  if (pin.eventsEdge) {
    assert.ok(catalog, "events edge proof requires the catalog profile");
    assert.equal(proof.eventsEdge, proof.kit, "missing exact events edge proof");
  }
}

export function productionUploadConfig(
  profile,
  { root, kit, catalogProductMap, catalogGameRanks },
  mode = "all-off",
  gameReviews = false,
) {
  assert.ok(PROFILES.includes(profile));
  assert.ok(
    ["all-off", "ember", "admin", "auth", "catalog"].includes(mode),
    "invalid cutover config mode",
  );
  assert.ok(mode === "all-off" || profile === "kit", "Ember requires the Kit artifact");
  assert.ok(!gameReviews || mode === "catalog", "game reviews require the catalog profile");
  const { $schema, env, routes, triggers, ...hono } = { ...root, ...root.env.production };
  const config = profile === "hono" ? hono : { ...kit };
  delete config.$schema;
  delete config.triggers;
  // Only the catalog packet proves the Steam store cache migration.
  if (mode !== "catalog" && config.vars?.GAME_EXTRAS_ENABLED === "true")
    config.vars = { ...config.vars, GAME_EXTRAS_ENABLED: "false" };
  if (mode !== "all-off") config.vars = { ...config.vars, ...EMBER_CUTOVER_VARS };
  if (mode === "admin" || mode === "auth" || mode === "catalog")
    config.vars.KIT_ROUTE_ADMIN = "true";
  if (mode === "auth" || mode === "catalog") config.vars.KIT_ROUTE_AUTH = "true";
  if (mode === "catalog") {
    assert.ok(typeof catalogProductMap === "string" && catalogProductMap.length <= 2048);
    const map = JSON.parse(catalogProductMap);
    assert.deepEqual(Object.keys(map), ["steam"], "catalog launch requires the Steam-only map");
    const count = Object.keys(map.steam).length;
    assert.ok(count > 0 && count <= 12, "invalid Steam product count");
    Object.assign(config.vars, CATALOG_CUTOVER_VARS, { DEALS_PRODUCT_MAP: catalogProductMap });
    if (gameReviews) config.vars[GAME_REVIEWS_BINDING] = "true";
    // The catalog packet owns the crons until the Jobs handoff. Bind the flag
    // from the pinned candidate's Jobs config so older packets keep their inputs.
    if (catalogGameRanks !== undefined) {
      assert.ok(["true", "false"].includes(catalogGameRanks), "invalid catalog game ranks flag");
      config.vars.GAME_RANKS_ENABLED = catalogGameRanks;
    }
  }
  return {
    ...config,
    main: profile === "kit" ? "modules/_worker.js" : "modules/worker.js",
    base_dir: "modules",
    ...(profile === "kit" ? { rules: [{ type: "ESModule", globs: ["kit-adapter.js"] }] } : {}),
    assets: { ...config.assets, directory: "assets" },
  };
}

// Keep Wrangler's argv fixed and never interpret bindings or script content
// from process output. The native JSONL receipt supplies the version identity.
export function uploadVersion(profile, directory, config, tag, options = {}) {
  const output = options.output;
  const args = [
    "versions",
    "upload",
    "--config",
    join(directory, "wrangler.json"),
    "--no-bundle",
    "--upload-source-maps=false",
    "--tag",
    tag,
  ];
  if (options.message) args.push("--message", options.message);
  if (options.secretsFile) args.push("--secrets-file", options.secretsFile);
  const stdout = wrangler(profile, args, { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output });
  const uploads = readWranglerOutput(output).filter(({ type }) => type === "version-upload");
  assert.equal(uploads.length, 1, "expected one native version upload record");
  const row = uploads[0];
  assert.ok(
    row.version === 1 && row.worker_name === config.name,
    "version upload has wrong target",
  );
  assertRollbackVersionId(row.version_id);
  const startup = workerStartupTime(stdout);
  if (startup !== undefined) {
    console.info(`Worker startup for ${row.version_id}: ${startup} ms`);
  }
  return row.version_id;
}

export function workerStartupTime(stdout) {
  const samples = [...stdout.matchAll(/^Worker Startup Time: (\d{1,9}) ms\r?$/gm)];
  if (samples.length === 1) return Number(samples[0][1]);
}

export class WranglerOperationError extends Error {
  constructor(args, error) {
    const operation = args
      .slice(0, 2)
      .filter((part) => /^[a-z-]+$/.test(part))
      .join(" ");
    const code = /\[code: (\d{4,8})\]/.exec(String(error.stderr ?? ""))?.[1];
    const status = Number.isSafeInteger(error.status) ? ` (exit ${error.status})` : "";
    super(`Wrangler ${operation} failed${status}${code ? `, provider code ${code}` : ""}`);
  }
}

export function wrangler(profile, args, env = process.env) {
  assert.ok(PROFILES.includes(profile));
  const tool = profile === "kit" ? "web/node_modules/.bin/wrangler" : "node_modules/.bin/wrangler";
  try {
    return execFileSync(tool, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1024 * 1024,
      timeout: 180_000,
    });
  } catch (error) {
    throw new WranglerOperationError(args, error);
  }
}
