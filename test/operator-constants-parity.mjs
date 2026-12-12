import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { STAGING_URL as ADMIN_PROBE_STAGING_URL } from "../bin/admin-authwall-probe.mjs";
import { STAGING_URL as ALERT_PROBE_STAGING_URL } from "../bin/alert-probe.mjs";
import { STAGING_ORIGIN as JSON_SMOKE_STAGING_ORIGIN } from "../bin/json-smoke.mjs";
import { isAllowlistedHost } from "../ci/kit-parity-gates.mjs";
import { PRODUCTION_ORIGIN } from "../ci/production-deploy-gate.mjs";
import { SEED_USERS, buildSeed, validateEnvironment } from "../bin/seed-staging.mjs";
import { parseArgs as shadowParseArgs } from "../ci/shadow-compare.mjs";
import { STAGING_URL as QUEUE_PROBE_STAGING_URL } from "../bin/queue-authwall-probe.mjs";
import { EXPLORE_ORIGIN, crawlablePath, landedOffOrigin } from "../e2e/explore/crawl-utils.mjs";
import { requireStagingOrigin } from "../e2e/staging-guard.mjs";
import { WATCH_ORIGINS, requireWatchOrigin } from "../e2e/watch-guard.mjs";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CANONICAL_FILE = "ci/operator-constants.mjs";
const CANONICAL_SPEC = "../ci/operator-constants.mjs";

const PIN_STAGING_ORIGIN = "https://next.togetherweown.com";
const PIN_APEX_ORIGIN = "https://togetherweown.com";
const PIN_WWW_ORIGIN = "https://www.togetherweown.com";
const PIN_QA_MEMBER_ID = "900000000000001396";
const PIN_QA_MODERATOR_ID = "900000000000001397";
const PIN_PROBE_VALUE = "00000000000000000000000001";

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let canonicalPromise = null;
function canonical() {
  canonicalPromise ??= import(CANONICAL_SPEC).catch((error) => {
    throw new assert.AssertionError({
      message:
        `operator-constants single source of truth: missing ${CANONICAL_FILE} ` +
        `(${error.message}); the build creates it exporting STAGING_ORIGIN, APEX_ORIGIN, ` +
        `WWW_ORIGIN, QA_MEMBER_DISCORD_ID, QA_MODERATOR_DISCORD_ID`,
    });
  });
  return canonicalPromise;
}

function canonicalSource() {
  try {
    return read(CANONICAL_FILE);
  } catch (error) {
    assert.fail(
      `operator-constants single source of truth: missing ${CANONICAL_FILE} ` +
        `(${error.message}); the build creates it first`,
    );
  }
}

let qaPromise = null;
function qaModule() {
  qaPromise ??= build({
    entryPoints: [join(ROOT, "src/qa.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  }).then(
    async (bundle) =>
      await import(
        `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
      ),
  );
  return qaPromise;
}

test("canonical module exports the byte-identical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    constants.STAGING_ORIGIN,
    PIN_STAGING_ORIGIN,
    `staging origin drifted from ${CANONICAL_FILE}: canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("canonical module exports the apex/www set", async () => {
  const constants = await canonical();
  assert.equal(
    constants.APEX_ORIGIN,
    PIN_APEX_ORIGIN,
    `apex origin drifted from ${CANONICAL_FILE}: canonical=${constants.APEX_ORIGIN}`,
  );
  assert.equal(
    constants.WWW_ORIGIN,
    PIN_WWW_ORIGIN,
    `www origin drifted from ${CANONICAL_FILE}: canonical=${constants.WWW_ORIGIN}`,
  );
});

test("canonical module exports the QA snowflakes", async () => {
  const constants = await canonical();
  assert.equal(
    constants.QA_MEMBER_DISCORD_ID,
    PIN_QA_MEMBER_ID,
    `QA member snowflake drifted from ${CANONICAL_FILE}: canonical=${constants.QA_MEMBER_DISCORD_ID}`,
  );
  assert.equal(
    constants.QA_MODERATOR_DISCORD_ID,
    PIN_QA_MODERATOR_ID,
    `QA moderator snowflake drifted from ${CANONICAL_FILE}: canonical=${constants.QA_MODERATOR_DISCORD_ID}`,
  );
});

test("canonical module is dependency-free", () => {
  const source = canonicalSource();
  assert.ok(
    !/^import\s/m.test(source),
    `${CANONICAL_FILE} must not import anything (it is the root of the operator-constants graph)`,
  );
});

const IMPORTERS = [
  ["bin/alert-probe.mjs", "../ci/operator-constants.mjs"],
  ["bin/admin-authwall-probe.mjs", "../ci/operator-constants.mjs"],
  ["bin/queue-authwall-probe.mjs", "../ci/operator-constants.mjs"],
  ["bin/json-smoke.mjs", "../ci/operator-constants.mjs"],
  ["bin/seed-staging.mjs", "../ci/operator-constants.mjs"],
  ["ci/shadow-compare.mjs", "./operator-constants.mjs"],
  ["ci/kit-parity-gates.mjs", "./operator-constants.mjs"],
  ["ci/kit-parity-origin.mjs", "./operator-constants.mjs"],
  ["ci/lighthouse-origin-run.mjs", "./operator-constants.mjs"],
  ["ci/production-deploy-gate.mjs", "./operator-constants.mjs"],
  ["e2e/explore/crawl-utils.mjs", "../../ci/operator-constants.mjs"],
];

for (const [rel, spec] of IMPORTERS) {
  test(`${rel} imports the canonical operator constants`, () => {
    const source = read(rel);
    assert.match(
      source,
      new RegExp(`from\\s+["']${escapeRegExp(spec)}["']`),
      `${rel} must import ${CANONICAL_FILE} (from "${spec}") instead of carrying its own literal`,
    );
  });
}

test("alert probe target equals the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    ALERT_PROBE_STAGING_URL,
    constants.STAGING_ORIGIN,
    `bin/alert-probe.mjs drifted from ${CANONICAL_FILE}: probe=${ALERT_PROBE_STAGING_URL} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("admin auth-wall probe target equals the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    ADMIN_PROBE_STAGING_URL,
    constants.STAGING_ORIGIN,
    `bin/admin-authwall-probe.mjs drifted from ${CANONICAL_FILE}: probe=${ADMIN_PROBE_STAGING_URL} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("queue auth-wall probe target equals the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    QUEUE_PROBE_STAGING_URL,
    constants.STAGING_ORIGIN,
    `bin/queue-authwall-probe.mjs drifted from ${CANONICAL_FILE}: probe=${QUEUE_PROBE_STAGING_URL} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("json-smoke staging guard equals the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    JSON_SMOKE_STAGING_ORIGIN,
    constants.STAGING_ORIGIN,
    `bin/json-smoke.mjs drifted from ${CANONICAL_FILE}: probe=${JSON_SMOKE_STAGING_ORIGIN} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("probe files carry no staging literal of their own", () => {
  for (const rel of [
    "bin/alert-probe.mjs",
    "bin/admin-authwall-probe.mjs",
    "bin/queue-authwall-probe.mjs",
    "bin/json-smoke.mjs",
  ]) {
    assert.equal(
      countOccurrences(read(rel), PIN_STAGING_ORIGIN),
      0,
      `${rel} must alias ${CANONICAL_FILE} instead of repeating the staging literal`,
    );
  }
});

test("seed fixture users equal the canonical QA snowflakes", async () => {
  const constants = await canonical();
  assert.equal(
    SEED_USERS[0].id,
    constants.QA_MEMBER_DISCORD_ID,
    `bin/seed-staging.mjs member snowflake drifted from ${CANONICAL_FILE}`,
  );
  assert.equal(
    SEED_USERS[1].id,
    constants.QA_MODERATOR_DISCORD_ID,
    `bin/seed-staging.mjs moderator snowflake drifted from ${CANONICAL_FILE}`,
  );
});

test("seed drops the keep-aligned comment for a real import", () => {
  assert.ok(
    !read("bin/seed-staging.mjs").includes("Keep the two snowflakes aligned with src/qa.ts"),
    `bin/seed-staging.mjs must import the QA snowflakes from ${CANONICAL_FILE} instead of the keep-aligned comment`,
  );
});

test("seed featured links are built on the canonical staging origin", async () => {
  const constants = await canonical();
  for (const featured of buildSeed().featured) {
    assert.ok(
      featured.url.startsWith(`${constants.STAGING_ORIGIN}/e/`),
      `seed featured link drifted from ${CANONICAL_FILE}: ${featured.url}`,
    );
  }
});

test("seed keeps exactly one staging literal: the fail-closed validator", () => {
  assert.equal(
    countOccurrences(read("bin/seed-staging.mjs"), PIN_STAGING_ORIGIN),
    1,
    `bin/seed-staging.mjs must keep only its validator literal; featured links import ${CANONICAL_FILE}`,
  );
});

test("seed validator admits the canonical staging origin", async () => {
  const constants = await canonical();
  const target = validateEnvironment({
    SEED_CONFIRM: "staging",
    APP_URL: constants.STAGING_ORIGIN,
    DATABASE_URL: "postgres://agent_test@agent-testdb:5432/two_web_next",
  });
  assert.equal(target.host, "agent-testdb");
  assert.equal(target.name, "two_web_next");
});

test("shadow-compare defaults equal the canonical origins", async () => {
  const constants = await canonical();
  const defaults = shadowParseArgs([]);
  assert.equal(
    defaults.next,
    constants.STAGING_ORIGIN,
    `ci/shadow-compare.mjs next default drifted from ${CANONICAL_FILE}`,
  );
  assert.equal(
    defaults.legacy,
    constants.APEX_ORIGIN,
    `ci/shadow-compare.mjs legacy default drifted from ${CANONICAL_FILE}`,
  );
});

test("shadow-compare carries no origin literal of its own", () => {
  const source = read("ci/shadow-compare.mjs");
  assert.equal(
    countOccurrences(source, PIN_STAGING_ORIGIN),
    0,
    `ci/shadow-compare.mjs must import ${CANONICAL_FILE} instead of repeating the staging literal`,
  );
  assert.equal(
    countOccurrences(source, `"${PIN_APEX_ORIGIN}"`),
    0,
    `ci/shadow-compare.mjs must import ${CANONICAL_FILE} instead of repeating the apex literal`,
  );
});

test("kit-parity runtime carries no staging host literal of its own", () => {
  const source = read("ci/kit-parity-gates.mjs");
  const fixturesAt = source.indexOf("function goodFixture()");
  assert.ok(
    fixturesAt > 0,
    "ci/kit-parity-gates.mjs must keep goodFixture() as the start of the unit-mode fixtures",
  );
  assert.equal(
    countOccurrences(source.slice(0, fixturesAt), new URL(PIN_STAGING_ORIGIN).hostname),
    0,
    `ci/kit-parity-gates.mjs runtime must derive the staging host from ${CANONICAL_FILE} instead of repeating the literal`,
  );
});

test("seed carries no QA snowflake literal of its own", () => {
  const source = read("bin/seed-staging.mjs");
  for (const id of [PIN_QA_MEMBER_ID, PIN_QA_MODERATOR_ID]) {
    assert.equal(
      countOccurrences(source, id),
      0,
      `bin/seed-staging.mjs must import QA snowflake ${id} from ${CANONICAL_FILE} instead of repeating it`,
    );
  }
});

test("lighthouse origin allowlist keeps the canonical origins as fail-closed literals", async () => {
  const constants = await canonical();
  const { ALLOWED_ORIGINS } = require("../ci/lighthouse-origin-lib.cjs");
  assert.deepEqual(
    [...ALLOWED_ORIGINS],
    [constants.STAGING_ORIGIN, constants.APEX_ORIGIN, constants.WWW_ORIGIN],
    `ci/lighthouse-origin-lib.cjs is a fail-closed CJS allowlist: its literals drifted from ${CANONICAL_FILE}`,
  );
});

test("production deploy gate origin is the canonical apex, not a literal", async () => {
  const constants = await canonical();
  assert.equal(
    PRODUCTION_ORIGIN,
    constants.APEX_ORIGIN,
    `ci/production-deploy-gate.mjs drifted from ${CANONICAL_FILE}: gate=${PRODUCTION_ORIGIN} canonical=${constants.APEX_ORIGIN}`,
  );
  assert.equal(
    countOccurrences(read("ci/production-deploy-gate.mjs"), `"${PIN_APEX_ORIGIN}"`),
    0,
    `ci/production-deploy-gate.mjs must alias ${CANONICAL_FILE} instead of repeating the apex literal`,
  );
});

test("explorer origin equals the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    EXPLORE_ORIGIN,
    constants.STAGING_ORIGIN,
    `e2e/explore/crawl-utils.mjs drifted from ${CANONICAL_FILE}: explorer=${EXPLORE_ORIGIN} canonical=${constants.STAGING_ORIGIN}`,
  );
  assert.equal(
    countOccurrences(read("e2e/explore/crawl-utils.mjs"), PIN_STAGING_ORIGIN),
    0,
    `e2e/explore/crawl-utils.mjs must alias ${CANONICAL_FILE} instead of repeating the staging literal`,
  );
});

test("explorer origin helpers keep their staging behavior", () => {
  assert.equal(
    crawlablePath("/events", `${PIN_STAGING_ORIGIN}/`),
    "/events",
    "crawlablePath must still crawl same-origin staging paths",
  );
  assert.equal(
    crawlablePath("/events", `${PIN_STAGING_ORIGIN}/`, PIN_STAGING_ORIGIN),
    "/events",
    "crawlablePath must still accept the staging origin explicitly",
  );
  assert.equal(
    crawlablePath("https://evil.invalid/", `${PIN_STAGING_ORIGIN}/`),
    null,
    "crawlablePath must still refuse off-origin links",
  );
  assert.equal(
    landedOffOrigin(`${PIN_APEX_ORIGIN}/discord`),
    true,
    "landedOffOrigin must still flag off-staging landings",
  );
  assert.equal(
    landedOffOrigin(`${PIN_STAGING_ORIGIN}/events`),
    false,
    "landedOffOrigin must still accept staging landings",
  );
});

test("parity allowlist admits the canonical staging host", async () => {
  const constants = await canonical();
  const stagingHost = new URL(constants.STAGING_ORIGIN).hostname;
  assert.equal(
    isAllowlistedHost(stagingHost),
    true,
    `ci/kit-parity-gates.mjs must admit the ${CANONICAL_FILE} staging host`,
  );
  assert.equal(isAllowlistedHost("a.workers.dev"), true, "preview hosts stay allowlisted");
  assert.equal(isAllowlistedHost("evil.invalid"), false, "arbitrary hosts stay refused");
});

test("parity-origin selftest passes against the canonical import", async () => {
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(
    process.execPath,
    [join(ROOT, "ci/kit-parity-origin.mjs"), "--selftest"],
    { cwd: ROOT, timeout: 30_000 },
  );
  assert.match(stdout, /cases passed/, "kit-parity-origin selftest must stay green");
});

test("lighthouse-origin selftest passes against the canonical import", async () => {
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(
    process.execPath,
    [join(ROOT, "ci/lighthouse-origin-run.mjs"), "--selftest"],
    { cwd: ROOT, timeout: 30_000 },
  );
  assert.match(stdout, /selftest: ok/, "lighthouse-origin selftest must stay green");
});

test("staging guard keeps its pinned staging literal", async () => {
  const constants = await canonical();
  const source = read("e2e/staging-guard.mjs");
  const raw = source.match(/https:\/\/[^\s"']+/g) ?? [];
  const literals = [...new Set(raw.map((url) => url.replace(/[.,;]+$/, "")))];
  assert.deepEqual(
    literals,
    [constants.STAGING_ORIGIN],
    `e2e/staging-guard.mjs is a fail-closed guard: its pinned staging literal drifted from ${CANONICAL_FILE}: found ${JSON.stringify(literals)} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("staging guard agrees with the canonical staging origin", async () => {
  const constants = await canonical();
  assert.equal(
    requireStagingOrigin(constants.STAGING_ORIGIN),
    constants.STAGING_ORIGIN,
    `e2e/staging-guard.mjs drifted from ${CANONICAL_FILE}`,
  );
  assert.throws(
    () => requireStagingOrigin(constants.APEX_ORIGIN),
    /Staging E2E runs only against/,
    "staging guard must still refuse the apex",
  );
  assert.throws(
    () => requireStagingOrigin("https://evil.invalid/"),
    /Staging E2E runs only against/,
    "staging guard must still refuse unknown hosts",
  );
});

test("watch guard origins equal the canonical origin set", async () => {
  const constants = await canonical();
  assert.deepEqual(
    [...WATCH_ORIGINS],
    [constants.STAGING_ORIGIN, constants.APEX_ORIGIN, constants.WWW_ORIGIN],
    `e2e/watch-guard.mjs drifted from ${CANONICAL_FILE}`,
  );
});

test("watch guard admits the canonical origins and refuses the rest", async () => {
  const constants = await canonical();
  for (const origin of [constants.STAGING_ORIGIN, constants.APEX_ORIGIN, constants.WWW_ORIGIN]) {
    assert.equal(
      requireWatchOrigin(origin),
      origin,
      `watch guard must admit ${CANONICAL_FILE} origin ${origin}`,
    );
  }
  assert.throws(
    () => requireWatchOrigin("https://evil.invalid/"),
    /Watch journeys run only against/,
    "watch guard must still refuse unknown hosts",
  );
});

test("src/qa.ts staging origin tracks the canonical staging origin", async () => {
  const constants = await canonical();
  const qa = await qaModule();
  assert.equal(
    qa.STAGING_APP_URL,
    constants.STAGING_ORIGIN,
    `src/qa.ts drifted from ${CANONICAL_FILE}: src=${qa.STAGING_APP_URL} canonical=${constants.STAGING_ORIGIN}`,
  );
});

test("src/qa.ts QA identities track the canonical snowflakes", async () => {
  const constants = await canonical();
  const qa = await qaModule();
  assert.equal(
    qa.QA_IDENTITIES["qa-member"].discordId,
    constants.QA_MEMBER_DISCORD_ID,
    `src/qa.ts qa-member snowflake drifted from ${CANONICAL_FILE}`,
  );
  assert.equal(
    qa.QA_IDENTITIES["qa-moderator"].discordId,
    constants.QA_MODERATOR_DISCORD_ID,
    `src/qa.ts qa-moderator snowflake drifted from ${CANONICAL_FILE}`,
  );
});

const E2E_QA_FIXTURES = [
  ["e2e/staging/fixtures.ts", "QA_MEMBER_DISCORD_ID"],
  ["e2e/profile.spec.ts", "QA_MEMBER_DISCORD_ID"],
  ["e2e/staging/profile.spec.ts", "QA_MEMBER_DISCORD_ID"],
  ["e2e/kit-parity/parity.spec.ts", "QA_MODERATOR_DISCORD_ID"],
  ["e2e/activity-log.spec.ts", "QA_MODERATOR_DISCORD_ID"],
];

for (const [rel, exportName] of E2E_QA_FIXTURES) {
  test(`${rel} shares or pins the canonical ${exportName}`, async () => {
    const constants = await canonical();
    const source = read(rel);
    const ids = source.match(/90000000000000139[67]/g) ?? [];
    if (ids.length > 0) {
      for (const id of ids) {
        assert.equal(
          id,
          constants[exportName],
          `${rel} QA snowflake ${id} drifted from ${CANONICAL_FILE} ${exportName}`,
        );
      }
    } else {
      assert.match(
        source,
        /from\s+["'][^"']*(src\/qa|operator-constants)[^"']*["']/,
        `${rel} must import the QA snowflakes from src/qa.ts or ${CANONICAL_FILE}`,
      );
    }
  });
}

test("smoke probe key is exported from bin/smoke.mjs", async () => {
  const smokeModule = await import("../bin/smoke.mjs");
  assert.equal(
    smokeModule.SMOKE_PROBE_KEY,
    PIN_PROBE_VALUE,
    "bin/smoke.mjs must export SMOKE_PROBE_KEY for the single-source probe contract",
  );
});

test("smoke probe key is defined once and referenced by name", () => {
  const source = read("bin/smoke.mjs");
  assert.match(
    source,
    new RegExp(`export\\s+const\\s+SMOKE_PROBE_KEY\\s*=\\s*"${PIN_PROBE_VALUE}"`),
    "bin/smoke.mjs must define export const SMOKE_PROBE_KEY with the pinned probe value",
  );
  assert.equal(
    countOccurrences(source, PIN_PROBE_VALUE),
    1,
    "bin/smoke.mjs must carry the probe literal exactly once (the export); routes reference SMOKE_PROBE_KEY",
  );
  assert.ok(
    countOccurrences(source, "SMOKE_PROBE_KEY") >= 2,
    "bin/smoke.mjs routes must reference SMOKE_PROBE_KEY instead of repeating the literal",
  );
});

test("smoke routes keep probing the public and detail contracts", () => {
  const source = read("bin/smoke.mjs");
  assert.ok(
    source.includes("/api/public/events/"),
    "bin/smoke.mjs must keep probing the public missing-event contract",
  );
  assert.ok(
    source.includes("/e/"),
    "bin/smoke.mjs must keep probing the detail missing-page contract",
  );
});

const SMOKE_FIXTURES_IMPORTING_PROBE_KEY = [
  "test/smoke.test.mjs",
  "test/smoke-public-api-acceptance.test.mjs",
  "test/smoke-ordinary-traffic-identity-acceptance.test.mjs",
  "ci/gradual-promote-gate-acceptance.test.mjs",
];

for (const rel of SMOKE_FIXTURES_IMPORTING_PROBE_KEY) {
  test(`${rel} imports the probe key instead of copying it`, () => {
    const source = read(rel);
    assert.match(
      source,
      /import\s*\{[^}]*\bSMOKE_PROBE_KEY\b[^}]*\}\s*from\s+["']\.\.\/bin\/smoke\.mjs["']/,
      `${rel} must import SMOKE_PROBE_KEY from ../bin/smoke.mjs`,
    );
    assert.equal(
      countOccurrences(source, PIN_PROBE_VALUE),
      0,
      `${rel} must carry no probe literal copies; refer to SMOKE_PROBE_KEY by name, even in comments`,
    );
  });
}

test("gradual-promote proof fixture keeps its pinned probe route byte-equal to SMOKE_PROBE_KEY", async () => {
  const { SMOKE_PROBE_KEY } = await import("../bin/smoke.mjs");
  const source = read("ci/gradual-promote-proof/fixture.mjs");
  const routes = source.match(/"\/api\/public\/events\/[^"]*"/g) ?? [];
  assert.deepEqual(
    routes,
    [`"/api/public/events/${SMOKE_PROBE_KEY}"`],
    `ci/gradual-promote-proof/fixture.mjs probe route drifted from SMOKE_PROBE_KEY in bin/smoke.mjs: found ${JSON.stringify(routes)}`,
  );
});
