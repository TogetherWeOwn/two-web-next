import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { fileURLToPath } from "node:url";
import { first, preRollback, soakEnv, trustedReads } from "../test/fixtures/staging-soak-http.mjs";
import { verifyOrdinaryLedger } from "./check-production-secrets.mjs";
import {
  inventory,
  ledgerPrefixes,
  productionUploadConfig,
  verifyReady,
  verifyStagingProof,
} from "./kit-cutover-evidence.mjs";
import {
  expectedGameReviews,
  ledgerMode,
  selection,
  undoMessage,
  uploadCutover,
  verifyAuthVersion,
  verifyCutoverUndo,
  verifyEmberUndoVersion,
  verifyLiveReviewTerms,
  verifyReviewRetentionEpoch,
  verifyOperatorDenial,
  verifyPrivacyPolicy,
  PRODUCTION_GDA_ORIGIN,
  reissueDeployArgs,
  requireInheritedSecrets,
  restoreCutoverSecretSource,
  verifyProducer,
  verifyReissuePromotion,
  verifySecretUpdates,
  verifyUndoVersion,
} from "./kit-cutover-deploy.mjs";
import { packageCutover } from "./kit-cutover-package.mjs";
import { STAGING_ORIGIN } from "./operator-constants.mjs";
import { KIT_ROUTE_FLAGS, verifyAllocationSoak } from "./production-deploy-gate.mjs";
import { deploymentTarget } from "./staging-deploy-gate.mjs";
import { resolveStagingCandidate } from "./staging-provenance.mjs";

const sourceSha = "a".repeat(40);
const digest = "b".repeat(64);
const undoDigest = "c".repeat(64);
const hono = "11111111-1111-1111-1111-111111111111";
const kit = "22222222-2222-2222-2222-222222222222";
const identity = { sourceSha, runId: "21", runAttempt: "3", digest };

test("cutover restores only the serving version's secrets after rollback", async (t) => {
  const restored = "33333333-3333-3333-3333-333333333333";
  const baseline = { name: "BASELINE", type: "secret_text" };
  const extra = { name: "REVERTED_FLAG", type: "secret_text" };
  const version = (id, bindings) => ({ id, resources: { bindings } });
  const serving = version(hono, [baseline]);
  const inactive = version(kit, [baseline, extra]);
  const repaired = version(restored, [baseline]);
  const versions = new Map([
    [kit, inactive],
    [restored, repaired],
  ]);
  let latest = hono;
  const requireServing = t.mock.fn((id) => assert.equal(id, hono));
  const fetchImpl = t.mock.fn(async (url, options) => {
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/workers/workers/two-web-next-production/versions/latest`,
    );
    assert.equal(options.method, "PATCH");
    assert.equal(options.redirect, "error");
    const body = JSON.parse(options.body);
    assert.deepEqual(body.env, {
      BASELINE: { type: "inherit", version_id: hono },
      REVERTED_FLAG: null,
    });
    assert.equal(body.annotations["workers/tag"], `rollback-secrets-${hono}-${kit}`);
    latest = restored;
    return Response.json({ success: true, result: { id: restored } });
  });
  const deps = {
    latest: () => latest,
    view: (id) => versions.get(id),
    requireServing,
    env: { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "fixture" },
    fetchImpl,
  };
  await restoreCutoverSecretSource(serving, deps);
  assert.equal(fetchImpl.mock.callCount(), 0);

  latest = kit;
  await restoreCutoverSecretSource(serving, deps);
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.equal(requireServing.mock.callCount(), 3);

  latest = kit;
  versions.set(restored, version(restored, [baseline, extra]));
  await assert.rejects(restoreCutoverSecretSource(serving, deps), /secret bindings differ/);
  requireInheritedSecrets(serving, repaired);
  assert.throws(() => requireInheritedSecrets(serving, inactive), /secret bindings differ/);
  assert.throws(
    () => requireInheritedSecrets(serving, version(kit, [{ ...baseline, type: "plain_text" }])),
    /secret bindings differ/,
  );
});
const proofUpload = {
  name: "Retain successful isolated cutover proof",
  status: "completed",
  conclusion: "success",
};

function completedCutoverJob({ runId, runAttempt }) {
  return {
    id: 25,
    name: "isolated-cutover",
    run_id: Number(runId),
    run_attempt: Number(runAttempt),
    status: "completed",
    conclusion: "success",
    steps: [proofUpload],
  };
}

const emberUndoVersion = {
  id: kit,
  annotations: {
    "workers/tag": `${sourceSha}-99-1`,
    "workers/message": `two-web-cutover-kit:${undoDigest}`,
  },
};

const readbackSection = "## Ember release input readback";
const qualificationPin = `21:3:${digest}`;
const readbackFields = {
  candidate_sha: sourceSha,
  candidate_pin: qualificationPin,
  hono_sha: sourceSha,
  hono_pin: qualificationPin,
  hono_serving_version: hono,
  hono_version_id: hono,
  hono_tag: `${sourceSha}-99-1`,
  hono_annotation: undoMessage(digest),
};

function evidencePacket(fields) {
  return [
    "# Release evidence",
    "",
    "Historical candidate and private notes go here.",
    "",
    readbackSection,
    "",
    "```text",
    ...Object.entries(fields).map(([field, value]) => `${field}=${value}`),
    "```",
    "",
    "### Further release evidence",
  ].join("\n");
}

function offlineReadback(input) {
  const cli = fileURLToPath(new URL("./read-ember-release-evidence.mjs", import.meta.url));
  return spawnSync(process.execPath, [cli], { input, encoding: "utf8", env: {}, timeout: 5_000 });
}

function assertReadbackRejected(input) {
  const result = offlineReadback(input);
  assert.equal(result.status, 1, result.error?.message);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    "Ember release readback failed. Check the evidence section, candidate pin and Hono undo binding.\n",
  );
}

test("offline Ember readback emits only the candidate and bound production undo identifiers", () => {
  const result = offlineReadback(evidencePacket(readbackFields).replaceAll("\n", "\r\n"));
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    mode: "ember",
    candidateSha: sourceSha,
    qualificationPin,
    honoUndoVersion: hono,
    undoManifestSha256: digest,
  });
});

test("offline Ember readback refuses mismatched, absent and ambiguous evidence without echoing it", () => {
  const otherSha = "d".repeat(40);
  const otherEvidence = [
    { candidate_pin: `21:03:${digest}`, hono_pin: `21:03:${digest}` },
    { hono_sha: otherSha },
    { hono_pin: `21:4:${digest}` },
    { hono_serving_version: kit },
    { hono_tag: `${otherSha}-99-1` },
    { hono_annotation: undoMessage(undoDigest) },
    { hono_annotation: "" },
    { candidate_sha: "private-note-that-must-not-appear" },
  ];
  const packet = evidencePacket(readbackFields);
  const rejected = [
    ...otherEvidence.map((changes) => evidencePacket({ ...readbackFields, ...changes })),
    ...Object.keys(readbackFields).map((absent) =>
      evidencePacket(
        Object.fromEntries(Object.entries(readbackFields).filter(([key]) => key !== absent)),
      ),
    ),
    packet.replace(readbackSection, "## Historical candidate"),
    `${packet}\n${packet}`,
  ];
  for (const input of rejected) assertReadbackRejected(input);
});

test("offline Ember readback ignores archived readbacks in Markdown fences", () => {
  const previous = evidencePacket({
    ...readbackFields,
    candidate_pin: `20:1:${digest}`,
    hono_pin: `20:1:${digest}`,
  });
  const current = evidencePacket(readbackFields);
  for (const fence of ["````", "~~~"]) {
    const archive = `${fence}markdown\n${fence}example\n<!--\n${previous}\n${fence}\n`;
    assertReadbackRejected(archive);
    const result = offlineReadback(`${archive}\n${current}`);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(JSON.parse(result.stdout).qualificationPin, qualificationPin);
  }
});

test("offline Ember readback ignores commented headings and fence markers", () => {
  const comment = "<!-- Example fence\n```text\n-->\n";
  const current = evidencePacket(readbackFields);
  const result = offlineReadback(`${comment}\n${current}`);
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(JSON.parse(result.stdout).qualificationPin, qualificationPin);
  assertReadbackRejected(`${comment}\n${current}\n${current}`);
  assertReadbackRejected(`<!-- Archived evidence\n${current}\n-->`);
});

test("offline Ember readback enforces the byte limit and UTF-8 decoding", () => {
  const packet = Buffer.from(`${evidencePacket(readbackFields)}\n`);
  const atLimit = Buffer.concat([packet, Buffer.alloc(512 * 1024 - packet.length, 32)]);
  const result = offlineReadback(atLimit);
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(JSON.parse(result.stdout).qualificationPin, qualificationPin);
  assertReadbackRejected(Buffer.concat([atLimit, Buffer.from(" ")]));
  assertReadbackRejected(Buffer.concat([packet, Buffer.from([0xff])]));
  assertReadbackRejected("");
});

test("failed Hono dry run removes build scratch without publishing a packet digest", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "cutover-hono-dry-run-test-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const repo = join(fixture, "repo");
  const assets = join(fixture, "installed/cloudflare");
  const runnerTemp = join(fixture, "runner");
  const packet = join(fixture, "packet");
  const output = join(fixture, "github-output");
  const summary = join(fixture, "github-summary");
  const siblingEvidence = join(runnerTemp, "hono-cutover-build-neighbor/evidence.txt");
  const name = "two-web-next-production";
  const wrangler = { version: "1.2.3" };
  const workerFirst = { run_worker_first: true };
  const sourceFiles = {
    "wrangler.jsonc": { assets: workerFirst, env: { production: { name, main: "src/worker.ts" } } },
    "web/wrangler.production.jsonc": {
      name,
      main: ".svelte-kit/cloudflare/_worker.js",
      vars: Object.fromEntries(KIT_ROUTE_FLAGS.map((flag) => [flag, "false"])),
      triggers: { crons: [] },
      workers_dev: false,
      preview_urls: false,
      assets: { ...workerFirst, directory: ".svelte-kit/cloudflare" },
    },
    "drizzle/meta/_journal.json": { entries: [] },
    "package-lock.json": { packages: { "node_modules/wrangler": wrangler } },
    "node_modules/wrangler/package.json": wrangler,
  };
  for (const [file, data] of Object.entries(sourceFiles)) {
    const path = join(repo, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(data));
  }
  for (const [file, bytes] of [
    [join(repo, "public/fixture.txt"), "synthetic Hono asset"],
    [join(assets, "_worker.js"), "synthetic Kit facade"],
    [join(assets, "kit-adapter.js"), "synthetic Kit adapter"],
    [siblingEvidence, "neighboring scratch evidence"],
    [output, "existing_output=fixture\n"],
    [summary, "Existing fixture summary\n"],
  ]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const stub = join(repo, "node_modules/.bin/wrangler");
  await mkdir(dirname(stub));
  await writeFile(
    stub,
    `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5" = "deploy --dry-run --env production --outdir"
test "\${6%/*}" = "$RUNNER_TEMP"
case "\${6##*/}" in
  hono-cutover-build-*) ;;
  *) exit 2 ;;
esac
test -d "$6"
printf 'synthetic partial Hono bundle' > "$6/worker.js"
printf '%s' "$6" > "$RUNNER_TEMP/wrangler-outdir"
exit 31
`,
    { mode: 0o755 },
  );

  for (const [key, value] of Object.entries({
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const kitFiles = await inventory(assets);
  const files = Object.fromEntries(
    Object.entries(kitFiles).map(([path, hash]) => [`cloudflare/${path}`, hash]),
  );
  const { runId, runAttempt } = identity;
  await assert.rejects(
    packageCutover(packet, repo, { assets }, { files }, { sourceSha, runId, runAttempt }),
    { status: 31 },
  );

  const scratch = await readFile(join(runnerTemp, "wrangler-outdir"), "utf8");
  assert.equal(dirname(scratch), runnerTemp);
  await assert.rejects(lstat(scratch), { code: "ENOENT" });
  assert.equal(await readFile(siblingEvidence, "utf8"), "neighboring scratch evidence");

  await assert.rejects(lstat(packet), { code: "ENOENT" });
  assert.equal(await readFile(join(repo, "public/fixture.txt"), "utf8"), "synthetic Hono asset");
  assert.deepEqual(await inventory(assets), kitFiles);
  assert.equal(await readFile(output, "utf8"), "existing_output=fixture\n");
  assert.equal(await readFile(summary, "utf8"), "Existing fixture summary\n");
});

test("cutover select publishes only verified producer outputs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kit-cutover-select-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./kit-cutover-deploy.mjs", import.meta.url));
  const priorOutput = "previous=preserved\n";
  const own = { full_name: "TogetherWeOwn/two-web-next", fork: false, id: 23 };
  const producer = {
    id: 21,
    run_attempt: 3,
    repository: own,
    head_repository: own,
    head_sha: sourceSha,
    path: ".github/workflows/xfs-qualification.yml",
    head_branch: "main",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
  };
  const ember = {
    CUTOVER_MODE: "ember",
    CUTOVER_PIN: `21:3:${digest}`,
    CUTOVER_UNDO_VERSION: hono,
    INPUT_SHA: sourceSha,
    DEPLOY_SHA: sourceSha,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    PRODUCTION_AUTO_PROMOTE_DISABLED: "true",
    GITHUB_TOKEN: "synthetic",
  };

  const fetchStub = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async (input) => {
      const { attempt, jobs } = JSON.parse(process.env.SYNTHETIC_CUTOVER_PRODUCER);
      const { pathname, search } = new URL(input);
      const attemptPath = "/repos/TogetherWeOwn/two-web-next/actions/runs/21/attempts/3";
      if (attempt && pathname === attemptPath && !search) return Response.json(attempt);
      if (jobs && pathname === attemptPath + "/jobs" && search === "?per_page=100&page=1") {
        return Response.json(jobs);
      }
      throw new Error("unexpected producer lookup");
    };
  `)}`;

  function select(name, env, responses = {}) {
    const path = join(dir, name);
    writeFileSync(path, priorOutput);
    const result = spawnSync(process.execPath, ["--import", fetchStub, script, "select"], {
      env: {
        ...env,
        GITHUB_OUTPUT: path,
        SYNTHETIC_CUTOVER_PRODUCER: JSON.stringify(responses),
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return { ...result, output: readFileSync(path, "utf8") };
  }

  await t.test("refused Ember producer preserves the existing output", () => {
    const rejected = { ...producer, run_attempt: 2 };
    const result = select("refused", ember, { attempt: rejected });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /inconsistent GitHub attempt metadata/);
    assert.equal(result.output, priorOutput);
  });

  await t.test("verified Ember producer publishes mode, run and attempt", () => {
    const result = select("verified", ember, {
      attempt: producer,
      jobs: { total_count: 1, jobs: [completedCutoverJob(identity)] },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `${priorOutput}mode=ember\nrun_id=21\nrun_attempt=3\n`);
  });

  await t.test("ordinary selection publishes only mode without fetching", () => {
    const result = select("ordinary", {});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `${priorOutput}mode=ordinary\n`);
  });
});

test("cutover requires explicit protected selection and the paired Hono UUID", () => {
  const active = {
    CUTOVER_MODE: "kit",
    CUTOVER_PIN: `21:3:${digest}`,
    CUTOVER_UNDO_VERSION: hono,
    INPUT_SHA: sourceSha,
    DEPLOY_SHA: sourceSha,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    PRODUCTION_AUTO_PROMOTE_DISABLED: "true",
  };
  assert.deepEqual(selection({}), { mode: "ordinary" });
  assert.deepEqual(selection(active), { mode: "kit", undo: hono, ...identity });
  const ember = { ...active, CUTOVER_MODE: "ember" };
  assert.deepEqual(selection(ember), { mode: "ember", undo: hono, ...identity });
  const admin = { ...active, CUTOVER_MODE: "admin", CUTOVER_UNDO_VERSION: kit };
  assert.throws(() => selection(admin), /undo digest/);
  const selected = selection({ ...admin, CUTOVER_UNDO_DIGEST: undoDigest });
  assert.deepEqual(selected, { ...identity, mode: "admin", undo: kit, undoDigest });
  const auth = { ...admin, CUTOVER_MODE: "auth" };
  assert.throws(() => selection(auth), /undo digest/);
  assert.deepEqual(selection({ ...auth, CUTOVER_UNDO_DIGEST: undoDigest }), {
    ...selected,
    mode: "auth",
  });
  const prepare = selection({ ...active, CUTOVER_MODE: "hono", CUTOVER_UNDO_VERSION: "" });
  assert.deepEqual(prepare, { ...identity, mode: "hono", undo: "" });
  for (const change of [
    { CUTOVER_MODE: "" },
    { CUTOVER_MODE: "hono" },
    { GITHUB_EVENT_NAME: "workflow_run" },
    { GITHUB_REF: "refs/heads/topic" },
    { INPUT_SHA: "" },
    { DEPLOY_SHA: "d".repeat(40) },
    { CUTOVER_PIN: `21:03:${digest}` },
    { CUTOVER_UNDO_VERSION: "" },
    { PRODUCTION_AUTO_PROMOTE_DISABLED: "false" },
    { MIGRATIONS_APPLIED: "true" },
  ]) {
    assert.throws(() => selection({ ...active, ...change }));
  }
});

test("protected Hono undo verifies the pinned Worker version metadata", () => {
  const pin = { ...identity, undo: hono };
  const version = {
    id: hono,
    annotations: {
      // Wrangler tags the version with the upload run and attempt.
      "workers/tag": `${sourceSha}-99-1`,
      "workers/message": `two-web-cutover-undo:${digest}`,
    },
  };
  verifyUndoVersion(version, pin);
  assert.throws(() => verifyUndoVersion(version, { ...pin, undo: kit }), /Hono undo artifact/);
  assert.throws(
    () => verifyUndoVersion(version, { ...pin, digest: "d".repeat(64) }),
    /Hono undo artifact/,
  );
  for (const [reason, tag] of [
    ["wrong source commit", `${"d".repeat(40)}-99-1`],
    ["invalid run attempt", `${sourceSha}-99-01`],
  ]) {
    const mismatched = { ...version, annotations: { ...version.annotations, "workers/tag": tag } };
    assert.throws(() => verifyUndoVersion(mismatched, pin), /Hono undo artifact/, reason);
  }
});

test("Auth verifies exact production Kit versions and preserves Ember and Admin", () => {
  const text = (name, value) => ({ name, text: value, type: "plain_text" });
  const bindings = [
    text("APP_URL", "https://togetherweown.com"),
    text("KIT_ROUTE_EMBER_PAGES", "true"),
    text("KIT_ROUTE_ADMIN", "true"),
    text("KIT_ROUTE_AUTH", "false"),
    text("DISCORD_LIVE_SOCKET_ENABLED", "false"),
  ];
  const observed = (rows) => ({ ...emberUndoVersion, resources: { bindings: rows } });
  const spec = { id: kit, commit: sourceSha, digest: undoDigest, auth: false };
  verifyAuthVersion(observed(bindings), spec);
  for (const [name, value] of [
    ["KIT_ROUTE_EMBER_PAGES", "false"],
    ["KIT_ROUTE_ADMIN", "false"],
    ["KIT_ROUTE_AUTH", "true"],
    ["DISCORD_LIVE_SOCKET_ENABLED", "true"],
    ["KIT_ROUTE_PUBLIC_API", "true"],
  ]) {
    const changed = observed([
      ...bindings.filter((binding) => binding.name !== name),
      text(name, value),
    ]);
    assert.throws(() => verifyAuthVersion(changed, spec));
    if (name === "KIT_ROUTE_AUTH") verifyAuthVersion(changed, { ...spec, auth: true });
  }
  assert.throws(() =>
    verifyAuthVersion(observed(bindings.filter((b) => b.name !== "KIT_ROUTE_AUTH")), spec),
  );
  assert.throws(() => verifyAuthVersion(observed(bindings), { ...spec, digest }));
});

test("Auth refresh requires protected selection and an Auth-on undo and upload", async (t) => {
  const env = {
    CUTOVER_MODE: "auth-refresh",
    CUTOVER_PIN: `21:3:${digest}`,
    CUTOVER_UNDO_VERSION: kit,
    CUTOVER_UNDO_DIGEST: undoDigest,
    INPUT_SHA: sourceSha,
    DEPLOY_SHA: sourceSha,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    PRODUCTION_AUTO_PROMOTE_DISABLED: "true",
    GITHUB_RUN_ID: "99",
    GITHUB_RUN_ATTEMPT: "1",
  };
  const pin = selection(env);
  assert.deepEqual(pin, { ...identity, mode: "auth-refresh", undo: kit, undoDigest });
  assert.throws(() => selection({ ...env, REISSUE_VERSION: hono }), /original release packet/);
  assert.throws(() => selection({ ...env, PROVISION_SECRETS: "true" }), /require version reissue/);
  assert.equal(
    selection({ ...env, CUTOVER_UNDO_DIGEST: digest, REISSUE_VERSION: hono }).reissue,
    hono,
  );
  const catalogReissue = {
    ...env,
    CUTOVER_MODE: "catalog",
    CUTOVER_UNDO_DIGEST: digest,
    REISSUE_VERSION: hono,
    PROVISION_SECRETS: "true",
  };
  assert.deepEqual(
    [selection(catalogReissue).mode, selection(catalogReissue).reissue],
    ["catalog", hono],
  );
  assert.throws(
    () => selection({ ...catalogReissue, CUTOVER_MODE: "auth" }),
    /requires Auth refresh or catalog/,
  );
  const { entries: journal } = JSON.parse(
    readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
  );
  const catalogMode = ledgerMode(selection(catalogReissue));
  assert.equal(catalogMode, "catalog");
  const latestMigrationNumber = journal.at(-1).tag.split("_", 1)[0];
  assert.deepEqual(ledgerPrefixes(journal, catalogMode), {
    [latestMigrationNumber]: journal.map(({ when }) => when),
  });
  assert.throws(
    () => selection({ ...env, ENABLE_GAME_REVIEWS: "true" }),
    /staged catalog promotion/,
  );
  assert.throws(
    () => selection({ ...catalogReissue, ENABLE_GAME_REVIEWS: "true" }),
    /staged catalog promotion/,
  );
  assert.equal(
    selection({ ...env, CUTOVER_MODE: "catalog", ENABLE_GAME_REVIEWS: "true" }).gameReviews,
    true,
  );
  const authReissue = { ...env, CUTOVER_UNDO_DIGEST: digest, REISSUE_VERSION: hono };
  assert.equal(ledgerMode(selection(authReissue)), "reissue");
  assert.equal(ledgerMode(pin), "auth-refresh");
  for (const change of [
    { INPUT_SHA: "" },
    { GITHUB_EVENT_NAME: "schedule" },
    { GITHUB_REF: "refs/heads/topic" },
    { CUTOVER_UNDO_DIGEST: "" },
    { CUTOVER_UNDO_VERSION: "" },
    { PRODUCTION_AUTO_PROMOTE_DISABLED: "false" },
    { MIGRATIONS_APPLIED: "true" },
  ]) {
    assert.throws(() => selection({ ...env, ...change }));
  }

  const version = (id, digest, auth) => ({
    ...emberUndoVersion,
    id,
    annotations: {
      "workers/tag": `${sourceSha}-99-1`,
      "workers/message": `two-web-cutover-kit:${digest}`,
    },
    resources: {
      bindings: Object.entries({
        APP_URL: "https://togetherweown.com",
        KIT_ROUTE_EMBER_PAGES: "true",
        KIT_ROUTE_ADMIN: "true",
        KIT_ROUTE_AUTH: auth,
      }).map(([name, text]) => ({ name, text, type: "plain_text" })),
    },
  });
  const catalogMap = '{"steam":{"1091500":1877}}';
  const catalogVersion = version(kit, undoDigest, "true");
  const bindings = catalogVersion.resources.bindings;
  for (const name of ["KIT_ROUTE_SEO", "DEALS_HUB_ENABLED", "IGDB_GAMES_ENABLED"]) {
    bindings.push({ name, type: "plain_text", text: "true" });
  }
  bindings.push({ name: "DEALS_PRODUCT_MAP", type: "plain_text", text: catalogMap });
  for (const name of ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]) {
    bindings.push({ name, type: "secret_text" });
  }
  const catalog = { id: kit, commit: sourceSha, digest: undoDigest, auth: true, catalogMap };
  verifyAuthVersion(catalogVersion, catalog);
  const steamCatalog = { ...catalog, gameExtras: "true" };
  assert.throws(() => verifyAuthVersion(catalogVersion, steamCatalog), /unexpected Steam store/);
  const steamVersion = structuredClone(catalogVersion);
  const steamBinding = { name: "GAME_EXTRAS_ENABLED", type: "plain_text", text: "true" };
  steamVersion.resources.bindings.push(steamBinding);
  verifyAuthVersion(steamVersion, steamCatalog);
  steamBinding.text = "false";
  assert.throws(() => verifyAuthVersion(steamVersion, steamCatalog), /unexpected Steam store/);
  const reissuePin = { mode: "catalog", sourceSha, digest: undoDigest, reissue: kit };
  const authOnly = version(kit, undoDigest, "true");
  const activation = { mode: "catalog", undo: kit, undoDigest, gameReviews: true };
  verifyCutoverUndo(catalogVersion, activation, sourceSha);
  assert.throws(
    () => verifyCutoverUndo(authOnly, activation, sourceSha),
    /requires a serving catalog rollback version/,
  );
  assert.equal(verifyReissuePromotion(catalogVersion, catalogVersion, reissuePin), false);
  const reviewsOn = structuredClone(catalogVersion);
  reviewsOn.resources.bindings.push({
    name: "GAME_REVIEWS_ENABLED",
    type: "plain_text",
    text: "true",
  });
  assert.equal(verifyReissuePromotion(reviewsOn, reviewsOn, reissuePin), true);
  assert.throws(
    () => verifyReissuePromotion(catalogVersion, reviewsOn, reissuePin),
    /unexpected game review binding/,
  );
  assert.throws(() => verifyReissuePromotion(authOnly, catalogVersion, reissuePin));
  assert.throws(
    () => verifyReissuePromotion(catalogVersion, authOnly, reissuePin),
    /no product map/,
  );
  const otherMap = structuredClone(catalogVersion);
  otherMap.resources.bindings.find((b) => b.name === "DEALS_PRODUCT_MAP").text = '{"steam":{}}';
  assert.throws(() => verifyReissuePromotion(otherMap, catalogVersion, reissuePin));
  verifyReissuePromotion(authOnly, authOnly, { ...reissuePin, mode: "auth-refresh" });
  assert.throws(() =>
    verifyReissuePromotion(catalogVersion, catalogVersion, { ...reissuePin, mode: "auth-refresh" }),
  );
  const current = new Map(bindings.map((binding) => [binding.name, binding]));
  const gda = { GDA_API_URL: PRODUCTION_GDA_ORIGIN, GDA_API_KEY: "k", GDA_ENABLED: "true" };
  verifySecretUpdates({ ...gda, TWITCH_CLIENT_SECRET: "rotated" }, current);
  verifySecretUpdates({ GDA_ENABLED: "false" }, current);
  const authOnlyBindings = new Map(
    version(kit, undoDigest, "true").resources.bindings.map((b) => [b.name, b]),
  );
  verifySecretUpdates({ TWITCH_CLIENT_ID: "id", TWITCH_CLIENT_SECRET: "s" }, authOnlyBindings);
  const flagSecret = new Map([
    ...current,
    ["GAME_REVIEWS_ENABLED", { name: "GAME_REVIEWS_ENABLED", type: "secret_text" }],
  ]);
  for (const [bad, message, bindingsFor = current] of [
    [{ GAME_REVIEWS_ENABLED: "true" }, /not approved/, flagSecret],
    [{ GAME_REVIEWS_ENABLED: "true" }, /not approved/],
    [{ APP_URL: "https://attacker.example" }, /not approved/, authOnlyBindings],
    [{ KIT_ROUTE_SEO: "false" }, /not approved/],
    [{ ...gda, GDA_API_URL: "https://attacker.example" }, /production GDA origin/],
    [{ ...gda, GDA_API_URL: `${PRODUCTION_GDA_ORIGIN}.attacker.example` }, /production GDA origin/],
    [{ GDA_API_KEY: "k" }, /production GDA origin/],
    [{ GDA_ENABLED: "true" }, /production GDA origin/],
    [{ GDA_ENABLED: "yes" }, /true or false/],
  ]) {
    assert.throws(() => verifySecretUpdates(bad, bindingsFor), message);
    assert.throws(
      () => verifySecretUpdates(bad, bindingsFor),
      (error) => !error.message.includes("attacker"),
    );
  }
  const plainGda = new Map([
    ...current,
    ["GDA_API_URL", { name: "GDA_API_URL", type: "plain_text" }],
  ]);
  assert.throws(() => verifySecretUpdates(gda, plainGda), /non-secret binding/);
  assert.deepEqual(reissueDeployArgs(kit), [
    "versions",
    "deploy",
    `${kit}@100%`,
    "--env",
    "production",
    "--name",
    "two-web-next-production",
    "--yes",
  ]);
  bindings.pop();
  assert.throws(() => verifyAuthVersion(catalogVersion, catalog), /missing catalog secret/);
  verifyCutoverUndo(version(kit, undoDigest, "true"), pin, sourceSha);
  assert.throws(() => verifyCutoverUndo(version(kit, undoDigest, "false"), pin, sourceSha));
  assert.throws(() => verifyCutoverUndo(version(kit, digest, "true"), pin, sourceSha));
  assert.throws(() => verifyCutoverUndo(version(hono, undoDigest, "true"), pin, sourceSha));

  const scratch = await mkdtemp(join(tmpdir(), "auth-refresh-upload-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  env.GITHUB_OUTPUT = join(scratch, "step-output");
  const dir = join(scratch, "kit");
  await mkdir(dir);
  const inputs = { root: { env: { production: {} } }, kit: { vars: {} } };
  const upload = (_profile, _dir, config) => {
    assert.deepEqual(config, productionUploadConfig("kit", inputs, "auth"));
    return hono;
  };
  await assert.rejects(
    uploadCutover(scratch, "kit", pin, inputs, env, upload, () => version(hono, digest, "false")),
    /unexpected Auth rollout flag/,
  );
  await assert.rejects(readFile(env.GITHUB_OUTPUT), { code: "ENOENT" });
  await rm(join(dir, "wrangler.json"));
  await uploadCutover(scratch, "kit", pin, inputs, env, upload, (id) => {
    assert.equal(id, hono);
    return version(hono, digest, "true");
  });
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), `version_id=${hono}\n`);
});

test("Auth refresh checks both current privacy policy representations", async () => {
  const origin = "https://togetherweown.com";
  // Before policy 17 the version was a visible line; a rollback target can still serve it.
  const formats = {
    visible: [
      (version) => `<p>Version ${version}, current policy</p>`,
      (version) => `# Privacy policy\n\nVersion ${version}\n`,
    ],
    marker: [
      (version) => `<meta name="two-policy-version" content="${version}"/><h1>Privacy Policy</h1>`,
      (version) => `# Privacy Policy\n\n<!-- two-policy-version: ${version} -->\n`,
    ],
  };
  let html, markdown;
  function fixture(markdownVersion, htmlVersion = 9, markdownStatus = 200) {
    return async (url, options) => {
      assert.equal(url.origin, origin);
      assert.equal(options.redirect, "manual");
      if (url.pathname === "/privacy") {
        return new Response(html(htmlVersion), {
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      }
      assert.equal(url.pathname, "/privacy.md");
      return new Response(markdown(markdownVersion), {
        status: markdownStatus,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    };
  }
  for (const format of Object.values(formats)) {
    [html, markdown] = format;
    assert.equal(await verifyPrivacyPolicy(origin, undefined, fixture(9)), 9);
    assert.equal(await verifyPrivacyPolicy(origin, 10, fixture(10, 10)), 10);
    await assert.rejects(verifyPrivacyPolicy(origin, 9, fixture(8, 8)), /unexpected privacy/);
    await assert.rejects(verifyPrivacyPolicy(origin, 9, fixture(10)), /versions disagree/);
    await assert.rejects(verifyPrivacyPolicy(origin, 9, fixture(9, 9, 302)), /did not return 200/);
  }
  const [oldLine] = formats.visible;
  html = (version) => `${oldLine(version)}${formats.marker[0](version)}`;
  await assert.rejects(verifyPrivacyPolicy(origin, 9, fixture(9)), /one published version/);
  html = () => "<h1>Privacy Policy</h1>";
  await assert.rejects(verifyPrivacyPolicy(origin, 9, fixture(9)), /one published version/);
});

test("review activation accepts the shipped retention epoch and rejects stale candidates", async () => {
  const source = await readFile(new URL("../src/jobs/retention.ts", import.meta.url), "utf8");
  verifyReviewRetentionEpoch(source);
  for (const candidate of [
    'export const V12_EFFECTIVE_AT = new Date("2026-12-02T10:23:51Z");',
    "export const V12_EFFECTIVE_AT = undefined;",
  ]) {
    assert.throws(
      () => verifyReviewRetentionEpoch(candidate),
      /verified Version 12 retention epoch/,
    );
  }
});

test("review activation requires both live legal texts and their versions", async () => {
  const origin = "https://togetherweown.com";
  const consent = "your account is deleted or you ask us to erase your data";
  const disclosure = `We remove the review when ${consent}. We delete your report when ${consent}. This is the game's public review address on our site.`;
  const privacy = `Version 14\n${disclosure}`;
  const terms =
    "TWO may show your rating and review on TWO's own website and the licence ends when you delete the review.";
  const termsVersion = "Version 2 — Effective 2026-12-18";
  const contents = {
    "/privacy": `<p>Version 14, current policy</p><p>${disclosure}</p>`,
    "/privacy.md": privacy,
    "/terms": `<p>${termsVersion}</p><p>${terms}</p>`,
    "/terms.md": `${termsVersion}\n\n${terms}`,
  };
  const verify = (content) =>
    verifyLiveReviewTerms(
      origin,
      async (url) =>
        new Response(content[url.pathname], {
          headers: { "content-type": url.pathname.endsWith(".md") ? "text/markdown" : "text/html" },
        }),
    );
  await verify(contents);
  const marked = {
    "/privacy": `<meta name="two-policy-version" content="17"/><p>${disclosure}</p>`,
    "/privacy.md": `${disclosure}\n\n<!-- two-policy-version: 17 -->\n`,
    "/terms": `<meta name="two-terms-version" content="2"/><p>${terms}</p>`,
    "/terms.md": `${terms}\n\n<!-- two-terms-version: 2 -->\n`,
  };
  await verify(marked);
  await assert.rejects(
    verify({
      ...marked,
      "/terms": marked["/terms"].replace('"2"', '"1"'),
      "/terms.md": marked["/terms.md"].replace(": 2", ": 1"),
    }),
    /Terms Version 2 must be live/,
  );
  // A newer Terms text without the review clauses cannot turn reviews on.
  const plain = "You keep ownership of what you post.";
  await assert.rejects(
    verify({
      ...marked,
      "/terms": `<meta name="two-terms-version" content="3"/><p>${plain}</p>`,
      "/terms.md": `${plain}\n\n<!-- two-terms-version: 3 -->\n`,
    }),
    /approved review disclosure/,
  );
  await assert.rejects(
    verify({ ...contents, "/privacy": "<p>Version 14, current policy</p>" }),
    /approved review disclosure/,
  );
  await assert.rejects(
    verify({ ...contents, "/terms.md": `${terms}\n\nPrivacy Policy Version 14` }),
    /one published version/,
  );
  await assert.rejects(
    verify({ ...contents, "/terms.md": contents["/terms.md"].replace("Version 2", "Version 3") }),
    /Terms versions disagree/,
  );
  await assert.rejects(
    verify({ ...contents, "/privacy.md": privacy.replace(consent, "your rows are deleted") }),
    /approved review disclosure/,
  );
  await assert.rejects(
    verify({ ...contents, "/terms": "<p>Version 2</p>" }),
    /approved review disclosure/,
  );
});

test("a catalog reissue verifies the review route in the serving version's state", () => {
  const pin = { reissue: kit };
  assert.equal(expectedGameReviews(pin, "false"), false);
  assert.equal(expectedGameReviews(pin, "true"), true);
  for (const invalid of [undefined, "", "TRUE", "0", true]) {
    assert.throws(
      () => expectedGameReviews(pin, invalid),
      /Missing or invalid verified reissue game review state/,
    );
  }
  assert.equal(expectedGameReviews({ gameReviews: true }), true);
  assert.equal(expectedGameReviews({}), false);
});

test("protected workflow sends Auth refresh and catalog through Auth smoke, watch and forward ancestry", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/deploy-production.yml", import.meta.url), "utf8"),
  );
  const { jobs } = workflow;
  assert.ok(workflow.on.workflow_dispatch.inputs.cutover_mode.options.includes("auth-refresh"));
  assert.ok(workflow.on.workflow_dispatch.inputs.cutover_mode.options.includes("catalog"));
  const deploy = jobs["deploy-production"];
  const { env: verifyEnv } = deploy.steps.find(({ id }) => id === "verify");
  assert.equal(verifyEnv.REISSUE_GAME_REVIEWS, "${{ steps.reissue.outputs.game_reviews }}");
  for (const env of [deploy.env, verifyEnv]) {
    assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, undefined);
  }
  const watch = jobs["post-deploy-watch"].steps.find((step) => step.env?.WATCH_REQUIRE_ZERO_ERRORS);
  const ancestry = jobs.preflight.steps.find(
    (step) => step.env?.LIVE_SHA === "${{ steps.rollback-target.outputs.commit }}",
  );
  assert.match(deploy.env.KIT_AUTH_ON, /\["auth","auth-refresh","catalog"\]/);
  assert.equal(
    deploy.steps.find(({ name }) => name === "Install the locked Kit Wrangler upload tool").if,
    "env.CUTOVER_MODE == 'kit' || env.CUTOVER_MODE == 'ember' || env.CUTOVER_MODE == 'admin' || env.KIT_AUTH_ON == 'true'",
  );
  assert.match(watch.env.WATCH_REQUIRE_ZERO_ERRORS, /\["auth","auth-refresh","catalog"\]/);
  assert.equal(
    ancestry.env.INPUT_SHA,
    "${{ !contains(fromJSON('[\"auth-refresh\",\"catalog\"]'), steps.cutover.outputs.mode) && inputs.sha || '' }}",
  );
  for (const id of ["gradual", "verify"]) {
    const { env } = deploy.steps.find((step) => step.id === id);
    assert.match(
      env.SMOKE_EXPECT_CUTOVER_RENDERER,
      /env\.CUTOVER_MODE == 'catalog' && 'catalog' \|\| env\.KIT_AUTH_ON == 'true' && 'auth'/,
    );
  }
});

test("admin rollback admits only the recorded production Ember version with admin off", () => {
  const pin = { undo: kit, undoDigest };
  const text = (name, value) => ({ name, text: value, type: "plain_text" });
  const bindings = [
    text("APP_URL", "https://togetherweown.com"),
    text("KIT_ROUTE_EMBER_PAGES", "true"),
  ];
  const version = { ...emberUndoVersion, resources: { bindings } };
  const withBindings = (bindings) => ({ ...version, resources: { bindings } });
  verifyEmberUndoVersion(version, pin, sourceSha);
  verifyEmberUndoVersion(
    withBindings([...bindings, text("KIT_ROUTE_ADMIN", "false")]),
    pin,
    sourceSha,
  );
  for (const required of bindings) {
    assert.throws(
      () => verifyEmberUndoVersion(withBindings([...bindings, { ...required }]), pin, sourceSha),
      assert.AssertionError,
      `must reject duplicate ${required.name} bindings even when their values agree`,
    );
    const wrongType = bindings.map((binding) =>
      binding.name === required.name ? { ...binding, type: "json" } : binding,
    );
    assert.throws(
      () => verifyEmberUndoVersion(withBindings(wrongType), pin, sourceSha),
      assert.AssertionError,
      `must reject a non-plain-text ${required.name} binding even with the expected text`,
    );
  }
  for (const mismatch of [{ undo: hono }, { undoDigest: digest }]) {
    assert.throws(() => verifyEmberUndoVersion(version, { ...pin, ...mismatch }, sourceSha));
  }
  assert.throws(() => verifyEmberUndoVersion(version, pin, "c".repeat(40)));
  for (const rejected of [
    bindings.slice(0, 1),
    [...bindings, text("KIT_ROUTE_ADMIN", "true")],
    [...bindings, { name: "KIT_ROUTE_ADMIN", type: "secret_text" }],
    [...bindings, text("APP_URL", "https://other.example")],
  ]) {
    assert.throws(() => verifyEmberUndoVersion(withBindings(rejected), pin, sourceSha));
  }
});

test("operator denial checks survive unused body cancellation failure", async (t) => {
  const origin = "https://operator-probe.example";
  const denialHeaders = {
    "x-two-renderer": "kit",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
  };
  const challenge = { "www-authenticate": "Bearer" };
  const headerRefusal = { code: "ERR_ASSERTION" };
  const statusRefusal = { ...headerRefusal, message: "operator route admits anonymous traffic" };
  for (const [name, status, overrides, refusal] of [
    ["accepts a 401 with a Bearer challenge", 401, challenge],
    ["accepts a 404 without a challenge", 404, {}],
    ["refuses a success", 200, {}, statusRefusal],
    ["refuses a redirect", 302, {}, statusRefusal],
    ["refuses a different renderer", 404, { "x-two-renderer": "hono" }, headerRefusal],
    ["refuses a different referrer policy", 404, { "referrer-policy": "origin" }, headerRefusal],
    ["refuses a cacheable response", 404, { "cache-control": "public" }, headerRefusal],
    ["refuses a cookie", 404, { "set-cookie": "fixture=value" }, headerRefusal],
    ["refuses a 401 without a Bearer challenge", 401, {}, headerRefusal],
  ]) {
    await t.test(name, async (subtest) => {
      const cancel = subtest.mock.fn(async () => {
        throw new Error("synthetic cancellation detail");
      });
      const warn = subtest.mock.method(console, "warn", () => {});
      const response = new Response(new ReadableStream({ cancel }), {
        status,
        headers: { ...denialHeaders, ...overrides },
      });
      const verify = () =>
        verifyOperatorDenial(origin, async (url, options) => {
          assert.equal(url.href, `${origin}/admin/ops-overrides`);
          assert.equal(options.redirect, "manual");
          assert.ok(options.signal instanceof AbortSignal);
          return response;
        });

      if (refusal) await assert.rejects(verify, refusal);
      else await verify();
      assert.equal(cancel.mock.callCount(), 1);
      assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [["Could not cancel the unused operator denial response body"]],
      );
    });
  }
});

test("cutover producer requires the exact main attempt and its successful proof upload", async (t) => {
  const own = { full_name: "TogetherWeOwn/two-web-next", fork: false, id: 23 };
  const run = {
    id: 21,
    run_attempt: 3,
    repository: own,
    head_repository: own,
    head_sha: sourceSha,
    path: ".github/workflows/xfs-qualification.yml",
    head_branch: "main",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
  };
  const workflow = parse(readFileSync(new URL("../" + run.path, import.meta.url), "utf8"));
  const upload = workflow.jobs["isolated-cutover"].steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(upload.name, proofUpload.name);
  assert.equal(upload.with.name, "kit-cutover-proof-${{ github.run_attempt }}");
  assert.equal(upload.with["if-no-files-found"], "error");
  const job = completedCutoverJob(identity);
  const check = (attempt = run, isolated = job) =>
    verifyProducer(identity, "synthetic", async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith("/runs/21/attempts/3")) return Response.json(attempt);
      assert.ok(path.endsWith("/runs/21/attempts/3/jobs"));
      assert.equal(parsed.search, "?per_page=100&page=1");
      return Response.json({ total_count: 1, jobs: [isolated] });
    });
  assert.equal((await check()).runAttempt, "3");
  await assert.rejects(check({ ...run, run_attempt: 2 }), /attempt metadata/);
  await assert.rejects(check({ ...run, conclusion: "failure" }), /attempt metadata/);
  for (const event of ["push", "pull_request"]) {
    await assert.rejects(check({ ...run, event }), /attempt metadata/);
  }
  for (const changes of [
    { steps: [] },
    { steps: [{ ...proofUpload, conclusion: "failure" }] },
    { steps: [{ ...proofUpload, conclusion: "skipped" }] },
    { conclusion: "skipped", steps: [] },
    { run_attempt: 2 },
  ]) {
    await assert.rejects(check(run, { ...job, ...changes }), /proof upload did not succeed/);
  }
  const mismatches = {
    "wrong source SHA": { head_sha: "d".repeat(40) },
    "wrong source branch": { head_branch: "release" },
    "different workflow": { path: ".github/workflows/archive-hono-recovery.yml" },
    "XFS workflow on another ref": { path: run.path + "@release" },
    "push event": { event: "push" },
    "pull request event": { event: "pull_request" },
    "foreign run repository": { repository: { ...own, full_name: "Elsewhere/repo" } },
    "forked head repository": { head_repository: { ...own, fork: true } },
    "different head repository ID": { head_repository: { ...own, id: 24 } },
    "unfinished run": { status: "in_progress" },
    "cancelled run": { conclusion: "cancelled" },
  };
  for (const [label, mismatch] of Object.entries(mismatches)) {
    await t.test("refuses " + label, async () => {
      await assert.rejects(
        verifyProducer(identity, "synthetic", async () => Response.json({ ...run, ...mismatch })),
        { message: "pure Hono recovery run refused: inconsistent GitHub attempt metadata" },
      );
    });
  }
});
test("a newer main tip and a newer staging allocation have different effects on cutover evidence", async () => {
  const successor = "d".repeat(40);
  const repository = preRollback.head_repository.full_name;
  const context = { repository, ref: "refs/heads/main", sha: successor };
  const ciRun = {
    ...preRollback,
    event: "push",
    path: ".github/workflows/ci.yml",
  };
  const trigger = { repository: { full_name: repository }, workflow_run: ciRun };
  assert.equal(
    deploymentTarget({
      ...context,
      eventName: "workflow_run",
      event: trigger,
      checkoutSha: sourceSha,
    }),
    sourceSha,
  );
  const deployRun = { ...ciRun, head_sha: successor, display_title: `deploy ${sourceSha}` };
  assert.equal(
    resolveStagingCandidate({
      ...context,
      eventName: "workflow_run",
      event: { workflow_run: deployRun },
    }),
    sourceSha,
  );
  assert.equal(resolveStagingCandidate({ ...context, eventName: "workflow_dispatch" }), successor);

  const own = { full_name: "TogetherWeOwn/two-web-next", fork: false, id: 23 };
  const successorPin = { ...identity, sourceSha: successor, runId: "22" };
  const readIsolatedRun = async (input) => {
    const { pathname, search } = new URL(input);
    const path = pathname.replace(/\/jobs$/, "");
    const pin = [identity, successorPin].find(
      ({ runId, runAttempt }) =>
        path === `/repos/${own.full_name}/actions/runs/${runId}/attempts/${runAttempt}`,
    );
    assert.ok(pin);
    if (pathname !== path) {
      assert.equal(search, "?per_page=100&page=1");
      return Response.json({ total_count: 1, jobs: [completedCutoverJob(pin)] });
    }
    return Response.json({
      id: Number(pin.runId),
      run_attempt: Number(pin.runAttempt),
      repository: own,
      head_repository: own,
      head_sha: pin.sourceSha,
      head_branch: "main",
      path: ".github/workflows/xfs-qualification.yml",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
    });
  };
  await verifyProducer(successorPin, "synthetic", readIsolatedRun);
  await assert.rejects(
    verifyProducer({ ...successorPin, sourceSha }, "synthetic", readIsolatedRun),
    /attempt metadata/,
  );
  await verifyProducer(identity, "synthetic", readIsolatedRun);
  const isolatedHono = "77777777-7777-7777-7777-777777777777";
  const proof = {
    identity,
    schema: 1,
    worker: `two-web-kit-cutover-proof-${identity.runId}-${identity.runAttempt}`,
    hono: isolatedHono,
    kit,
    configs: { hono: digest, kit: digest },
    routeCount: 1,
    bindingCheck: "isolated-and-all-off",
    kitReadinessSamples: 6,
    checks: ["1033", "1037"].flatMap((state) =>
      ["hono", "kit", "undo"].map((step) => ({
        state,
        step,
        version: step === "kit" ? kit : isolatedHono,
        status: 200,
        pending: 0,
        smoke: "passed",
      })),
    ),
  };
  verifyStagingProof(proof, identity);
  assert.throws(() => verifyStagingProof(proof, { ...identity, sourceSha: successor }), /identity/);

  const run = { ...preRollback, id: 103, head_sha: successor };
  const floor = Date.parse(run.updated_at) + 30 * 60 * 1000;
  const sharedVersion = first.versions[0].version_id;
  const env = soakEnv({ accountId: "c".repeat(32), token: "synthetic-cloudflare-token" });
  let analyticsReads = 0;
  const fetchImpl = async (input, init) => {
    const url = String(input);
    if (url === `${STAGING_ORIGIN}/version`) {
      return Response.json({ sha: sourceSha, deployedAt: "2026-01-01T10:00:00.000Z" });
    }
    if (url === `${STAGING_ORIGIN}/up`) {
      return Response.json(
        { revision: { commit: sourceSha, version_id: sharedVersion } },
        { headers: { "x-two-origin": "two-web-next", "cache-control": "no-store" } },
      );
    }
    assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
    const { versionId, since, until } = JSON.parse(init.body).variables;
    assert.equal(versionId, sharedVersion);
    assert.equal(since, run.run_started_at);
    assert.equal(Date.parse(until), floor);
    analyticsReads += 1;
    const sample = {
      dimensions: { scriptVersion: sharedVersion },
      sum: { requests: 250, errors: 0 },
    };
    return Response.json({
      data: { viewer: { accounts: [{ workersInvocationsAdaptive: [sample] }] } },
    });
  };
  const sample = (nowMs, allocations) =>
    verifyAllocationSoak(env, {
      now: () => nowMs,
      fetchImpl: trustedReads({ fetchImpl }, { run, deployments: () => allocations }),
    });

  const replacement = {
    id: "66666666-6666-6666-6666-666666666666",
    created_on: new Date(floor - 1000).toISOString(),
    versions: [{ version_id: "88888888-8888-8888-8888-888888888888", percentage: 100 }],
  };
  await assert.rejects(sample(floor, [first, replacement]), /fresh E2E is required/);
  await assert.rejects(sample(floor - 1, [first]), /has not soaked 30 minutes/);
  assert.equal(analyticsReads, 0);

  const receipt = await sample(floor, [first]);
  assert.equal(receipt.sha, proof.identity.sourceSha);
  assert.equal(receipt.allocationId, first.id);
  assert.equal(receipt.e2e.runId, run.id);
  assert.deepEqual([receipt.sample.requests, receipt.sample.errors], [250, 0]);
  assert.equal(analyticsReads, 1);
});

test("only undo preparation may admit confirmed deferred migrations", () => {
  const prefixes = { 1033: [1], 1037: [1, 2, 3, 4, 5] };
  const body = { db: "ok", pending_migrations: 1, migration_ledger: prefixes[1037] };
  assert.equal(verifyReady(503, body, prefixes, { allowDeferred: true }), "1037");
  assert.throws(() => verifyReady(503, body, prefixes), /readiness/);
  assert.throws(
    () => verifyReady(503, { ...body, pending_migrations: 2 }, prefixes, { allowDeferred: true }),
    /deferred/,
  );
});

test("ordinary promotion requires the full ledger for an Ember undo version", async (t) => {
  const version = { annotations: { "workers/message": `two-web-cutover-kit:${digest}` } };
  await assert.rejects(
    verifyOrdinaryLedger(version, async () => []),
    /full ledger/,
  );

  const { entries } = JSON.parse(
    readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
  );
  const ledger = entries.map(({ when }) => when);
  await assert.rejects(
    verifyOrdinaryLedger(emberUndoVersion, async () => ledger.slice(0, -1)),
    /full ledger/,
  );
  const readLedger = t.mock.fn(async () => ledger);
  await verifyOrdinaryLedger(emberUndoVersion, readLedger);
  assert.equal(readLedger.mock.callCount(), 1);

  await verifyOrdinaryLedger({}, () => assert.fail("ordinary rollback target must not probe"));
});

test("Ember upload validates the deployment attempt before writing the package config", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "ember-upload-attempt-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const directory = join(scratch, "kit");
  const configPath = join(directory, "wrangler.json");
  const env = {
    GITHUB_RUN_ID: "99",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_OUTPUT: join(scratch, "step-output"),
    WRANGLER_OUTPUT_FILE_PATH: join(scratch, "upload-receipt"),
  };
  const pin = { ...identity, mode: "ember" };
  const inputs = {
    root: { env: { production: {} } },
    kit: { name: "fixture-worker", vars: { KIT_ROUTE_EMBER_PAGES: "false" } },
  };
  const upload = t.mock.fn(() => kit);
  await mkdir(directory);
  await writeFile(env.GITHUB_OUTPUT, "mode=ember\n");
  for (const invalid of [
    { GITHUB_RUN_ID: undefined },
    { GITHUB_RUN_ATTEMPT: undefined },
    { GITHUB_RUN_ID: "9e1" },
    { GITHUB_RUN_ATTEMPT: "02" },
  ]) {
    await assert.rejects(
      uploadCutover(scratch, "kit", pin, inputs, { ...env, ...invalid }, upload),
      /invalid deployment attempt/,
    );
    assert.deepEqual(await readdir(directory), []);
    assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), "mode=ember\n");
    await assert.rejects(readFile(env.WRANGLER_OUTPUT_FILE_PATH), { code: "ENOENT" });
    assert.equal(upload.mock.callCount(), 0);
  }

  assert.equal(await uploadCutover(scratch, "kit", pin, inputs, env, upload), kit);
  const config = productionUploadConfig("kit", inputs, "ember");
  assert.equal(await readFile(configPath, "utf8"), JSON.stringify(config));
  assert.equal(upload.mock.callCount(), 1);
  assert.deepEqual(upload.mock.calls[0].arguments, [
    "kit",
    directory,
    config,
    `${sourceSha}-99-2`,
    { message: `two-web-cutover-kit:${digest}`, output: env.WRANGLER_OUTPUT_FILE_PATH },
  ]);
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), `mode=ember\nversion_id=${kit}\n`);
});
