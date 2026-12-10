import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { KIT_RUN_WORKER_FIRST, assertCheckoutEdgeAssets } from "./kit-asset-routing.mjs";
import { APEX_ORIGIN } from "./operator-constants.mjs";
import {
  deployTitle,
  e2eTitle,
  isRedStagingRun,
  PROMOTION_SOAK_MS,
  stagingRunsSinceCommit,
} from "./resolve-promotion-sha.mjs";
import { requireSuccessfulCi, requireSuccessfulMainPushCi } from "./staging-deploy-gate.mjs";
import { validateStagingIdentityPair } from "./staging-provenance.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

export const AUTOMATIC_PROMOTION_EVENTS = new Set([
  "workflow_dispatch",
  "workflow_run",
  "schedule",
]);

export function assertProductionRequest(env) {
  if (env.PRODUCTION_DEPLOY_ENABLED !== "true") {
    throw new Error(
      "Production deployment disabled: repo variable PRODUCTION_DEPLOY_ENABLED must be exactly true",
    );
  }
  if (
    !AUTOMATIC_PROMOTION_EVENTS.has(env.GITHUB_EVENT_NAME) ||
    env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new Error(
      "Production deployment requires workflow_dispatch on main (or workflow_run/schedule on main for automatic promotion)",
    );
  }
  // Automatic triggers have no human reviewer to approve the Environment:
  // they must run under automated staging evidence, never the reviewer path.
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" && !autoApproveEnabled(env)) {
    throw new Error(
      "Automatic production promotion requires repo variable PRODUCTION_AUTO_APPROVE exactly true",
    );
  }
}

// Repo variable PRODUCTION_HOLD_UNTIL (ISO-8601 UTC) pauses automatic and
// manual promotion while now < value. Values more than 24h ahead are refused
// so a stale hold cannot park production indefinitely. Empty means no hold.
export const PRODUCTION_HOLD_MAX_MS = 24 * 60 * 60 * 1000;
const HOLD_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

export function assertJobsAttachHold(env, nowMs = Date.now()) {
  const hold = env.PRODUCTION_HOLD_UNTIL;
  const until = Date.parse(hold);
  if (
    hold !== env.HANDOFF_HOLD_UNTIL ||
    !Number.isFinite(until) ||
    new Date(until).toISOString().replace(/\.\d{3}Z$/, "Z") !== hold ||
    until <= nowMs ||
    until - nowMs > 2 * 60 * 60 * 1000
  ) {
    throw new Error("Jobs attach requires the matching active production hold, at most 2h ahead");
  }
}

export function assertProductionHold(env, { nowMs = Date.now() } = {}) {
  const raw = (env.PRODUCTION_HOLD_UNTIL ?? "").trim();
  if (!raw) return;
  if (!HOLD_ISO_PATTERN.test(raw)) {
    throw new Error(
      "PRODUCTION_HOLD_UNTIL must be ISO-8601 UTC (e.g. 2026-10-20T14:00:00Z); clear it to resume promotion",
    );
  }
  const holdMs = Date.parse(raw);
  if (!Number.isFinite(holdMs)) {
    throw new Error(
      "PRODUCTION_HOLD_UNTIL is not a valid UTC timestamp; clear it to resume promotion",
    );
  }
  if (holdMs - nowMs > PRODUCTION_HOLD_MAX_MS) {
    throw new Error(
      "PRODUCTION_HOLD_UNTIL refuses values more than 24h ahead; shorten the hold or clear it",
    );
  }
  if (nowMs < holdMs) {
    throw new Error(
      `Production promotion held until ${raw}; clear PRODUCTION_HOLD_UNTIL to resume`,
    );
  }
}

// Live production identity: the Cloudflare active version's commit, read from
// a successful production apex /up response. A 503 can carry a revision
// for diagnostics. The promoter treats that identity as unknown.
export const PRODUCTION_ORIGIN = APEX_ORIGIN;
const PRODUCTION_UP_MAX_BYTES = 16 * 1024;

async function assertOrdinaryProductionRenderer() {
  const unproven =
    "Ordinary Hono promotion requires a successful production homepage renderer check";
  let response;
  try {
    response = await fetch(new URL("/", PRODUCTION_ORIGIN), {
      redirect: "manual",
      headers: { "cache-control": "no-cache, no-store" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error(unproven);
  }
  void response.body?.cancel().catch(() => undefined);

  const renderer = response.headers.get("x-two-renderer");
  if (renderer === "kit" || response.headers.has("x-sveltekit-page")) {
    throw new Error(
      "Production serves Kit. Ordinary promotion would upload Hono. Use an explicit staged Kit release.",
    );
  }
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  // Legacy Hono documents have no renderer header. Unknown markers, errors and
  // non-document responses cannot establish that the apex serves Hono.
  if (
    renderer !== null ||
    response.status !== 200 ||
    response.redirected ||
    mediaType !== "text/html"
  ) {
    throw new Error(unproven);
  }
}

export async function readLiveProductionCommit({
  origin = PRODUCTION_ORIGIN,
  fetchImpl = fetch,
} = {}) {
  try {
    const response = await fetchImpl(new URL("/up", origin), {
      redirect: "manual",
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(10_000),
    });
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (response.status !== 200 || response.redirected || mediaType !== "application/json") {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.body) return null;

    // Bound the actual response bytes, including bodies without Content-Length.
    const reader = response.body.getReader();
    const bytes = new Uint8Array(PRODUCTION_UP_MAX_BYTES);
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0 || value.byteLength > bytes.length - length) return null;
        bytes.set(value, length);
        length += value.byteLength;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    const commit = data?.revision?.commit;
    return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

export function isAlreadyLive(deploySha, liveSha) {
  return (
    typeof deploySha === "string" &&
    typeof liveSha === "string" &&
    deploySha.toLowerCase() === liveSha.toLowerCase() &&
    /^[0-9a-f]{40}$/i.test(deploySha)
  );
}

// GitHub can include up to 300 file diffs on the first page even with one
// commit requested. 16 MiB leaves room for those diffs and the commit metadata.
const MAX_PROMOTION_COMPARE_BYTES = 16 * 1024 * 1024;

async function readPromotionComparison(response) {
  let reader;
  try {
    reader = response.body.getReader();
    const bytes = new Uint8Array(MAX_PROMOTION_COMPARE_BYTES);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
      if (value.byteLength > bytes.length - length) break;
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    throw new Error("Promotion ancestry lookup returned unreadable JSON");
  } finally {
    if (reader) {
      // Count decoded body bytes independently of the advertised Content-Length.
      // A slow cancellation must not delay a refusal.
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  throw new Error("Promotion ancestry response exceeds 16 MiB");
}

// Default selection is monotonic even when staging eligibility falls back to
// an older green. Run from the workflow-head checkout before candidate code.
// An explicit dispatch only selects the existing recovery route; it grants no
// authorization and does not replace any of that route's other gates.
export async function checkPromotionAncestry(env, { fetchImpl = fetch, refusal } = {}) {
  const targetSha = env.DEPLOY_SHA;
  if (!/^[0-9a-f]{40}$/.test(targetSha)) {
    throw new Error("Promotion ancestry requires a full 40-hex DEPLOY_SHA");
  }
  if (!AUTOMATIC_PROMOTION_EVENTS.has(env.GITHUB_EVENT_NAME)) {
    throw new Error("Promotion ancestry requires workflow_run, schedule or workflow_dispatch");
  }
  const input = (env.INPUT_SHA ?? "").trim().toLowerCase();
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch" && input) {
    if (!/^[0-9a-f]{40}$/.test(input) || input !== targetSha) {
      throw new Error("Explicit dispatch SHA must be full 40-hex and match DEPLOY_SHA");
    }
    return "explicit";
  }
  const liveSha = env.LIVE_SHA;
  if (typeof liveSha !== "string" || !/^[0-9a-f]{40}$/.test(liveSha)) {
    throw new Error("Default promotion requires a known full 40-hex live production SHA");
  }
  if (isAlreadyLive(targetSha, liveSha)) return "equal";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) {
    throw new Error("Promotion ancestry requires GITHUB_REPOSITORY owner/repo");
  }
  if (!env.GITHUB_TOKEN) throw new Error("Promotion ancestry requires GITHUB_TOKEN");
  const response = await fetchImpl(
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/compare/${liveSha}...${targetSha}?per_page=1`,
    {
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error(`Promotion ancestry lookup failed (HTTP ${response.status})`);
  }
  const comparison = await readPromotionComparison(response);
  // Exact SHA refs bind the requested head. Require the base and merge-base
  // identities plus consistent counts, not a status string alone. Do not use
  // the commits array: GitHub can paginate/truncate it for large comparisons.
  if (
    comparison?.status !== "ahead" ||
    !Number.isSafeInteger(comparison.ahead_by) ||
    comparison.ahead_by <= 0 ||
    comparison.behind_by !== 0 ||
    comparison.total_commits !== comparison.ahead_by ||
    comparison.base_commit?.sha !== liveSha ||
    comparison.merge_base_commit?.sha !== liveSha
  ) {
    throw new Error(
      refusal ??
        `Default promotion refused: ${targetSha} is not a verified forward descendant of live ${liveSha} (behind, divergent or invalid ancestry evidence)`,
    );
  }
  return "ahead";
}

// Pending-production-migration comparison: tags in the target journal that
// the live production journal lacks. Pure, so the workflow and the tests
// share one definition without database access.
export function pendingMigrationTags(targetTags, liveTags) {
  const live = new Set(Array.isArray(liveTags) ? liveTags : []);
  return (Array.isArray(targetTags) ? targetTags : []).filter((tag) => !live.has(tag));
}

// Bound the Contents envelope, including base64 expansion and GitHub metadata.
const MAX_JOURNAL_RESPONSE_BYTES = 256 * 1024;

function decodeJournalEntries(content, encoding) {
  const text =
    encoding === "base64"
      ? Buffer.from(String(content ?? "").replace(/\s+/g, ""), "base64").toString("utf8")
      : String(content ?? "");
  const journal = JSON.parse(text);
  if (!Array.isArray(journal?.entries)) throw new Error("Invalid migration journal");
  return journal.entries.map((entry) => ({ tag: entry?.tag, when: entry?.when }));
}

async function journalEntriesAt({ repository, ref, token, fetchImpl }) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${repository}/contents/drizzle/meta/_journal.json?ref=${ref}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error(`Migration journal lookup failed (HTTP ${response.status})`);
  if (!response.body) throw new Error("Migration journal lookup returned no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_JOURNAL_RESPONSE_BYTES) {
        // Cancellation is best effort and must not delay the size refusal.
        void reader.cancel().catch(() => {});
        throw new Error(`Migration journal response exceeds ${MAX_JOURNAL_RESPONSE_BYTES} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const body = JSON.parse(text + decoder.decode());
  return decodeJournalEntries(body.content, body.encoding);
}

function assertJournalRefs(targetSha, liveSha) {
  if (!/^[0-9a-f]{40}$/.test(targetSha ?? "") || !/^[0-9a-f]{40}$/.test(liveSha ?? "")) {
    throw new Error("Migration comparison needs full 40-hex target and live commits");
  }
}

export async function productionJournalEntries({
  repository,
  targetSha,
  liveSha,
  token,
  fetchImpl = fetch,
}) {
  assertJournalRefs(targetSha, liveSha);
  const [target, live] = await Promise.all([
    journalEntriesAt({ repository, ref: targetSha, token, fetchImpl }),
    journalEntriesAt({ repository, ref: liveSha, token, fetchImpl }),
  ]);
  return { target, live };
}

export async function pendingProductionMigrations({
  repository,
  targetSha,
  liveSha,
  token,
  fetchImpl = fetch,
}) {
  if (!liveSha) return [];
  assertJournalRefs(targetSha, liveSha);
  async function journalAt(ref) {
    const entries = await journalEntriesAt({ repository, ref, token, fetchImpl });
    return entries.map((entry) => entry.tag);
  }
  const [target, live] = await Promise.all([journalAt(targetSha), journalAt(liveSha)]);
  return pendingMigrationTags(target, live);
}

// Web journal entries: the same 1000-series filter as WEB_MIGRATIONS in
// src/up-migrations.ts. Grandfathered 0000/0001 tags are outside the
// readiness gate there and outside the ledger proof here.
const WEB_MIGRATION_TAG_PATTERN = /^1\d{3}_/;

export function targetWebEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) =>
    WEB_MIGRATION_TAG_PATTERN.test(entry?.tag ?? ""),
  );
}

// True when any target web entry lacks a usable timestamp: the ledger cannot
// prove such an entry applied, so unknown fails closed, it never clears.
export function targetWebEndUnknown(entries) {
  return targetWebEntries(entries).some(
    (entry) => typeof entry?.when !== "number" || !Number.isSafeInteger(entry.when),
  );
}

// Target web entries the production ledger lacks: `when` not in the applied
// set. Set inclusion, never a high-water mark: a max would let a newer bot
// row (or any foreign row) mask a missing web migration, the exact
// comparison ci/db-migrate.mjs refuses. Pure, so the CLI and the tests share
// one definition.
export function pendingLedgerTags(targetEntries, applied) {
  if (!Array.isArray(applied) || !applied.every((when) => Number.isSafeInteger(when))) {
    throw new Error("Ledger comparison needs the applied migration_ledger set");
  }
  const have = new Set(applied);
  return targetWebEntries(targetEntries)
    .filter((entry) => !have.has(entry.when))
    .map((entry) => entry.tag);
}

// Live production ledger state from a /up body: db ok, zero pending, and the
// applied migration_ledger set. Anything else fails closed with a ledger
// reason — an unknown, unreadable or stale ledger never clears a promotion.
export function readLedgerState(body) {
  if (body?.db !== "ok" || body?.pending_migrations !== 0) {
    throw new Error(
      `production ledger is not provably current (db ${JSON.stringify(body?.db)}, pending_migrations ${JSON.stringify(body?.pending_migrations)})`,
    );
  }
  const ledger = body?.migration_ledger;
  if (!Array.isArray(ledger) || !ledger.every((when) => Number.isSafeInteger(when))) {
    throw new Error(
      `production ledger set is missing or invalid (migration_ledger ${JSON.stringify(ledger)}); the live Worker may predate the ledger signal`,
    );
  }
  return ledger;
}

// The readiness document includes the timestamp set and metadata. Bound the
// decoded HTTP stream in bytes before admitting it as migration evidence.
const MAX_PRODUCTION_LEDGER_RESPONSE_BYTES = 16 * 1024;

async function readProductionLedgerBody(response) {
  if (!response.body) throw new Error("response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        return JSON.parse(text + decoder.decode());
      }
      bytes += value.byteLength;
      if (bytes > MAX_PRODUCTION_LEDGER_RESPONSE_BYTES) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    throw new Error("response body is unreadable or invalid JSON");
  } finally {
    // Cancellation is best effort and must not delay a refusal.
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  throw new Error(`response exceeds ${MAX_PRODUCTION_LEDGER_RESPONSE_BYTES} bytes`);
}

export async function readLiveProductionLedger({
  origin = PRODUCTION_ORIGIN,
  fetchImpl = fetch,
} = {}) {
  let body;
  try {
    const response = await fetchImpl(new URL("/up", origin), {
      redirect: "manual",
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await readProductionLedgerBody(response);
  } catch (error) {
    throw new Error(
      `production ledger read failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return readLedgerState(body);
}

export function assertProductionCredentials(env) {
  if (!env.CLOUDFLARE_API_TOKEN?.trim() || !env.CLOUDFLARE_ACCOUNT_ID?.trim()) {
    throw new Error(
      "Production-only Cloudflare credentials must be configured in the production Environment",
    );
  }
}

// Repo variable PRODUCTION_AUTO_APPROVE=true replaces the human Environment
// reviewer with automated evidence: the same exact SHA must also be deployed to
// staging and pass e2e-staging. Any other value keeps the reviewer requirement.
export function autoApproveEnabled(env) {
  return env.PRODUCTION_AUTO_APPROVE === "true";
}

export function assertProductionProtection(environment, { autoApprove = false } = {}) {
  if (autoApprove) {
    const policy = environment.deployment_branch_policy;
    if (
      environment.name !== "production" ||
      policy?.custom_branch_policies !== true ||
      policy?.protected_branches !== false ||
      !environment.protection_rules?.some((rule) => rule.type === "branch_policy")
    ) {
      throw new Error("production Environment must keep its main-only deployment branch policy");
    }
    return;
  }
  // Owner exception: admin bypass remains enabled. Reviewer and self-review
  // checks still apply; this gate does not claim to prevent an admin bypass.
  const review = environment.protection_rules?.find((rule) => rule.type === "required_reviewers");
  if (
    environment.name !== "production" ||
    !review?.reviewers?.length ||
    review.prevent_self_review !== true
  ) {
    throw new Error("production Environment must have required reviewers and prevent self-review");
  }
}

export const stagingEvidenceWorkflows = ["deploy.yml", "e2e-staging.yml"];
// The web quality gate is a reusable-workflow call, so its job is "<caller> / <called job>".
export const stagingQualityJob = "staging-quality / quality";
export const stagingQualitySteps = [
  "Web standards (security headers, HTML basics, internal links)",
];

const manualQualification = (run, sha) =>
  run.event === "workflow_dispatch" &&
  run.head_sha === sha &&
  run.display_title === `e2e-staging ${sha}`;
const explicitSelection = (env, sha) =>
  env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
  (env.INPUT_SHA ?? "").replace(/\s+/g, "").toLowerCase() === sha;

// A green quality job with skipped or failed web standards has not executed the gate.
function requireExecutedStagingQuality(jobs, runId) {
  const quality = jobs.filter((job) => job.name === stagingQualityJob);
  if (quality.length !== 1) {
    throw new Error(
      `e2e-staging.yml run ${runId} has missing or ambiguous staging-quality evidence`,
    );
  }
  const [job] = quality;
  const executed = stagingQualitySteps.every((name) =>
    (job.steps ?? []).some((step) => step.name === name && step.conclusion === "success"),
  );
  if (job.conclusion !== "success" || !executed) {
    throw new Error(
      `e2e-staging.yml run ${runId} did not execute and pass the staging quality gate`,
    );
  }
}

// Fix forward, never re-run: a commit with any red e2e-staging run, or any run
// past its first attempt, is refused in both approval modes. A red staging
// gate is answered by a new commit; re-running until green is not evidence.
function refuseRedOrRerunStaging(runs, sha) {
  const red = runs.filter(isRedStagingRun);
  if (red.length) {
    throw new Error(
      `e2e-staging.yml run ${red[0].id} on ${sha} failed or was re-run (attempt ${red[0].run_attempt ?? "unknown"}): fix forward with a new commit, never re-run staging until green`,
    );
  }
}

// Automated approval evidence: for each staging workflow, the most recent run on
// the deployment SHA must be a completed success. An older success does not
// count if a later run on the same SHA failed or is still running.
// deploy.yml and e2e-staging.yml run on workflow_run, so their API head_sha is
// main's tip when they triggered, not the deployed commit. Their run-names carry
// the deployed SHA (deploy <sha>, e2e-staging deploy <sha>); evidence joins on
// that. The newest run per title decides, and the e2e run must have actually
// passed staging-journeys (it concludes success with the job skipped), and no
// e2e-staging run on the SHA may be red or a re-run (refuseRedOrRerunStaging).
// Automatic promotion, including an explicit-SHA dispatch, also requires the
// e2e-staging pass to have soaked for PROMOTION_SOAK_MS (30 minutes), the same
// floor the automatic resolver applies. A reviewer approval stands in for the
// resolver but not for the soak floor: requireStagingSoakIfEvident below still
// ages a staging pass the reviewer approved early.
export async function requireStagingEvidence(
  { repository, sha },
  {
    token,
    fetchImpl = fetch,
    workflows = stagingEvidenceWorkflows,
    pages = 3,
    nowMs = Date.now(),
    allocationSoak = false,
    allowManual = false,
  } = {},
) {
  async function get(path) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Staging evidence request failed (HTTP ${response.status})`);
    }
    return response.json();
  }
  const titles = { "deploy.yml": deployTitle(sha), "e2e-staging.yml": e2eTitle(sha) };
  const evidence = [];
  for (const file of workflows) {
    const runs = [];
    if (file === "e2e-staging.yml") {
      // Every e2e-staging run on the SHA, however old: fix forward refuses a
      // red run anywhere in its history (stagingRunsSinceCommit).
      const history = await stagingRunsSinceCommit({ get, sha });
      refuseRedOrRerunStaging(
        history.filter((run) => manualQualification(run, sha)),
        sha,
      );
      runs.push(
        ...history.filter(
          (run) =>
            (run.display_title === titles[file] &&
              (!allocationSoak || run.event === "workflow_run")) ||
            (allowManual && manualQualification(run, sha)),
        ),
      );
    } else {
      for (let page = 1; page <= pages; page += 1) {
        const query = new URLSearchParams({ branch: "main", per_page: "100", page: String(page) });
        const batch = (await get(`/actions/workflows/${file}/runs?${query}`)).workflow_runs ?? [];
        runs.push(...batch.filter((run) => run.display_title === titles[file]));
        if (batch.length < 100) break;
      }
    }
    if (!runs.length) {
      throw new Error(`Missing or incomplete exact-SHA ${file} evidence`);
    }
    if (
      (allocationSoak && new Set(runs.map((run) => run.id)).size !== runs.length) ||
      !runs.every(
        (run) =>
          Number.isSafeInteger(run.id) &&
          run.head_branch === "main" &&
          run.path === `.github/workflows/${file}` &&
          run.head_repository?.full_name === repository,
      )
    ) {
      throw new Error(`${file} evidence revision/branch/workflow mismatch`);
    }
    const latest = runs.reduce((a, b) => (b.id > a.id ? b : a));
    if (latest.status !== "completed" || latest.conclusion !== "success") {
      throw new Error(`Latest ${file} run on the deployment SHA is not successful`);
    }
    if (file === "e2e-staging.yml") {
      refuseRedOrRerunStaging(runs, sha);
      const completedAt = Date.parse(latest.updated_at ?? "");
      if (!Number.isFinite(completedAt) || nowMs - completedAt < PROMOTION_SOAK_MS) {
        throw new Error(
          `e2e-staging.yml run ${latest.id} has not soaked ${PROMOTION_SOAK_MS / 60_000} minutes since it passed`,
        );
      }
      const attempt = allocationSoak ? "/attempts/1" : "";
      const { jobs = [] } = await get(`/actions/runs/${latest.id}${attempt}/jobs?per_page=100`);
      if (jobs.find((job) => job.name === "staging-journeys")?.conclusion !== "success") {
        throw new Error(`e2e-staging.yml run ${latest.id} did not pass staging-journeys`);
      }
      requireExecutedStagingQuality(jobs, latest.id);
      if (allocationSoak) {
        for (const [name, step] of [
          ["staging-journeys", "Staging critical journeys"],
          ["staging-passive", "Passive set against staging (ledgers only)"],
          [stagingQualityJob, stagingQualitySteps[0]],
        ]) {
          const [job, duplicate] = jobs.filter((entry) => entry.name === name);
          if (
            !job ||
            duplicate ||
            job.run_id !== latest.id ||
            job.run_attempt !== 1 ||
            job.head_sha !== latest.head_sha ||
            job.status !== "completed" ||
            job.conclusion !== "success" ||
            !job.steps?.some(
              (entry) =>
                entry.name === step &&
                entry.status === "completed" &&
                entry.conclusion === "success",
            ) ||
            !(
              Date.parse(latest.run_started_at) <= Date.parse(job.started_at) &&
              Date.parse(job.started_at) < Date.parse(job.completed_at) &&
              Date.parse(job.completed_at) <= completedAt
            )
          ) {
            throw new Error(`Missing executed ${name} evidence for staging soak`);
          }
        }
        return [
          { runId: latest.id, startedAt: latest.run_started_at, completedAt: latest.updated_at },
        ];
      }
    }
    evidence.push({ workflow: file, runId: latest.id });
  }
  return evidence;
}

// Reviewer-mode soak floor: a reviewer approval stands in for the automatic
// resolver, but it must not shortcut the 30-minute soak when staging already
// passed the candidate. When no e2e-staging run names the SHA yet (a
// reviewer-approved promotion without staging evidence), there is nothing to
// age and the reviewer's approval is the gate.
export async function requireStagingSoakIfEvident(
  { repository, sha },
  { token, fetchImpl = fetch, nowMs = Date.now() } = {},
) {
  async function get(path) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Staging soak lookup failed (HTTP ${response.status})`);
    }
    return response.json();
  }
  const title = e2eTitle(sha);
  const named = [];
  const passed = [];
  // Every e2e-staging run on the SHA, however old (stagingRunsSinceCommit).
  for (const run of await stagingRunsSinceCommit({ get, sha })) {
    if (run.display_title !== title) continue;
    if (
      !Number.isSafeInteger(run.id) ||
      run.head_branch !== "main" ||
      run.path !== ".github/workflows/e2e-staging.yml" ||
      run.head_repository?.full_name !== repository
    ) {
      throw new Error("e2e-staging.yml evidence revision/branch/workflow mismatch");
    }
    named.push(run);
    if (run.status === "completed" && run.conclusion === "success") passed.push(run);
  }
  // A reviewer approval stands in for missing staging evidence, never for red
  // evidence: a red or re-run staging verdict is fixed forward on a new commit.
  refuseRedOrRerunStaging(named, sha);
  if (!passed.length) return null;
  const latest = passed.reduce((a, b) => (b.id > a.id ? b : a));
  const completedAt = Date.parse(latest.updated_at ?? "");
  if (!Number.isFinite(completedAt) || nowMs - completedAt < PROMOTION_SOAK_MS) {
    throw new Error(
      `e2e-staging.yml run ${latest.id} has not soaked ${PROMOTION_SOAK_MS / 60_000} minutes since it passed`,
    );
  }
  return { runId: latest.id };
}

// The ledgers are two small JSON files; anything larger is not the passive
// set and is refused before it touches disk.
export const PASSIVE_LEDGER_MAX_BYTES = 8 * 1024 * 1024;

// Regression check against production (promotion gate G1). Before
// promotion, the production release (scripts/deploy.sh production) runs the passive set (bin/smoke.mjs routes
// and the GET-only guest journeys in e2e/watch) against production with the
// candidate's own checkers. e2e-staging.yml ran the same set against staging
// for the candidate and kept the ledgers. Every check that passes on
// production must have passed on staging: a check that production passes and
// the candidate failed or skipped is a regression.
export const REGRESSION_LEDGER_ARTIFACT = (runId) => `staging-passive-ledger-${runId}`;

// bin/smoke.mjs --ledger output: { ledger: "smoke/1", checks: [{ check, status }] }.
export function smokeOutcomes(ledger) {
  if (ledger?.ledger !== "smoke/1" || !Array.isArray(ledger.checks)) {
    throw new Error("Smoke ledger is missing or not smoke/1");
  }
  const outcomes = new Map();
  for (const entry of ledger.checks) {
    if (typeof entry?.check !== "string") throw new Error("Smoke ledger entry has no check name");
    const status = { pass: "passed", fail: "failed", skip: "skipped" }[entry.status];
    if (!status) throw new Error(`Smoke ledger entry ${entry.check} has an unknown status`);
    // A route probed twice keeps its worst outcome.
    if (outcomes.get(`smoke ${entry.check}`) !== "failed") {
      outcomes.set(`smoke ${entry.check}`, status);
    }
  }
  return outcomes;
}

// Playwright JSON reporter output: nested suites of specs, each with tests
// carrying a final status (expected, unexpected, flaky, skipped).
export function journeyOutcomes(report) {
  if (!Array.isArray(report?.suites)) throw new Error("Journey report has no suites");
  const outcomes = new Map();
  const walk = (suite, path) => {
    const here =
      suite.title && !/\.spec\.[cm]?[jt]s$/.test(suite.title) ? [...path, suite.title] : path;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const name = ["journey", ...here, spec.title, test.projectName].filter(Boolean).join(" › ");
        const status =
          test.status === "expected" || test.status === "flaky"
            ? "passed"
            : test.status === "skipped"
              ? "skipped"
              : "failed";
        // A journey recorded twice keeps its worst outcome, like smoke
        // above: a later passed entry must not hide an earlier failed one.
        const rank = { failed: 0, skipped: 1, passed: 2 };
        const prior = outcomes.get(name);
        if (prior === undefined || rank[status] < rank[prior]) outcomes.set(name, status);
      }
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const suite of report.suites) walk(suite, []);
  return outcomes;
}

export function regressionsAgainstProduction(production, staging) {
  const regressions = [];
  for (const [name, outcome] of production) {
    if (outcome === "passed" && staging.get(name) !== "passed") {
      regressions.push(`${name} (staging ${staging.get(name) ?? "missing"})`);
    }
  }
  return regressions;
}

// Soak error rate: the candidate's staging version since it deployed, against
// production's last 24 hours. Workers invocation errors, the same signal the
// gradual-promote and post-deploy watch gates judge. Refuse when the staging
// rate exceeds 1.5x production's, or the absolute floor when that is higher;
// a staging sample under the request floor cannot be judged and passes.
export const SOAK_ERROR_RATE_MARGIN = 1.5;
export const SOAK_ERROR_RATE_FLOOR = 0.01;
export const SOAK_ERROR_RATE_MIN_REQUESTS = 20;
export const PRODUCTION_BASELINE_MS = 24 * 60 * 60 * 1000;

export function evaluateSoakErrorRate({ staging, production }) {
  for (const sample of [staging, production]) {
    if (
      !Number.isSafeInteger(sample?.requests) ||
      !Number.isSafeInteger(sample?.errors) ||
      sample.requests < 0 ||
      sample.errors < 0 ||
      sample.errors > sample.requests
    ) {
      throw new Error("Error-rate samples need non-negative integer requests and errors");
    }
  }
  const productionRate = production.requests ? production.errors / production.requests : 0;
  const limit =
    production.requests >= SOAK_ERROR_RATE_MIN_REQUESTS
      ? Math.max(productionRate * SOAK_ERROR_RATE_MARGIN, SOAK_ERROR_RATE_FLOOR)
      : SOAK_ERROR_RATE_FLOOR;
  const stagingRate = staging.requests ? staging.errors / staging.requests : 0;
  const verdict =
    staging.requests < SOAK_ERROR_RATE_MIN_REQUESTS
      ? "insufficient"
      : stagingRate > limit
        ? "fail"
        : "pass";
  return { verdict, stagingRate, productionRate, limit };
}

const SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
// The query returns at most 10,000 rows with two integer sums each.
const SCRIPT_ERROR_RESPONSE_MAX_BYTES = 1024 * 1024;

export function buildScriptErrorQuery({ accountId, scriptName, versionId, sinceIso, untilIso }) {
  if (!/^[0-9a-f]{32}$/.test(accountId ?? "")) throw new Error("Invalid Cloudflare account id");
  if (!SCRIPT_NAME_PATTERN.test(scriptName ?? "")) throw new Error("Invalid Worker name");
  if (versionId !== undefined) assertRollbackVersionId(versionId);
  const filter = {
    scriptName,
    datetime_geq: sinceIso,
    datetime_leq: untilIso,
    ...(versionId === undefined ? {} : { scriptVersion: versionId }),
  };
  return {
    query: `query ($accountTag: String!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    workersInvocationsAdaptive(limit: 10000, filter: $filter) { sum { requests errors } }
  } }
}`,
    variables: { accountTag: accountId, filter },
  };
}

export function sumScriptErrors(payload) {
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error("Workers analytics query returned errors");
  }
  const rows = payload?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!Array.isArray(rows)) throw new Error("Workers analytics response has no invocation rows");
  let requests = 0;
  let errors = 0;
  for (const row of rows) {
    const r = row?.sum?.requests;
    const e = row?.sum?.errors;
    if (!Number.isSafeInteger(r) || !Number.isSafeInteger(e) || r < 0 || e < 0) {
      throw new Error("Workers analytics row has invalid sums");
    }
    requests += r;
    errors += e;
  }
  return { requests, errors };
}

async function readScriptErrorResponse(response) {
  if (!response.body) throw new Error("Workers analytics response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > SCRIPT_ERROR_RESPONSE_MAX_BYTES) {
        // Cleanup cannot delay or replace the refusal.
        void reader.cancel().catch(() => undefined);
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    throw new Error("Workers analytics response is not readable JSON");
  } finally {
    reader.releaseLock();
  }
  throw new Error("Workers analytics response exceeds 1 MiB");
}

export async function scriptErrorSample(
  { accountId, scriptName, versionId, sinceIso, untilIso, token },
  { fetchImpl = fetch } = {},
) {
  const response = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(
      buildScriptErrorQuery({ accountId, scriptName, versionId, sinceIso, untilIso }),
    ),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Workers analytics query failed (HTTP ${response.status})`);
  return sumScriptErrors(await readScriptErrorResponse(response));
}

const STAGING_VERSION_PAGE_MAX_BYTES = 1024 * 1024;

async function readStagingVersionPage(response) {
  try {
    const buffer = Buffer.alloc(STAGING_VERSION_PAGE_MAX_BYTES);
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return await new Response(buffer.subarray(0, bytes)).json();
        if (value.byteLength > buffer.length - bytes) {
          // Refuse immediately even if cancelling the stream takes time.
          void reader.cancel().catch(() => undefined);
          break;
        }
        buffer.set(value, bytes);
        bytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  } catch {
    throw new Error("Staging versions response is unreadable or invalid JSON");
  }
  throw new Error("Staging versions response exceeds the 1 MiB page limit");
}

// The candidate's staging Worker versions: staging deploys tag each version
// with the deployed commit (deploy.yml `wrangler deploy --tag <sha>`). Read
// from the Workers versions API so the job needs no wrangler install. A
// deploy retry tags twice, and every tagged version served the candidate, so
// all matches count, oldest first; no tagged version fails closed.
export async function stagingCandidateVersions(
  { accountId, token, sha },
  { fetchImpl = fetch, pages = 5 } = {},
) {
  if (!/^[0-9a-f]{32}$/.test(accountId ?? "")) throw new Error("Invalid Cloudflare account id");
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("DEPLOY_SHA must be a full 40-hex commit");
  const matches = [];
  for (let page = 1; page <= pages; page += 1) {
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/two-web-next/versions?page=${page}&per_page=100`,
      {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(`Staging versions lookup failed (HTTP ${response.status})`);
    const items = (await readStagingVersionPage(response))?.result?.items;
    if (!Array.isArray(items)) throw new Error("Staging versions response has no items");
    matches.push(...items.filter((item) => item?.annotations?.["workers/tag"] === sha));
    if (items.length < 100) break;
  }
  if (!matches.length) {
    throw new Error(`No staging version tagged ${sha}`);
  }
  const versions = matches.map((version) => {
    assertRollbackVersionId(version.id);
    const createdOn = version?.metadata?.created_on;
    if (!Number.isFinite(Date.parse(createdOn ?? ""))) {
      throw new Error("Staging candidate version has no creation time");
    }
    return { versionId: version.id, createdOn };
  });
  versions.sort((a, b) => (a.createdOn < b.createdOn ? -1 : a.createdOn > b.createdOn ? 1 : 0));
  return versions;
}

// The newest version carrying the candidate's tag: the one staging serves.
export async function stagingCandidateVersion(args, opts) {
  const versions = await stagingCandidateVersions(args, opts);
  return versions[versions.length - 1];
}

// Staging soak sample for the candidate: its staging version's invocations
// and errors from deploy until now (at most the last 24 hours).
export async function stagingSoakSample(env, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const versions = await stagingCandidateVersions(
    { accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN, sha: env.DEPLOY_SHA },
    { fetchImpl },
  );
  const createdOn = versions[0].createdOn;
  const sinceMs = Math.max(Date.parse(createdOn), nowMs - PRODUCTION_BASELINE_MS);
  const sinceIso = new Date(Math.min(sinceMs, nowMs)).toISOString();
  const untilIso = new Date(nowMs).toISOString();
  let requests = 0;
  let errors = 0;
  for (const { versionId } of versions) {
    const sample = await scriptErrorSample(
      {
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        scriptName: "two-web-next",
        versionId,
        sinceIso,
        untilIso,
        token: env.CLOUDFLARE_API_TOKEN,
      },
      { fetchImpl },
    );
    requests += sample.requests;
    errors += sample.errors;
  }
  return { versionIds: versions.map((version) => version.versionId), createdOn, requests, errors };
}

export async function verifyAllocationSoak(env, { fetchImpl = fetch, now = Date.now } = {}) {
  const { GITHUB_REPOSITORY: repository, DEPLOY_SHA: sha, GITHUB_TOKEN: token } = env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[0-9a-f]{40}$/.test(sha ?? "") || !token) {
    throw new Error("Missing staging E2E lookup inputs");
  }
  const [e2e] = await requireStagingEvidence(
    { repository, sha },
    {
      token,
      fetchImpl,
      nowMs: now(),
      workflows: ["e2e-staging.yml"],
      allocationSoak: true,
      allowManual: explicitSelection(env, sha),
    },
  );
  const { captureAllocationSoak } = await import("./staging-soak-receipt.mjs");
  return captureAllocationSoak(
    { sha, e2e },
    {
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.CLOUDFLARE_API_TOKEN,
      fetchImpl,
      now,
    },
  );
}

async function readPassiveLedgerZip(body) {
  if (!body) throw new Error("Passive ledger zip has no body");
  const bytes = Buffer.alloc(PASSIVE_LEDGER_MAX_BYTES);
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw new Error("Passive ledger zip could not be read");
      });
      if (done) return bytes.subarray(0, size);
      if (size + value.byteLength > PASSIVE_LEDGER_MAX_BYTES) {
        // Request cancellation immediately. A storage failure must not delay or mask refusal.
        void reader.cancel().catch(() => undefined);
        throw new Error(`Passive ledger zip is over the ${PASSIVE_LEDGER_MAX_BYTES}-byte limit`);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

// The candidate's staging passive ledgers: the artifact of the newest
// e2e-staging run titled for the candidate, which must name the candidate.
export async function fetchPassiveLedgers(
  { repository, sha, token, dir, expectedRunId },
  {
    fetchImpl = fetch,
    unzip = (zip, out) => execFileSync("python3", ["-I", "-m", "zipfile", "-e", zip, out]),
  } = {},
) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("DEPLOY_SHA must be a full 40-hex commit");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  async function get(path) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Passive ledger lookup failed (HTTP ${response.status})`);
    return response.json();
  }
  const runs = [];
  if (expectedRunId !== undefined) {
    if (!Number.isSafeInteger(expectedRunId) || expectedRunId <= 0)
      throw new Error("Missing soak E2E run pin");
    const run = await get(`/actions/runs/${expectedRunId}`);
    if (
      run.id !== expectedRunId ||
      run.run_attempt !== 1 ||
      run.conclusion !== "success" ||
      !(
        manualQualification(run, sha) ||
        (run.event === "workflow_run" && run.display_title === e2eTitle(sha))
      )
    ) {
      throw new Error("Passive ledger run does not match the soak E2E run");
    }
    runs.push(run);
  }
  for (let page = 1; expectedRunId === undefined && page <= 3; page += 1) {
    const query = new URLSearchParams({ branch: "main", per_page: "100", page: String(page) });
    const listing = await get(`/actions/workflows/e2e-staging.yml/runs?${query}`);
    const batch = listing?.workflow_runs;
    if (
      !Array.isArray(batch) ||
      batch.some((run) => typeof run?.display_title !== "string" || !run.display_title.trim())
    ) {
      throw new Error(`Malformed e2e-staging run listing on page ${page}`);
    }
    runs.push(...batch.filter((run) => run.display_title === e2eTitle(sha)));
    if (batch.length < 100) break;
  }
  if (!runs.length) throw new Error(`No e2e-staging run for ${sha}`);
  if (runs.some((run) => !Number.isSafeInteger(run.id) || run.id <= 0)) {
    throw new Error(`e2e-staging run for ${sha} has an invalid run id`);
  }
  if (
    !runs.every(
      (run) =>
        run.head_branch === "main" &&
        run.path === ".github/workflows/e2e-staging.yml" &&
        run.head_repository?.full_name === repository,
    )
  ) {
    throw new Error("e2e-staging.yml evidence revision/branch/workflow mismatch");
  }
  const latest = runs.reduce((a, b) => (b.id > a.id ? b : a));
  const name = REGRESSION_LEDGER_ARTIFACT(latest.id);
  if (latest.status !== "completed") {
    throw new Error(`Latest e2e-staging run ${latest.id} is not completed`);
  }
  const listing = await get(`/actions/runs/${latest.id}/artifacts?name=${name}`);
  const artifacts = listing?.artifacts;
  if (
    !Array.isArray(artifacts) ||
    artifacts.some(
      (entry) =>
        typeof entry?.name !== "string" ||
        !entry.name.trim() ||
        typeof entry.expired !== "boolean" ||
        !Number.isSafeInteger(entry.id) ||
        entry.id <= 0,
    )
  ) {
    throw new Error(`Malformed passive ledger artifact listing for run ${latest.id}`);
  }
  const [artifact, duplicate] = artifacts.filter(
    (entry) => entry.name === name && entry.expired === false,
  );
  if (!artifact || duplicate) {
    throw new Error(
      `e2e-staging run ${latest.id} has no ${name} artifact; the candidate's staging passive set was not recorded`,
    );
  }
  // The download answers with a redirect to signed storage: follow it
  // without the GitHub token.
  const redirect = await fetchImpl(
    `https://api.github.com/repos/${repository}/actions/artifacts/${artifact.id}/zip`,
    { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) },
  );
  const location = redirect.headers.get("location");
  if (redirect.status !== 302 || !location?.startsWith("https://")) {
    throw new Error(`Passive ledger download failed (HTTP ${redirect.status})`);
  }
  const zip = await fetchImpl(location, {
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  }).catch(() => {
    throw new Error("Passive ledger download failed");
  });
  if (!zip.ok) throw new Error(`Passive ledger download failed (HTTP ${zip.status})`);
  const bytes = await readPassiveLedgerZip(zip.body);
  mkdirSync(dir, { recursive: true });
  const zipPath = join(dir, "ledger.zip");
  writeFileSync(zipPath, bytes);
  unzip(zipPath, dir);
  const commit = readFileSync(join(dir, "commit"), "utf8").trim();
  if (commit !== sha) {
    throw new Error(
      `Staging passive ledger names ${commit || "no commit"}, not the candidate ${sha}`,
    );
  }
  // Historical title/commit-only artifacts cannot prove what staging served.
  // Require the producer's two observations; never relabel an old artifact.
  try {
    const readIdentity = (phase) => {
      const text = readFileSync(join(dir, `identity.${phase}.json`), "utf8");
      if (text.length > 2048) throw new Error("Oversized staging identity");
      return JSON.parse(text);
    };
    validateStagingIdentityPair(sha, readIdentity("before"), readIdentity("after"));
  } catch {
    throw new Error("Staging passive ledger lacks matching before/after served identities");
  }
  return { runId: latest.id, artifactId: artifact.id };
}

export async function checkRegression(
  env,
  {
    readJson = (path) => JSON.parse(readFileSync(path, "utf8")),
    fetchImpl = fetch,
    nowMs = Date.now(),
  } = {},
) {
  const production = new Map([
    ...smokeOutcomes(readJson(env.PRODUCTION_SMOKE_LEDGER)),
    ...journeyOutcomes(readJson(env.PRODUCTION_JOURNEYS)),
  ]);
  const staging = new Map([
    ...smokeOutcomes(readJson(env.STAGING_SMOKE_LEDGER)),
    ...journeyOutcomes(readJson(env.STAGING_JOURNEYS)),
  ]);
  const regressions = regressionsAgainstProduction(production, staging);
  if (regressions.length) {
    throw new Error(
      `Candidate regresses ${regressions.length} check(s) that pass on production: ${regressions.join("; ")}`,
    );
  }
  // An empty or missing staging-soak output must never read as zero traffic.
  const count = (raw) => (/^\d+$/.test(raw ?? "") ? Number(raw) : Number.NaN);
  const stagingSample = {
    requests: count(env.STAGING_SOAK_REQUESTS),
    errors: count(env.STAGING_SOAK_ERRORS),
  };
  const productionSample = await scriptErrorSample(
    {
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      scriptName: "two-web-next-production",
      sinceIso: new Date(nowMs - PRODUCTION_BASELINE_MS).toISOString(),
      untilIso: new Date(nowMs).toISOString(),
      token: env.CLOUDFLARE_API_TOKEN,
    },
    { fetchImpl },
  );
  const rate = evaluateSoakErrorRate({ staging: stagingSample, production: productionSample });
  if (rate.verdict === "fail") {
    throw new Error(
      `Candidate staging error rate ${rate.stagingRate.toFixed(4)} exceeds the limit ${rate.limit.toFixed(4)} (production 24 h ${rate.productionRate.toFixed(4)} x ${SOAK_ERROR_RATE_MARGIN}, floor ${SOAK_ERROR_RATE_FLOOR})`,
    );
  }
  return {
    checks: production.size,
    passedOnProduction: [...production.values()].filter((outcome) => outcome === "passed").length,
    staging: stagingSample,
    production: productionSample,
    ...rate,
  };
}

export function assertRollbackVersionId(versionId, field = "version_id") {
  // Worker Version IDs are lowercase UUIDs: the same format wrangler rollback
  // itself requires. Reject empty values, wrong shapes and shell metacharacters
  // before the id ever reaches a shell command or the Cloudflare API.
  if (
    typeof versionId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(versionId)
  ) {
    throw new Error(
      `Rollback ${field} must be a Worker Version ID (lowercase UUID); list versions with \`wrangler versions list\``,
    );
  }
}

export function assertProductionTarget(configText) {
  const bindings = readWranglerConfig(configText).env?.production?.hyperdrive;
  const database = Array.isArray(bindings)
    ? bindings.filter((entry) => entry?.binding === "DB")
    : [];
  if (
    database.length !== 1 ||
    typeof database[0].id !== "string" ||
    !/^[a-fA-F0-9]{32}$/.test(database[0].id)
  ) {
    throw new Error("Production Hyperdrive DB binding must have one valid id");
  }
  if (database[0].id === "00000000000000000000000000000000") {
    throw new Error(
      "Production Hyperdrive is still a placeholder; provision and review the cutover configuration first",
    );
  }
  const botDatabase = Array.isArray(bindings)
    ? bindings.filter((entry) => entry?.binding === "BOT_DB")
    : [];
  if (
    botDatabase.length !== 1 ||
    typeof botDatabase[0].id !== "string" ||
    !/^[a-fA-F0-9]{32}$/.test(botDatabase[0].id)
  ) {
    throw new Error("Production Hyperdrive BOT_DB binding must have one valid id");
  }
  if (botDatabase[0].id === "00000000000000000000000000000000") {
    throw new Error(
      "Production Hyperdrive BOT_DB is still a placeholder; provision and review the cutover configuration first",
    );
  }
}

export const KIT_ROUTE_FLAGS = "ARCHIVE STATIC EVENTS HOME JOIN EMBER_PAGES ADMIN"
  .split(" ")
  .map((family) => `KIT_ROUTE_${family}`);
const KIT_BINDING_KEYS = (
  "hyperdrive queues tail_consumers version_metadata services kv_namespaces r2_buckets " +
  "d1_databases durable_objects analytics_engine_datasets ai browser workflows"
).split(" ");
const KIT_CONFIG_KEYS = new Set(
  (
    "$schema name main compatibility_date compatibility_flags observability workers_dev " +
    "preview_urls placement tail_consumers version_metadata keep_vars triggers queues assets hyperdrive vars"
  ).split(" "),
);

// Validate the source-only Kit production config without building or deploying.
// The candidate must name the production Worker, keep every Kit route family
// off, own no crons or routes, and match the checked production bindings.
// checkoutRoot must be the checkout holding the configs; its public/ files and
// route inventory decide whether edge serving is safe.
export function assertKitProductionCandidate(rootText, kitText, checkoutRoot = undefined) {
  const root = readWranglerConfig(rootText);
  const production = root.env?.production;
  const kit = readWranglerConfig(kitText);
  if (kit.name !== "two-web-next-production" || production?.name !== kit.name) {
    throw new Error("Kit candidate must name the root production Worker two-web-next-production");
  }
  for (const flag of KIT_ROUTE_FLAGS) {
    // Older all-off packets predate the Ember and admin flags.
    if (
      ["KIT_ROUTE_EMBER_PAGES", "KIT_ROUTE_ADMIN"].includes(flag) &&
      kit.vars?.[flag] === undefined
    )
      continue;
    if (kit.vars?.[flag] !== "false") throw new Error(`Kit candidate ${flag} must be "false"`);
  }
  if (!Array.isArray(kit.triggers?.crons) || kit.triggers.crons.length !== 0) {
    throw new Error("Kit candidate must declare empty crons");
  }
  if ("routes" in kit || "route" in kit || "env" in kit || kit.workers_dev !== false) {
    throw new Error("Kit candidate must not declare routes, environments or workers.dev");
  }
  if (kit.preview_urls !== false) {
    throw new Error("Kit candidate must disable preview URLs");
  }
  for (const key of KIT_BINDING_KEYS) {
    if (!isDeepStrictEqual(kit[key], production[key])) {
      throw new Error(`Kit candidate ${key} bindings differ from root env.production`);
    }
  }
  // Kit serves existing files from the edge (ci/kit-asset-routing.mjs), or
  // inherits Hono's literal Worker-first setting (historical re-issue).
  const inherited = {
    ...(production.assets ?? root.assets),
    directory: ".svelte-kit/cloudflare",
  };
  // Pinned literally so no other asset option rides along from the root config.
  const edge = {
    directory: ".svelte-kit/cloudflare",
    binding: "ASSETS",
    run_worker_first: KIT_RUN_WORKER_FIRST,
  };
  if (isDeepStrictEqual(kit.assets, edge)) {
    try {
      assertCheckoutEdgeAssets(checkoutRoot);
    } catch (error) {
      throw new Error(`Kit candidate assets settings are unsafe: ${error.message}`);
    }
  } else if (inherited.run_worker_first !== true || !isDeepStrictEqual(kit.assets, inherited)) {
    throw new Error("Kit candidate assets settings differ from the expected production settings");
  }
  for (const key of Object.keys(kit)) {
    if (!KIT_CONFIG_KEYS.has(key)) {
      throw new Error(`Kit candidate has unreviewed config section ${key}`);
    }
  }
  for (const [name, value] of Object.entries(kit.vars)) {
    if (!KIT_ROUTE_FLAGS.includes(name) && production.vars?.[name] !== value) {
      throw new Error(`Kit candidate var ${name} differs from root env.production`);
    }
  }
  for (const name of Object.keys(production.vars ?? {})) {
    if (!Object.hasOwn(kit.vars, name)) {
      throw new Error(`Kit candidate var ${name} is missing`);
    }
  }
}

// The checkout must be the promoted SHA itself: the production release resolves
// DEPLOY_SHA once (explicit input or latest staging-verified commit) and checks
// it out in both gate jobs, so a newer main head never deploys.
function currentCheckoutSha() {
  // The job container may not own the host checkout; trust only this path,
  // only for this command (https://git-scm.com/docs/git-config#Documentation/git-config.txt-safedirectory).
  return execFileSync("git", ["-c", `safe.directory=${resolve(".")}`, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
}

// One Environment and its protection rules fit comfortably within 64 KiB.
const MAX_PRODUCTION_ENVIRONMENT_BYTES = 64 * 1024;

async function readProductionEnvironment(response) {
  let reader;
  try {
    reader = response.body.getReader();
    const bytes = new Uint8Array(MAX_PRODUCTION_ENVIRONMENT_BYTES);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
      if (value.byteLength > bytes.length - length) break;
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    throw new Error("Cannot verify production Environment protection (unreadable JSON response)");
  } finally {
    if (reader) {
      // Cancellation must not delay refusal or expose a transport error.
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  throw new Error("Cannot verify production Environment protection (response exceeds 64 KiB)");
}

export async function checkProductionGate(env, fetchEnvironment = fetch, options = {}) {
  // checkoutSha stays lazy so disabled/unprotected requests refuse before any
  // subprocess or CI lookup. Tests pass it explicitly; the CLI resolves it.
  let { checkoutSha, fetchCi = fetchEnvironment, rollback = false, jobsAttach = false } = options;
  // Refuse before any API request, and before the protected deploy job can start.
  assertProductionRequest(env);
  // Hold applies to every promotion trigger (manual and automatic) and fails
  // before any API request, so a held production never starts a deploy. A
  // rollback is the way out of a bad release and never waits on a hold.
  if (jobsAttach) assertJobsAttachHold(env);
  else if (!rollback) assertProductionHold(env);
  // The runner resets step-level GITHUB_* overrides to github.sha (the dispatch
  // tip), so the promoted commit arrives as DEPLOY_SHA.
  if (!/^[0-9a-f]{40}$/.test(env.DEPLOY_SHA ?? "")) {
    throw new Error("DEPLOY_SHA must be a full 40-hex commit (resolved by the preflight job)");
  }
  if (!env.GITHUB_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) {
    throw new Error("GitHub Environment protection cannot be verified");
  }
  const response = await fetchEnvironment(
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/environments/production`,
    {
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok) {
    throw new Error(`Cannot verify production Environment protection (HTTP ${response.status})`);
  }
  const autoApprove = autoApproveEnabled(env);
  assertProductionProtection(await readProductionEnvironment(response), { autoApprove });
  if (rollback && options.beforeScriptsCheckout) {
    const sha = env.DEPLOY_SHA;
    // The same compare proof binds two exact SHAs. Clear explicit promotion
    // input so rollback always verifies ancestry through this shared guard.
    const requireAncestor = (base, head, refusal) =>
      checkPromotionAncestry(
        { ...env, INPUT_SHA: "", LIVE_SHA: base, DEPLOY_SHA: head },
        { fetchImpl: fetchEnvironment, refusal },
      );
    await requireAncestor(
      sha,
      env.GITHUB_SHA,
      "Rollback scripts ref is not an ancestor of the protected main dispatch",
    );
    // The first revision with the rollback target resolver and identity smoke.
    await requireAncestor(
      "77de045d40bcf597dce813ce62b8de69029b2412",
      sha,
      "Rollback scripts ref predates the supported rollback tooling (#1991)",
    );
    return requireSuccessfulMainPushCi(
      { repository: env.GITHUB_REPOSITORY, sha },
      { token: env.GITHUB_TOKEN, fetchImpl: fetchCi },
    );
  }
  // Exact-SHA green main CI, shared with the staging gate: a red or pending
  // ci.yml run on this SHA must never reach production.
  checkoutSha ??= currentCheckoutSha();
  // The CI evidence check always takes the explicit-SHA dispatch path: the
  // promotion trigger (dispatch, workflow_run or schedule) is already
  // validated by assertProductionRequest above, and DEPLOY_SHA is the exact
  // commit to verify, never the trigger's own SHA.
  const ci = await requireSuccessfulCi(
    {
      eventName: "workflow_dispatch",
      event: { repository: { full_name: env.GITHUB_REPOSITORY } },
      repository: env.GITHUB_REPOSITORY,
      ref: "refs/heads/main",
      sha: env.DEPLOY_SHA,
      checkoutSha,
    },
    { token: env.GITHUB_TOKEN, fetchImpl: fetchCi },
  );
  // A rollback serves a version production already served, never the
  // checked-out commit, so staging evidence for that commit proves nothing:
  // the checkout only supplies the rollback scripts, and green main CI
  // vouches for them.
  if (rollback) return ci;
  if (!autoApprove && !jobsAttach) {
    // Reviewer mode: the approval replaces the automatic resolver, but a
    // staging pass approved early must still reach the 30-minute soak floor.
    await requireStagingSoakIfEvident(
      { repository: env.GITHUB_REPOSITORY, sha: ci.sha },
      { token: env.GITHUB_TOKEN, fetchImpl: fetchCi },
    );
    return ci;
  }
  const staging = await requireStagingEvidence(
    { repository: env.GITHUB_REPOSITORY, sha: ci.sha },
    { token: env.GITHUB_TOKEN, fetchImpl: fetchCi, allowManual: explicitSelection(env, ci.sha) },
  );
  return { ...ci, autoApprove, staging };
}

// Direct production dispatch runs this from the protected dispatcher checkout
// in both jobs, before the requested scripts are checked out or executed.
async function resolveManualRollbackScripts(env, fetchImpl = fetch) {
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true"
  ) {
    throw new Error("Manual production rollback requires workflow_dispatch on protected main");
  }
  if (!/^[0-9a-f]{40}$/.test(env.DEPLOY_SHA ?? "")) {
    throw new Error("Manual production rollback ref must be a full lowercase 40-hex SHA");
  }
  if (currentCheckoutSha() !== env.GITHUB_SHA) {
    throw new Error("Manual production rollback requires the exact dispatcher checkout");
  }
  assertRollbackVersionId(env.ROLLBACK_VERSION_ID);
  assertRollbackVersionId(env.EXPECTED_CURRENT_VERSION_ID, "expected_current_version_id");
  if (env.ROLLBACK_VERSION_ID === env.EXPECTED_CURRENT_VERSION_ID) {
    throw new Error("Rollback version_id and expected_current_version_id must differ");
  }
  return checkProductionGate(env, fetchImpl, { rollback: true, beforeScriptsCheckout: true });
}

// Rollback gate (formerly for rollback-production.yml), per environment. Production
// keeps the enable flag, main-only request, Environment protection and
// green exact-SHA CI of the checked-out scripts; staging keeps the main-only
// request and green CI. Neither checks a hold or staging evidence.
export async function checkRollbackGate(env, fetchImpl = fetch, options = {}) {
  const environment = env.ROLLBACK_ENVIRONMENT;
  if (environment === "production") {
    return checkProductionGate(env, fetchImpl, { ...options, rollback: true });
  }
  if (environment !== "staging") {
    throw new Error("ROLLBACK_ENVIRONMENT must be production or staging");
  }
  if (
    !AUTOMATIC_PROMOTION_EVENTS.has(env.GITHUB_EVENT_NAME) ||
    env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new Error(
      "Staging rollback requires workflow_dispatch, workflow_run or schedule on main",
    );
  }
  if (!/^[0-9a-f]{40}$/.test(env.DEPLOY_SHA ?? "")) {
    throw new Error("DEPLOY_SHA must be a full 40-hex commit (the checked-out rollback scripts)");
  }
  if (!env.GITHUB_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) {
    throw new Error("Staging rollback CI evidence cannot be verified");
  }
  const checkoutSha = options.checkoutSha ?? currentCheckoutSha();
  return requireSuccessfulCi(
    {
      eventName: "workflow_dispatch",
      event: { repository: { full_name: env.GITHUB_REPOSITORY } },
      repository: env.GITHUB_REPOSITORY,
      ref: "refs/heads/main",
      sha: env.DEPLOY_SHA,
      checkoutSha,
    },
    { token: env.GITHUB_TOKEN, fetchImpl },
  );
}

// The single flag reference for this tool: --help prints it to stdout,
// unknown dash-flags print it to stderr with exit 2 instead of running the
// gate. A bare invocation (or a non-flag positional, as before) runs the
// full gate.
export const PRODUCTION_DEPLOY_GATE_USAGE =
  "Usage: node ci/production-deploy-gate.mjs [--credentials | --version-id | --rollback | --manual-rollback | --staging-soak | --fetch-passive-ledgers <dir> | --regression | --already-live | --check-ancestry | --check-migrations | --ordinary-renderer | --kit-candidate | --help]\nWith no flag, runs the full production gate.";

async function runCli() {
  try {
    if (process.argv[2] === "--help") {
      // Safe discovery: usage to stdout, exit 0, zero side effects — no gate
      // run, no GITHUB_OUTPUT write.
      console.log(PRODUCTION_DEPLOY_GATE_USAGE);
    } else if (process.argv[2] === "--credentials") {
      assertProductionCredentials(process.env);
      console.log("Production-only Cloudflare credentials are present");
    } else if (process.argv[2] === "--version-id") {
      assertRollbackVersionId(process.env.ROLLBACK_VERSION_ID);
      console.log("Rollback version_id is a valid Worker Version ID");
    } else if (process.argv[2] === "--manual-rollback") {
      const evidence = await resolveManualRollbackScripts(process.env);
      appendFileSync(process.env.GITHUB_OUTPUT, `sha=${evidence.sha}\n`);
      console.log(
        `Manual production rollback scripts ${evidence.sha} passed ancestry and CI: run ${evidence.runId}, attempt ${evidence.runAttempt}`,
      );
    } else if (process.argv[2] === "--rollback") {
      const evidence = await checkRollbackGate(process.env);
      console.log(
        `${process.env.ROLLBACK_ENVIRONMENT} rollback request and exact-SHA CI checks passed: scripts ${evidence.sha}, full CI run ${evidence.runId}, attempt ${evidence.runAttempt}`,
      );
    } else if (process.argv[2] === "--staging-soak") {
      const receipt = await verifyAllocationSoak(process.env);
      const { sample, workerVersion: serving } = receipt;
      const path = join(process.env.RUNNER_TEMP, "staging-soak.json");
      writeFileSync(path, `${JSON.stringify(receipt)}\n`, { flag: "wx" });
      console.log(
        `Staging allocation ${receipt.allocationId}, Worker ${serving}, E2E run ${receipt.e2e.runId}: ${sample.errors} errors over ${sample.requests} requests`,
      );
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `requests=${sample.requests}\nerrors=${sample.errors}\ne2e_run_id=${receipt.e2e.runId}\nsoak_attempt=${process.env.GITHUB_RUN_ATTEMPT}\n`,
        );
      }
    } else if (process.argv[2] === "--fetch-passive-ledgers") {
      const dir = process.argv[3];
      if (!dir) throw new Error("--fetch-passive-ledgers needs a target directory");
      const result = await fetchPassiveLedgers({
        repository: process.env.GITHUB_REPOSITORY,
        sha: (process.env.DEPLOY_SHA ?? "").trim(),
        token: process.env.GITHUB_TOKEN,
        dir,
        expectedRunId: Number(process.env.STAGING_E2E_RUN_ID),
      });
      console.log(
        `Fetched the candidate's staging passive ledgers from e2e-staging run ${result.runId} (artifact ${result.artifactId})`,
      );
    } else if (process.argv[2] === "--regression") {
      const result = await checkRegression(process.env);
      console.log(
        `No regression against production: ${result.passedOnProduction}/${result.checks} checks pass on production and all pass on the candidate; staging error rate ${result.stagingRate.toFixed(4)} over ${result.staging.requests} requests (${result.verdict}), limit ${result.limit.toFixed(4)} from production ${result.productionRate.toFixed(4)} over ${result.production.requests}`,
      );
    } else if (process.argv[2] === "--already-live") {
      // Clean skip when production already serves the target: exits 0 in
      // both cases and reports via GITHUB_OUTPUT so the workflow can skip
      // the deploy without going red. An unreadable /up never counts as
      // live; --check-ancestry then refuses every default selection.
      const deploySha = (process.env.DEPLOY_SHA ?? "").replace(/\s+/g, "").toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(deploySha)) {
        throw new Error("DEPLOY_SHA must be a full 40-hex commit (resolved by the preflight job)");
      }
      const origin =
        (process.env.PRODUCTION_ORIGIN ?? PRODUCTION_ORIGIN).trim() || PRODUCTION_ORIGIN;
      let live = null;
      for (let attempt = 0; attempt < 3 && !live; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
        live = await readLiveProductionCommit({ origin });
      }
      const already = isAlreadyLive(deploySha, live);
      console.log(
        already
          ? `Production already serves ${deploySha}; skipping deploy`
          : live
            ? `Production serves ${live}, promoting ${deploySha}`
            : "Production live commit unreadable; proceeding to promotion gates",
      );
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `already_live=${already ? "true" : "false"}\nlive_sha=${live ?? ""}\n`,
        );
      }
    } else if (process.argv[2] === "--check-ancestry") {
      const result = await checkPromotionAncestry(process.env);
      console.log(
        result === "explicit"
          ? "Explicit dispatch SHA selected; existing recovery authorization and promotion gates still required"
          : `Default promotion ancestry: ${result}`,
      );
    } else if (process.argv[2] === "--check-migrations") {
      // Pending-migration stop until the least-privilege migrator lands.
      // This step runs from the tip checkout (before the target re-checkout
      // in the production release), so an older target can never shadow it
      // with a script that lacks this flag. When the target journal has
      // entries the live Worker's journal lacks, the live production ledger
      // (/up migration_ledger) decides by set inclusion: a ledger holding
      // every target web entry clears automatic promotion without any manual
      // dispatch, because db-migrate.yml applied the
      // entries out of band. Otherwise automatic promotion stops here, and
      // manual dispatch stops unless the operator confirms the migrations
      // were applied out of band with migrations_applied=true. The
      // confirmation travels in the workflow inputs and is repeated in the
      // log line below, so the continuation stays audited. A ledger that
      // cannot be read fails closed with a ledger reason. Unknown live
      // (unreadable /up) cannot prove pending: the read is retried, then
      // automatic runs halt for a later retry while manual dispatch requires
      // the same audited confirmation.
      const deploySha = (process.env.DEPLOY_SHA ?? "").replace(/\s+/g, "").toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(deploySha)) {
        throw new Error("DEPLOY_SHA must be a full 40-hex commit (resolved by the preflight job)");
      }
      const eventName = process.env.GITHUB_EVENT_NAME ?? "";
      const automatic = eventName === "workflow_run" || eventName === "schedule";
      const origin =
        (process.env.PRODUCTION_ORIGIN ?? PRODUCTION_ORIGIN).trim() || PRODUCTION_ORIGIN;
      let liveSha = (process.env.LIVE_SHA ?? "").replace(/\s+/g, "").toLowerCase() || null;
      if (!liveSha) {
        for (let attempt = 0; attempt < 3 && !liveSha; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
          liveSha = await readLiveProductionCommit({ origin });
        }
      }
      if (!liveSha) {
        if (automatic) {
          throw new Error(
            "Live production commit unknown after 3 /up reads; halting automatic promotion for a later retry",
          );
        }
        if (
          eventName !== "workflow_dispatch" ||
          (process.env.MIGRATIONS_APPLIED ?? "") !== "true"
        ) {
          throw new Error(
            `Live production commit unknown after 3 /up reads; restore the live commit read or confirm db-migrate.yml applied the target's migrations, then re-run the stable release (release.yml) for ${deploySha}; to continue without ledger proof, run scripts/deploy.sh with migrations_applied=true (MIGRATIONS_APPLIED=true)`,
          );
        }
        console.log(
          `Manual continuation with live production commit unknown after 3 /up reads: db-migrate.yml must have applied the target's migrations already — proceeding on operator confirmation (migrations_applied=true) for ${deploySha} vs live unknown`,
        );
      } else {
        const { target, live } = await productionJournalEntries({
          repository: process.env.GITHUB_REPOSITORY,
          targetSha: deploySha,
          liveSha,
          token: process.env.GITHUB_TOKEN,
        });
        const pending = pendingMigrationTags(
          target.map((entry) => entry.tag),
          live.map((entry) => entry.tag),
        );
        if (pending.length) {
          if (!automatic && (process.env.MIGRATIONS_APPLIED ?? "") === "true") {
            console.log(
              `Manual continuation with ${pending.length} pending production migration(s) (${pending.join(", ")}): db-migrate.yml must have applied them already — proceeding on operator confirmation (migrations_applied=true) for ${deploySha} vs live ${liveSha}`,
            );
          } else {
            // The live Worker's journal lags the target: ask the live ledger
            // whether production was already migrated out of band. Equal
            // journals and manual confirmations never reach this read.
            let applied;
            try {
              applied = await readLiveProductionLedger({ origin });
            } catch (error) {
              if (automatic) {
                throw new Error(
                  `Target has ${pending.length} production migration(s) production lacks (${pending.join(", ")}); the production ledger read failed (${error.message}), so this promotion stops here — automatic production migration is blocked until the least-privilege migrator lands`,
                );
              }
              throw new Error(
                `Target has ${pending.length} production migration(s) production lacks (${pending.join(", ")}); the production ledger read failed (${error.message}) — run db-migrate.yml first, then re-run the stable release (release.yml) for ${deploySha}; to continue without ledger proof, run scripts/deploy.sh with migrations_applied=true (MIGRATIONS_APPLIED=true)`,
              );
            }
            if (targetWebEndUnknown(target)) {
              if (automatic) {
                throw new Error(
                  `Target has ${pending.length} production migration(s) production lacks (${pending.join(", ")}); a target web entry lacks a usable timestamp, so the production ledger cannot prove it applied — automatic production migration is blocked until the least-privilege migrator lands`,
                );
              }
              throw new Error(
                `Target has ${pending.length} production migration(s) production lacks (${pending.join(", ")}); a target web entry lacks a usable timestamp, so the production ledger cannot prove it applied — run db-migrate.yml first, then re-run the stable release (release.yml) for ${deploySha}; to continue without ledger proof, run scripts/deploy.sh with migrations_applied=true (MIGRATIONS_APPLIED=true)`,
              );
            }
            const ledgerPending = pendingLedgerTags(target, applied);
            if (ledgerPending.length) {
              if (automatic) {
                throw new Error(
                  `Target has ${ledgerPending.length} production migration(s) the production ledger lacks (${ledgerPending.join(", ")}); automatic production migration is blocked until the least-privilege migrator lands, so this promotion stops here`,
                );
              }
              throw new Error(
                `Target has ${ledgerPending.length} production migration(s) the production ledger lacks (${ledgerPending.join(", ")}); run db-migrate.yml first, then re-run the stable release (release.yml) for ${deploySha}; to continue without ledger proof, run scripts/deploy.sh with migrations_applied=true (MIGRATIONS_APPLIED=true) — automatic production migration is blocked until the least-privilege migrator lands`,
              );
            }
            const proven = targetWebEntries(target).length;
            console.log(
              `Production ledger holds all ${proven} target web migration(s) (applied set of ${applied.length}); clearing ${automatic ? "automatic" : "manual"} promotion for ${deploySha} vs live ${liveSha}`,
            );
          }
        } else {
          console.log(`No pending production migrations (${deploySha} vs live ${liveSha})`);
        }
      }
    } else if (process.argv[2] === "--ordinary-renderer") {
      await assertOrdinaryProductionRenderer();
      console.log("Production homepage passed the ordinary Hono renderer check");
    } else if (process.argv[2] === "--kit-candidate") {
      // Validate the working-directory checkout, even when the script lives
      // in a separate tree.
      assertKitProductionCandidate(
        readFileSync("wrangler.jsonc", "utf8"),
        readFileSync("web/wrangler.production.jsonc", "utf8"),
        resolve("."),
      );
      console.log("Inert Kit production candidate config matches root env.production");
    } else if (typeof process.argv[2] === "string" && process.argv[2].startsWith("-")) {
      // A mistyped flag must never run the full gate: refuse as a usage
      // error (exit 2) with the usage line, not a gate failure.
      console.error(PRODUCTION_DEPLOY_GATE_USAGE);
      process.exitCode = 2;
    } else {
      const evidence = await checkProductionGate(process.env);
      assertProductionTarget(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
      const approval = evidence.autoApprove
        ? `automated approval (staging ${evidence.staging.map((e) => `${e.workflow} run ${e.runId}`).join(", ")})`
        : "review protection";
      console.log(
        `Production dispatch, enable flag, ${approval}, target and exact-SHA CI checks passed: ${evidence.sha}, full CI run ${evidence.runId}, attempt ${evidence.runAttempt}`,
      );
    }
  } catch (error) {
    // Do not print request/response bodies or credentials on a failed API call.
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void runCli();
