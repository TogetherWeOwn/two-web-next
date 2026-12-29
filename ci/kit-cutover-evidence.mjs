import assert from "node:assert/strict";
import { lstat, opendir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertKitProductionCandidate } from "./production-deploy-gate.mjs";
import { sha256 } from "./worker-bundle-evidence.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

export const STAGING_WORKER = "two-web-kit-cutover-proof";
const CATALOG_LEDGER_STATES = [
  "1061",
  "1060",
  "1059",
  "1058",
  "1057",
  "1056",
  "1055",
  "1054",
  "1053",
];
export const CATALOG_LEDGER_STATE = CATALOG_LEDGER_STATES[0];
export const LEDGER_STATES = ["1033", "1037"];
export const PROFILES = ["hono", "kit"];

const maxFileBytes = 32 * 1024 * 1024;
const maxPacketBytes = 128 * 1024 * 1024;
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
    "1058_member-game-editions",
    "1059_game-sitemap-slug-index",
    "1060_account-retention",
    "1061_alert-added-at",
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
  const canonicalEntries = journal.map(({ idx, version, when, tag, breakpoints }) => ({
    idx,
    version,
    when,
    tag,
    breakpoints,
  }));
  const digests = [
    "e0bdd1149050c12db1afbe04967e377a9e2a13983eafa8a72ae10f6ddcdf7595",
    "27f2dd4dffca2e44fd6a593d7a4ea8cc959464c1317aa456144e941aadc23df6",
    "c292fa26b766e117444c40986a7f31e505a30b50471c206b193b22cf1208688d",
    "e576df7c3672ce0bc540e7d4765abb54100d6b601d21b8a978f127db9bc8bff7",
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
