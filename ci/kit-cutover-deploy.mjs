import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyVersion } from "../bin/version-check.mjs";
import { fetchPureHonoRecoveryRun } from "./pure-hono-recovery-run.mjs";
import { PRODUCTION_ORIGIN, assertRollbackVersionId } from "./production-deploy-gate.mjs";
import {
  CATALOG_CUTOVER_VARS,
  CATALOG_LEDGER_STATE,
  GAME_REVIEWS_BINDING,
  ledgerPrefixes,
  productionUploadConfig,
  readReady,
  sourceInputs,
  uploadVersion,
  verifyPackage,
  verifyReviewServing,
  verifyStagingProof,
  wrangler,
} from "./kit-cutover-evidence.mjs";
import { createRouteEvidenceRequest } from "./route-evidence-github.mjs";
import { fetchRouteEvidenceProducer } from "./route-evidence-jobs.mjs";
import { liveVersion, readLiveRevision } from "./rollback-target.mjs";
import {
  verifyEquivalentVersion,
  verifySecretSuccessor,
  versionBindings,
} from "./worker-version-equivalence.mjs";

export const STAGING_WORKFLOW = ".github/workflows/xfs-qualification.yml";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tagSuffix = /^[1-9]\d{0,14}-[1-9]\d{0,14}$/;
const refreshModes = ["auth-refresh", "catalog"];
const authModes = ["auth", ...refreshModes];

export function selection(env) {
  const mode = env.CUTOVER_MODE || "ordinary";
  const pin = env.CUTOVER_PIN || "";
  const undo = env.CUTOVER_UNDO_VERSION || "";
  const undoDigest = env.CUTOVER_UNDO_DIGEST || "";
  const reissue = env.REISSUE_VERSION || "";
  const gameReviews = env.ENABLE_GAME_REVIEWS === "true";
  assert.ok(
    !gameReviews || (mode === "catalog" && !reissue),
    "game reviews require a staged catalog promotion",
  );
  assert.ok(env.PROVISION_SECRETS !== "true" || reissue, "Secret updates require version reissue");
  if (reissue) {
    // Reissue the live Auth-on packet unchanged: auth-refresh, or catalog once catalog is live.
    assert.ok(refreshModes.includes(mode), "Version reissue requires Auth refresh or catalog");
    assertRollbackVersionId(reissue, "reissue_version");
  }
  if (mode === "admin" || authModes.includes(mode))
    assert.match(undoDigest, /^[a-f0-9]{64}$/, "invalid Kit undo digest");
  else assert.equal(undoDigest, "", "Kit undo digest requires an admin or Auth rollout mode");
  if (mode === "ordinary") {
    assert.ok(!pin && !undo, "cutover inputs require an explicit cutover mode");
    return { mode };
  }
  assert.ok(["kit", "ember", "hono", "admin", ...authModes].includes(mode), "unknown cutover mode");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.match(env.INPUT_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(env.DEPLOY_SHA, env.INPUT_SHA, "explicit cutover source mismatch");
  assert.equal(
    env.PRODUCTION_AUTO_PROMOTE_DISABLED,
    "true",
    "pause automatic promotion for cutover",
  );
  assert.notEqual(env.MIGRATIONS_APPLIED, "true", "cutover requires observed ledger evidence");
  const parsed = /^([1-9]\d{0,14}):([1-9]\d{0,14}):([a-f0-9]{64})$/.exec(pin);
  assert.ok(parsed, "expected cutover run:attempt:manifest SHA-256");
  assert.ok(mode === "hono" ? undo === "" : uuid.test(undo), "invalid expected undo version");
  const [, runId, runAttempt, digest] = parsed;
  if (reissue) assert.equal(undoDigest, digest, "Reissue must use the original release packet");
  const selected = {
    mode,
    sourceSha: env.DEPLOY_SHA,
    runId,
    runAttempt,
    digest,
    undo,
    ...(gameReviews && { gameReviews }),
  };
  if (reissue) return { ...selected, undoDigest, reissue };
  return undoDigest ? { ...selected, undoDigest } : selected;
}

export async function verifyProducer(pin, token, fetchImpl) {
  const run = await fetchPureHonoRecoveryRun(
    { ...pin, workflow: STAGING_WORKFLOW, event: "workflow_dispatch" },
    token,
    fetchImpl,
  );
  const job = await fetchRouteEvidenceProducer(
    createRouteEvidenceRequest(run.repository, token, fetchImpl),
    Number(run.runId),
    Number(run.runAttempt),
    "isolated-cutover",
  );
  // A green generic XFS run can skip isolated cutover. Require the upload
  // itself on the pinned attempt before exporting a usable production pin.
  const uploads = Array.isArray(job.steps)
    ? job.steps.filter((step) => step?.name === "Retain successful isolated cutover proof")
    : [];
  assert.ok(
    job.run_id === Number(run.runId) &&
      job.run_attempt === Number(run.runAttempt) &&
      job.status === "completed" &&
      job.conclusion === "success" &&
      uploads.length === 1 &&
      uploads[0].status === "completed" &&
      uploads[0].conclusion === "success",
    "isolated cutover proof upload did not succeed on the pinned attempt",
  );
  return run;
}

export const undoMessage = (digest) => `two-web-cutover-undo:${digest}`;

export function verifyUndoVersion(version, pin) {
  const tag = version?.annotations?.["workers/tag"];
  assert.ok(
    version?.id === pin.undo &&
      typeof tag === "string" &&
      tag.startsWith(`${pin.sourceSha}-`) &&
      tagSuffix.test(tag.slice(pin.sourceSha.length + 1)) &&
      version.annotations["workers/message"] === undoMessage(pin.digest),
    "live rollback version does not identify the staged Hono undo artifact",
  );
}

function kitVersionBindings(version, id, commit, digest) {
  const tag = version?.annotations?.["workers/tag"];
  const bindings = version?.resources?.bindings;
  assert.ok(
    version?.id === id &&
      /^[a-f0-9]{40}$/.test(commit ?? "") &&
      typeof tag === "string" &&
      tag.startsWith(`${commit}-`) &&
      tagSuffix.test(tag.slice(commit.length + 1)) &&
      version.annotations["workers/message"] === `two-web-cutover-kit:${digest}` &&
      Array.isArray(bindings),
    "Worker metadata does not match the recorded Kit release",
  );
  const lookup = (name) => {
    const matches = bindings.filter((binding) => binding.name === name);
    assert.ok(matches.length === 0 || (matches.length === 1 && matches[0].type === "plain_text"));
    return matches[0]?.text;
  };
  assert.equal(lookup("APP_URL"), PRODUCTION_ORIGIN, "rollback target lacks the production origin");
  assert.equal(lookup("KIT_ROUTE_EMBER_PAGES"), "true", "rollback target lacks Ember");
  return lookup;
}

export function verifyEmberUndoVersion(version, { undo, undoDigest }, commit) {
  const lookup = kitVersionBindings(version, undo, commit, undoDigest);
  assert.ok(
    [undefined, "false"].includes(lookup("KIT_ROUTE_ADMIN")),
    "rollback target already enables Kit admin",
  );
}

export function verifyAuthVersion(
  version,
  { id, commit, digest, auth, catalogMap, allowCatalog, gameReviews, gameExtras, steamLinking },
) {
  const lookup = kitVersionBindings(version, id, commit, digest);
  assert.equal(lookup("KIT_ROUTE_ADMIN"), "true", "Auth cutover requires Kit Admin");
  assert.equal(lookup("KIT_ROUTE_AUTH"), String(auth), "unexpected Auth rollout flag");
  if (gameExtras !== undefined)
    assert.equal(lookup("GAME_EXTRAS_ENABLED"), gameExtras, "unexpected Steam store rollout flag");
  if (steamLinking !== undefined)
    assert.equal(
      lookup("STEAM_LINKING_ENABLED"),
      steamLinking,
      "unexpected Steam linking rollout flag",
    );
  const active = new Set(["KIT_ROUTE_EMBER_PAGES", "KIT_ROUTE_ADMIN", "KIT_ROUTE_AUTH"]);
  const catalogEnabled =
    catalogMap !== undefined || (allowCatalog && lookup("KIT_ROUTE_SEO") === "true");
  if (gameReviews !== undefined || !catalogEnabled)
    assert.equal(
      lookup(GAME_REVIEWS_BINDING) ?? "false",
      String(gameReviews ?? false),
      "unexpected game review binding",
    );
  if (catalogEnabled) {
    for (const [name, value] of Object.entries(CATALOG_CUTOVER_VARS)) {
      assert.equal(lookup(name), value, `unexpected catalog rollout binding ${name}`);
      active.add(name);
    }
    const map = lookup("DEALS_PRODUCT_MAP");
    assert.ok(
      map && (catalogMap === undefined || map === catalogMap),
      "unexpected Steam product map",
    );
    const bindings = versionBindings(version);
    for (const name of ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]) {
      const type = bindings.get(name)?.type;
      assert.ok(type === "secret_text", `missing catalog secret binding ${name}`);
    }
  } else {
    for (const name of ["DEALS_HUB_ENABLED", "IGDB_GAMES_ENABLED"]) {
      assert.ok(
        [undefined, "false"].includes(lookup(name)),
        `unexpected catalog rollout binding ${name}`,
      );
    }
  }
  for (const { name } of version.resources.bindings) {
    if (
      (name.startsWith("KIT_ROUTE_") && !active.has(name)) ||
      name === "DISCORD_LIVE_SOCKET_ENABLED"
    ) {
      assert.equal(lookup(name), "false", `unexpected active rollout binding ${name}`);
    }
  }
}

// Catalog takes precedence: a catalog reissue serves the full pinned ledger.
export const ledgerMode = (pin) =>
  pin.mode === "catalog" ? "catalog" : pin.reissue ? "reissue" : pin.mode;

const gameReviewsEnabled = (version) =>
  versionBindings(version).get(GAME_REVIEWS_BINDING)?.text === "true";

export function expectedGameReviews(pin, reissueGameReviews) {
  if (!pin.reissue) return pin.gameReviews === true;
  assert.ok(
    reissueGameReviews === "true" || reissueGameReviews === "false",
    "Missing or invalid verified reissue game review state",
  );
  return reissueGameReviews === "true";
}

// The reissued version must keep the serving version's exact Auth and, for a
// catalog reissue, catalog profile, including its product map.
export function verifyReissuePromotion(candidate, serving, pin) {
  const catalogMap =
    pin.mode === "catalog" ? versionBindings(serving).get("DEALS_PRODUCT_MAP")?.text : undefined;
  assert.ok(pin.mode !== "catalog" || catalogMap, "serving catalog version has no product map");
  const gameReviews = gameReviewsEnabled(serving);
  verifyAuthVersion(candidate, {
    id: candidate?.id,
    commit: pin.sourceSha,
    digest: pin.digest,
    auth: true,
    catalogMap,
    gameReviews,
  });
  assert.equal(
    versionBindings(candidate).get("STEAM_LINKING_ENABLED")?.text,
    versionBindings(serving).get("STEAM_LINKING_ENABLED")?.text,
    "reissue changed the Steam linking rollout flag",
  );
  return gameReviews;
}

export function verifyCutoverUndo(version, pin, commit) {
  if (authModes.includes(pin.mode)) {
    verifyAuthVersion(version, {
      id: pin.undo,
      commit,
      digest: pin.undoDigest,
      auth: refreshModes.includes(pin.mode),
      allowCatalog: pin.mode === "catalog",
    });
    assert.ok(
      !pin.gameReviews || versionBindings(version).get("KIT_ROUTE_SEO")?.text === "true",
      "review activation requires a serving catalog rollback version",
    );
  } else if (pin.mode === "admin") verifyEmberUndoVersion(version, pin, commit);
  else verifyUndoVersion(version, pin);
}

const productionWorker = "two-web-next-production";
const metadata = (...args) =>
  JSON.parse(wrangler("hono", [...args, "--name", productionWorker, "--json"]));
const productionVersion = (id) => metadata("versions", "view", id);
// Wrangler returns versions in ascending creation order.
const latestVersionId = () => metadata("versions", "list").at(-1)?.id;

export function verifyReissueSource(reference, live, pin) {
  verifyCutoverUndo(reference, pin, pin.sourceSha);
  assert.equal(live.id, pin.reissue, "Unexpected live Worker version");
  if (live.id !== reference.id) verifySecretSuccessor(reference, live);
}

function assertStillServing(expected) {
  const current = liveVersion(metadata("deployments", "list"));
  assert.equal(current, expected, "Production allocation changed");
}

// The only secrets a reissue may set, new or rotated: credentials, plus the GDA
// trio. A secret can never switch on another flag-gated feature this way.
export const REISSUE_SECRETS = Object.freeze([
  "DISCORD_BOT_TOKEN",
  "DISCORD_CLIENT_SECRET",
  "SESSION_SECRET",
  "STEAM_WEB_API_KEY",
  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",
  "GDA_API_URL",
  "GDA_API_KEY",
  "GDA_ENABLED",
]);
// The GDA key is sent as a bearer token to GDA_API_URL, so only this origin may receive it.
export const PRODUCTION_GDA_ORIGIN = "https://game-data-api-production.5150.workers.dev";

// Errors name the secret, never its value.
export function verifySecretUpdates(secrets, currentBindings) {
  for (const name of Object.keys(secrets)) {
    assert.ok(REISSUE_SECRETS.includes(name), `Secret ${name} is not approved for a reissue`);
    const type = currentBindings.get(name)?.type ?? "secret_text";
    assert.ok(type === "secret_text", `Secret ${name} would replace a non-secret binding`);
  }
  const { GDA_API_URL: url, GDA_API_KEY: key, GDA_ENABLED: enabled } = secrets;
  if (enabled !== undefined) {
    assert.ok(["true", "false"].includes(enabled), "GDA_ENABLED must be true or false");
  }
  // Re-pin the origin whenever the key could be sent: never trust an inherited URL.
  if (url !== undefined || key !== undefined || enabled === "true") {
    assert.ok(url === PRODUCTION_GDA_ORIGIN, "GDA_API_URL must be the production GDA origin");
  }
}

// Promote by allocation under the production environment, so Wrangler's settings
// sync uses production's own tail consumer and observability, never the root's.
export const reissueDeployArgs = (version) => [
  "versions",
  "deploy",
  `${version}@100%`,
  "--env",
  "production",
  "--name",
  productionWorker,
  "--yes",
];

async function uploadPreservingSecrets(dir, profile, pin, inputs, secretUpdates) {
  const env = process.env;
  const previous = productionVersion(pin.reissue);
  let secrets;
  try {
    secrets = JSON.parse(secretUpdates || "{}");
  } catch {
    throw new Error("Invalid production Worker secret JSON");
  }
  assert.ok(
    secrets &&
      Object.getPrototypeOf(secrets) === Object.prototype &&
      Object.entries(secrets).every(
        ([name, value]) =>
          /^[A-Z][A-Z0-9_]{0,127}$/.test(name) && typeof value === "string" && value.length > 0,
      ),
    "Invalid production Worker secret file",
  );
  const names = Object.keys(secrets);
  if (env.PROVISION_SECRETS === "true") assert.ok(names.length, "Missing secret updates");
  verifySecretUpdates(secrets, versionBindings(previous));
  const scratch = await mkdtemp(join(tmpdir(), "worker-reissue-"));
  try {
    const secretsFile = names.length ? join(scratch, "secrets.json") : undefined;
    if (secretsFile)
      await writeFile(secretsFile, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    assertStillServing(pin.reissue);
    assert.equal(latestVersionId(), pin.reissue, "Latest secret source is not serving");
    const view = (id) => {
      const version = productionVersion(id);
      verifyEquivalentVersion(previous, version, { addedSecrets: names });
      return version;
    };
    const gameReviews = gameReviewsEnabled(previous);
    const steamLinking = versionBindings(previous).get("STEAM_LINKING_ENABLED")?.text;
    return await uploadCutover(
      dir,
      profile,
      { ...pin, gameReviews, steamLinking },
      inputs,
      env,
      uploadVersion,
      view,
      secretsFile,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function secretBindings(version) {
  return [...versionBindings(version)]
    .filter(([, { type }]) => type === "secret_text" || type === "secret_key")
    .map(([name, { type }]) => [name, type]);
}

export function requireInheritedSecrets(previous, candidate) {
  assert.deepEqual(
    Object.fromEntries(secretBindings(candidate)),
    Object.fromEntries(secretBindings(previous)),
    "Worker secret bindings differ from the serving version",
  );
}

// Wrangler inherits secrets from the newest upload. After a rollback, clone the
// newest version without deploying it and take its secrets from the serving UUID.
export async function restoreCutoverSecretSource(
  serving,
  {
    latest = latestVersionId,
    view = productionVersion,
    requireServing = assertStillServing,
    env = process.env,
    fetchImpl = fetch,
  } = {},
) {
  assertRollbackVersionId(serving.id);
  requireServing(serving.id);
  const uploaded = latest();
  assertRollbackVersionId(uploaded);
  if (uploaded === serving.id) return;

  const previous = view(uploaded);
  assert.equal(previous?.id, uploaded, "Unexpected latest Worker version");
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
  assert.match(account ?? "", /^[0-9a-f]{32}$/, "Invalid Cloudflare account id");
  assert.ok(token, "Missing Cloudflare token");
  const secrets = Object.fromEntries([
    ...secretBindings(previous).map(([name]) => [name, null]),
    ...secretBindings(serving).map(([name]) => [name, { type: "inherit", version_id: serving.id }]),
  ]);
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/${productionWorker}/versions/latest`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/merge-patch+json",
      },
      body: JSON.stringify({
        env: secrets,
        annotations: {
          "workers/tag": `rollback-secrets-${serving.id}-${uploaded}`,
          "workers/message": "Restore secret inheritance from the serving rollback version",
        },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
  );
  assert.ok(response.ok, `Secret source update failed (HTTP ${response.status})`);
  const { success, result } = await response.json();
  assert.equal(success, true, "Secret source update failed");
  const restored = result?.id;
  assertRollbackVersionId(restored);
  assert.ok(
    restored !== uploaded && restored !== serving.id,
    "Expected a new secret source version",
  );
  const restoredVersion = view(restored);
  assert.equal(restoredVersion?.id, restored, "Unexpected restored Worker version");
  requireInheritedSecrets(serving, restoredVersion);
  requireServing(serving.id);
  assert.equal(latest(), restored, "Latest secret source changed");
  console.info(`Verified non-serving secret source ${restored} from ${serving.id}`);
}

async function main() {
  const secretUpdates = process.env.REISSUE_SECRETS;
  delete process.env.REISSUE_SECRETS;
  const [command, dir, proofPath] = process.argv.slice(2);
  const pin = selection(process.env);
  if (command === "select") {
    let output = `mode=${pin.mode}\n`;
    if (pin.mode !== "ordinary") {
      await verifyProducer(pin, process.env.GITHUB_TOKEN);
      output += `run_id=${pin.runId}\nrun_attempt=${pin.runAttempt}\n`;
    }
    await appendFile(process.env.GITHUB_OUTPUT, output);
    return;
  }
  assert.ok(pin.mode !== "ordinary", "cutover command requires an explicit selection");
  if (command === "reissue-target") {
    assert.ok(pin.reissue, "Missing reissue selection");
    const { versionId, commit } = await readLiveRevision({ origin: PRODUCTION_ORIGIN });
    assert.equal(versionId, pin.reissue, "Unexpected live Worker revision");
    assert.ok(commit === null || commit === pin.sourceSha, "Unexpected live Worker commit");
    const target = `version_id=${versionId}\ncommit=${pin.sourceSha}\n`;
    await appendFile(process.env.GITHUB_OUTPUT, target);
    return;
  }
  if (command === "reissue-promote") {
    assert.ok(pin.reissue, "Missing reissue selection");
    const version = process.env.CUTOVER_UPLOADED_VERSION;
    assertRollbackVersionId(version);
    const candidate = productionVersion(version);
    assert.equal(candidate?.id, version, "Unexpected reissued Worker version");
    const gameReviews = verifyReissuePromotion(candidate, productionVersion(pin.reissue), pin);
    assertStillServing(pin.reissue);
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `version_id=${version}\ngame_reviews=${gameReviews}\n`,
    );
    wrangler("hono", reissueDeployArgs(version));
    return;
  }
  const catalog = pin.mode === "catalog";
  const inputs = await sourceInputs(".", { catalog });
  const prefixes = ledgerPrefixes(inputs.journal, ledgerMode(pin));
  const state = catalog
    ? Object.keys(prefixes)[0]
    : pin.mode === "admin" || authModes.includes(pin.mode)
      ? "1037"
      : undefined;
  assert.ok(
    !pin.gameReviews || state === CATALOG_LEDGER_STATE,
    "review decision retention migration is required",
  );
  if (command === "live") {
    const version = process.env.PROMOTED_VERSION_ID;
    assertRollbackVersionId(version);
    assert.ok(
      version === process.env.CUTOVER_UPLOADED_VERSION &&
        process.env.PREV_VERSION === process.env.CUTOVER_UNDO_TARGET,
      "cutover version pair changed",
    );
    await readReady(PRODUCTION_ORIGIN, prefixes, { version, commit: pin.sourceSha, state });
    if (state) await verifyOperatorDenial(PRODUCTION_ORIGIN);
    if (catalog) {
      const reviews = expectedGameReviews(pin, process.env.REISSUE_GAME_REVIEWS);
      await verifyReviewServing(PRODUCTION_ORIGIN, reviews);
      if (reviews) await verifyLiveReviewTerms(PRODUCTION_ORIGIN);
    }
    if (refreshModes.includes(pin.mode)) {
      await verifyVersion(PRODUCTION_ORIGIN, pin.sourceSha, { attempts: 1 });
      await verifyPrivacyPolicy(PRODUCTION_ORIGIN, await sourcePolicyVersion());
      await readReady(PRODUCTION_ORIGIN, prefixes, { version, commit: pin.sourceSha, state });
    }
    return;
  }
  const version = process.env.ROLLBACK_VERSION_ID;
  assertRollbackVersionId(version);
  const profile = pin.mode === "hono" ? "hono" : "kit";
  if (profile === "kit")
    assert.equal(version, pin.reissue || pin.undo, "Unexpected rollback target UUID");
  const commit = state ? process.env.ROLLBACK_COMMIT : pin.sourceSha;
  const expected =
    profile === "kit"
      ? { version, commit: pin.reissue ? undefined : commit }
      : { version, allowDeferred: true };
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    pin.sourceSha,
  );
  await verifyPackage(dir, pin, inputs);
  const ledger = await readReady(PRODUCTION_ORIGIN, prefixes, { ...expected, state });
  console.info(`Readiness verified at the canonical ${ledger} ledger`);
  let previous;
  if (pin.reissue) {
    verifyReissueSource(productionVersion(pin.undo), productionVersion(pin.reissue), pin);
  } else if (profile === "kit") {
    previous = productionVersion(pin.undo);
    verifyCutoverUndo(previous, pin, expected.commit);
    if (catalog) {
      assert.ok(
        !gameReviewsEnabled(previous) || pin.gameReviews,
        "catalog promotion would disable game reviews",
      );
      if (pin.gameReviews) {
        await verifyLiveReviewTerms(PRODUCTION_ORIGIN);
        verifyReviewRetentionEpoch(await readFile("src/jobs/retention.ts", "utf8"));
      }
    }
  }
  if (command === "prepare") {
    const stat = await lstat(proofPath);
    assert.ok(stat.isFile() && stat.size <= 16 * 1024, "invalid staging proof");
    verifyStagingProof(JSON.parse(await readFile(proofPath, "utf8")), {
      ...pin,
      catalogLedgerState: catalog ? state : undefined,
      eventsEdge: process.env.QUALIFIED_EVENTS_EDGE === "true",
      communityRanking: catalog && !pin.reissue,
    });
    if (refreshModes.includes(pin.mode)) {
      const live = await verifyPrivacyPolicy(PRODUCTION_ORIGIN);
      assert.ok(
        (await sourcePolicyVersion()) >= live,
        "Auth refresh would downgrade privacy policy",
      );
      await readReady(PRODUCTION_ORIGIN, prefixes, { ...expected, state });
    }
    return;
  }
  assert.equal(command, "upload");
  const preserveSecrets = !pin.reissue && refreshModes.includes(pin.mode);
  if (preserveSecrets) await restoreCutoverSecretSource(previous);
  const uploaded = pin.reissue
    ? await uploadPreservingSecrets(dir, profile, pin, inputs, secretUpdates)
    : await uploadCutover(dir, profile, pin, inputs, process.env, uploadVersion, (id) => {
        const candidate = productionVersion(id);
        if (preserveSecrets) requireInheritedSecrets(previous, candidate);
        return candidate;
      });
  console.info(`Uploaded staged ${pin.mode} version ${uploaded}, manifest ${pin.digest}`);
}

export async function uploadCutover(
  dir,
  profile,
  pin,
  inputs,
  env,
  upload = uploadVersion,
  viewVersion = productionVersion,
  secretsFile,
) {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
  assert.match(`${runId}-${attempt}`, tagSuffix, "invalid deployment attempt");
  const mode =
    pin.mode === "catalog"
      ? "catalog"
      : authModes.includes(pin.mode)
        ? "auth"
        : ["ember", "admin"].includes(pin.mode)
          ? pin.mode
          : "all-off";
  const config = productionUploadConfig(profile, inputs, mode, pin.gameReviews);
  if (pin.reissue) {
    if (pin.steamLinking === undefined) delete config.vars.STEAM_LINKING_ENABLED;
    else config.vars.STEAM_LINKING_ENABLED = pin.steamLinking;
  }
  const directory = join(dir, profile);
  await writeFile(join(directory, "wrangler.json"), JSON.stringify(config), { flag: "wx" });
  const uploaded = upload(profile, directory, config, `${pin.sourceSha}-${runId}-${attempt}`, {
    message: pin.mode === "hono" ? undoMessage(pin.digest) : `two-web-cutover-kit:${pin.digest}`,
    output: env.WRANGLER_OUTPUT_FILE_PATH,
    ...(secretsFile ? { secretsFile } : {}),
  });
  if (mode === "auth" || mode === "catalog") {
    verifyAuthVersion(viewVersion(uploaded), {
      id: uploaded,
      commit: pin.sourceSha,
      digest: pin.digest,
      auth: true,
      catalogMap: mode === "catalog" ? config.vars.DEALS_PRODUCT_MAP : undefined,
      gameReviews: pin.gameReviews ?? false,
      gameExtras: config.vars.GAME_EXTRAS_ENABLED,
      steamLinking: config.vars.STEAM_LINKING_ENABLED,
    });
  }
  await appendFile(env.GITHUB_OUTPUT, `version_id=${uploaded}\n`);
  return uploaded;
}

async function sourcePolicyVersion() {
  const source = await readFile("src/privacy.ts", "utf8");
  const version = /^export const POLICY_VERSION = ([1-9]\d{0,5});$/m.exec(source)?.[1];
  assert.ok(version, "candidate lacks a published privacy policy version");
  return Number(version);
}

export function verifyReviewRetentionEpoch(source) {
  // Keep the approved epoch in the trusted workflow checkout, independent of the candidate.
  assert.ok(
    /^export const V12_EFFECTIVE_AT = new Date\("2026-12-02T10:21:42Z"\);$/m.test(source),
    "candidate lacks the verified Version 12 retention epoch",
  );
}

export async function verifyLiveReviewTerms(origin, fetchImpl = fetch) {
  const version = await verifyPrivacyPolicy(origin, undefined, fetchImpl, true);
  assert.ok(version >= 14, "Privacy Policy Version 14 must be live before enabling reviews");
  const termsVersions = await Promise.all(
    [
      ["/terms.md", "text/markdown", /^Version ([2-9]|[1-9]\d{1,5}) — Effective /gm],
      ["/terms", "text/html", />Version ([2-9]|[1-9]\d{1,5}) — Effective /g],
    ].map(async ([path, type, versionLine]) => {
      const body = await readLegalPage(origin, path, type, fetchImpl);
      const text = body.replace(/\s+/g, " ");
      for (const clause of [
        "show your rating and review on TWO's own website",
        "the licence ends when you delete the review",
      ])
        assert.ok(text.includes(clause), `${path} lacks the approved review disclosure`);
      const matches = [...body.matchAll(versionLine)];
      assert.equal(matches.length, 1, `${path} must report one served Terms version`);
      return matches[0][1];
    }),
  );
  assert.equal(termsVersions[0], termsVersions[1], "Terms versions disagree");
}

async function readLegalPage(origin, path, type, fetchImpl) {
  const response = await fetchImpl(new URL(path, origin), {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `${path} did not return 200`);
  assert.equal(response.headers.get("content-type")?.split(";", 1)[0], type, `${path} media type`);
  assert.ok(response.body, `${path} response has no body`);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    assert.ok(bytes <= 256 * 1024, `${path} response exceeds 256 KiB`);
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export async function verifyPrivacyPolicy(origin, expected, fetchImpl = fetch, reviews = false) {
  const versions = await Promise.all(
    [
      ["/privacy", "text/html", />Version ([1-9]\d{0,5}), current policy\s*</g],
      ["/privacy.md", "text/markdown", /^Version ([1-9]\d{0,5})\r?$/gm],
    ].map(async ([path, type, pattern]) => {
      const body = await readLegalPage(origin, path, type, fetchImpl);
      if (reviews) {
        const text = body.replace(/\s+/g, " ");
        assert.ok(
          text.includes("public review address on our site") &&
            text.split("your account is deleted or you ask us to erase your data").length >= 3,
          `${path} lacks the approved review disclosure`,
        );
      }
      const matches = [...body.matchAll(pattern)];
      assert.equal(matches.length, 1, `${path} must report one published privacy policy version`);
      return Number(matches[0][1]);
    }),
  );
  assert.equal(versions[0], versions[1], "privacy policy versions disagree");
  if (expected !== undefined)
    assert.equal(versions[0], expected, "unexpected privacy policy version");
  return versions[0];
}

export async function verifyOperatorDenial(origin, fetchImpl = fetch) {
  const response = await fetchImpl(new URL("/admin/ops-overrides", origin), {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  try {
    await response.body?.cancel();
  } catch {
    console.warn("Could not cancel the unused operator denial response body");
  }
  assert.ok([401, 404].includes(response.status), "operator route admits anonymous traffic");
  assert.equal(response.headers.get("x-two-renderer"), "kit");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/);
  assert.equal(response.headers.get("set-cookie"), null);
  if (response.status === 401) assert.equal(response.headers.get("www-authenticate"), "Bearer");
}

if (import.meta.main) await main();
