import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

// job.status is read when the upload step starts, so an upload that runs before a later failing
// step of the same job keeps one day. Evidence of the failing step itself is uploaded after it.
// Artifact storage is billed per GB-hour. A passing run keeps an artifact for one day;
// a failing or cancelled run keeps it for the retention the evidence needs.
const SUCCESS_AWARE = /^\$\{\{ job\.status == 'success' && 1 \|\| (7|14) \}\}$/;

// Uploads that must outlive a passing run. Key: "<workflow>:<artifact name prefix>".
const RETAINED_ON_SUCCESS = {
  "ci.yml:coverage-vitest-": "coverage job downloads the shards; 30 days matches rerun eligibility",
  "ci.yml:node22-vitest-": "Node 22 job downloads the shards; 30 days matches rerun eligibility",
  "ci.yml:worker-main-graph-": "release bundle graph read by later jobs and by reruns",
  "ci.yml:worker-bundle-build-": "release bundle read by later jobs and by reruns",
  "ci.yml:kit-event-read-benchmark":
    "performance receipt uploaded only after a passing benchmark; docs/kit-parity-gates.md",
  "ci.yml:lighthouse-":
    "the 48-hour production watch reads the lighthouse artifact up to 72 hours after a pass",
  "ci.yml:kit-lifeline-":
    "ci-ok admission downloads it by artifact id; default retention, tracked separately",
  "client-budget-ratchet.yml:client-measurement": "publish job downloads it with download-artifact",
  "deploy-production.yml:staging-soak-": "soak proof kept for the release record",
  "deploy-production.yml:worker-bundle-production": "release bundles kept for rollback",
  "deploy-production.yml:production-promotion-":
    "promotion proof read by ci/release-promotion-proof.cjs",
  "e2e-staging.yml:e2e-staging-ledger-": "staging soak receipt and the production gate download it",
  "e2e-staging.yml:staging-passive-ledger-":
    "production gate reads the passive ledger of the exact candidate",
  "gradual-promote-proof.yml:gradual-promote-proof-": "gradual promotion proof is release evidence",
  "mailflare-release.yml:mailflare-":
    "the release job downloads the build and the rehearsal-qualified archive",
  "staging-catalog-preflight.yml:staging-catalog-preflight":
    "manual catalog preflight report kept for the release decision",
  "staging-soak-receipt.yml:staging-soak-receipt-":
    "soak receipt is an input of the production gate",
  "xfs-qualification.yml:kit-cutover-":
    "cutover packet and proof are downloaded by the production deploy",
};

// Converted by the follow-up change that stays within the PR file limit; remove with it.
const PENDING_FILES = new Set([
  "featured-offline-proof.yml",
  "state-glyph-evidence.yml",
  "admin-stale-save-proof.yml",
  "admin-stale-save-ubuntu24-proof.yml",
  "backup-restore-proof.yml",
  "discovery-title-evidence.yml",
  "event-share-evidence.yml",
  "explore-staging.yml",
  "kit-css-diagnostic.yml",
  "kit-day-group-browser.yml",
  "kit-event-newline-proof.yml",
  "kit-footer-browser.yml",
  "kit-home-evidence.yml",
  "kit-tag-evidence.yml",
  "kit-text-links-browser.yml",
  "mutation-sessions-join.yml",
  "watch-guest-journeys.yml",
  "watch-lighthouse.yml",
  "web-quality-origin.yml",
  "zap-staging.yml",
]);

const dir = new URL("../.github/workflows/", import.meta.url);
const uploads = [];
for (const file of readdirSync(dir).filter(
  (name) => /\.ya?ml$/.test(name) && !PENDING_FILES.has(name),
)) {
  const workflow = parse(readFileSync(new URL(file, dir), "utf8"));
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith("actions/upload-artifact@")) continue;
      uploads.push({ file, jobId, step, name: String(step.with?.name ?? "") });
    }
  }
}

const condition = (step) =>
  String(step.if ?? "")
    .replace(/^\$\{\{|\}\}$/g, "")
    .trim();
const failureOnly = (step) =>
  /^failure\(\)/.test(condition(step)) &&
  !/always\(\)|cancelled\(\)|success\(\)|\|\|/.test(condition(step));
const retained = ({ file, name }) =>
  Object.keys(RETAINED_ON_SUCCESS).some((key) => {
    const [workflow, prefix] = key.split(":");
    return workflow === file && name.startsWith(prefix);
  });

test("the scan finds the upload steps", () => {
  assert.ok(uploads.length > 60, `found only ${uploads.length} upload steps`);
});

test("every upload keeps passing runs to one day unless it is listed with a reason", () => {
  const offenders = [];
  for (const upload of uploads) {
    const days = upload.step.with?.["retention-days"];
    const ok =
      (days === 1 && !/always\(\)|failure\(\)|cancelled\(\)/.test(condition(upload.step))) ||
      (typeof days === "string" && SUCCESS_AWARE.test(days)) ||
      failureOnly(upload.step) ||
      retained(upload);
    if (!ok) offenders.push(`${upload.file} ${upload.jobId} ${upload.name}: ${days ?? "default"}`);
  }
  assert.deepEqual(offenders, [], "use retention-days: ${{ job.status == 'success' && 1 || 14 }}");
});

test("failing runs keep the artifact at least 7 days", () => {
  for (const upload of uploads) {
    const days = String(upload.step.with?.["retention-days"] ?? "");
    const match = SUCCESS_AWARE.exec(days);
    if (match) assert.ok(Number(match[1]) >= 7, `${upload.file} ${upload.name}`);
  }
});

test("every retained-on-success entry still matches an upload", () => {
  for (const key of Object.keys(RETAINED_ON_SUCCESS)) {
    const [workflow, prefix] = key.split(":");
    assert.ok(
      uploads.some(({ file, name }) => file === workflow && name.startsWith(prefix)),
      `${key} matches no upload; remove the stale entry`,
    );
  }
});

test("a downloaded artifact is never short-lived", () => {
  for (const upload of uploads) {
    const days = String(upload.step.with?.["retention-days"] ?? "");
    if (!SUCCESS_AWARE.test(days)) continue;
    assert.ok(!retained(upload), `${upload.file} ${upload.name} is both converted and retained`);
  }
});

test("every pending file still exists and still needs conversion", () => {
  for (const file of PENDING_FILES) {
    const source = readFileSync(new URL(file, dir), "utf8");
    assert.match(
      source,
      /retention-days: (7|14)\b/,
      `${file} is converted; remove it from PENDING_FILES`,
    );
  }
});

test("download-artifact readers only name retained artifacts", () => {
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = parse(readFileSync(new URL(file, dir), "utf8"));
    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/download-artifact@")) continue;
        const wanted = String(step.with?.name ?? step.with?.pattern ?? "").replace(/\*.*$/, "");
        const prefix = wanted.split("$")[0];
        assert.ok(prefix, `${file} downloads an unscoped or templated artifact; name a prefix`);
        const producers = uploads.filter((u) => u.name.startsWith(prefix));
        for (const producer of producers) {
          const days = String(producer.step.with?.["retention-days"] ?? "");
          assert.ok(
            !SUCCESS_AWARE.test(days),
            `${file} downloads ${producer.name}, converted to 1 day`,
          );
        }
      }
    }
  }
});

test("composite actions do not upload artifacts", () => {
  const actions = new URL("../.github/actions/", import.meta.url);
  const stack = [actions];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = new URL(entry.name + (entry.isDirectory() ? "/" : ""), current);
      if (entry.isDirectory()) stack.push(next);
      else if (/\.ya?ml$/.test(entry.name))
        assert.doesNotMatch(readFileSync(next, "utf8"), /actions\/upload-artifact@/, entry.name);
    }
  }
});

test("retained uploads never drop to one day or to the success-aware form", () => {
  for (const upload of uploads.filter(retained)) {
    const days = upload.step.with?.["retention-days"];
    assert.ok(
      days === undefined || (typeof days === "number" && days > 1),
      `${upload.file} ${upload.name} is retained on success but sets ${days}`,
    );
  }
});

test("gh run download readers only name retained artifacts", () => {
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
    const source = readFileSync(new URL(file, dir), "utf8");
    for (const match of source.matchAll(/gh run download[^\n]*?(?:--name|-n)\s+"?([\w.-]+)/g)) {
      const producers = uploads.filter((u) => u.name.startsWith(match[1]));
      assert.ok(producers.length > 0, `${file} downloads ${match[1]}, which no workflow uploads`);
      for (const producer of producers)
        assert.ok(retained(producer), `${file} downloads ${producer.name}`);
    }
  }
});
