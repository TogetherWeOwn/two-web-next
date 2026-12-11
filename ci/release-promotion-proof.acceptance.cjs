"use strict";

// Independent acceptance contract: a main ancestor is not promotion proof.
// Run: node --test ci/release-promotion-proof.acceptance.cjs
// RELEASE_REQUEST selects an alternate request builder without editing these tests.
//
// Fixture protocol for the smallest post-smoke receipt option in the spec:
// PROMOTION_RUN_ID / PROMOTION_RUN_ATTEMPT are untrusted selector hints. Read
// GitHub's repository/workflow/run/attempt/jobs/artifact metadata before trusting
// promotion.json in production-promotion-<sha>-<run>-<attempt>. Its schema-1 fields
// are illustrated in release-promotion-proof.fixture.cjs. The producing run may
// be globally failed because publication failed, or still running its release
// job. The producing deploy job and identity-aware post-smoke must be successful.
// A receipt alone, a caller boolean, or the workflow's overall conclusion is
// insufficient. Equivalent verifiable evidence can be coordinated with the
// test author; do not weaken assertions or edit acceptance-owned files to pass.
//
// Expected breaks: removing exact-SHA/producer/attempt/smoke checks emits a
// release request in a refusal case; refusing all repairs breaks the healthy
// controls; requiring overall workflow success breaks failed-publication
// recovery. Every refusal checks that no request is emitted and no tag moved.
// Tagging, Release repair, Latest and dry run belong to the shared CalVer
// releaser (TogetherWeOwn/.github actions/calver), which has its own offline
// acceptance suite and re-reads this evidence from GitHub before any write.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  fixture,
  REPO,
  RUN,
  ATTEMPT,
  artifactName,
} = require("./release-promotion-proof.fixture.cjs");

function published(result, sha, { attempt = ATTEMPT, artifactId = 800 } = {}) {
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.request, `expected a release request: ${result.output}`);
  const { phase, input } = result.request;
  assert.equal(phase, "plan");
  assert.equal(input.sha, sha, "the request targets the exact promoted commit");
  assert.equal(input.channel, "stable");
  assert.equal(input.policy, "production-promotion");
  assert.equal(input.operation, `production-${RUN}-${attempt}`);
  assert.deepEqual(input.evidence, {
    runId: RUN,
    attempt,
    workflow: ".github/workflows/deploy-production.yml",
    jobs: ["deploy-production"],
    artifactId,
    artifactName: artifactName(sha, attempt),
    artifactDigest: result.archiveDigests[artifactId],
  });
}

function refused(f, result, before) {
  // Check side effects first: a failed unknown provider call is not an adequate
  // refusal if the script has already handed the releaser a request.
  assert.equal(result.request, null, `untrusted proof produced a request: ${result.output}`);
  assert.equal(f.git("show-ref", "--tags"), before, "refusal leaves every tag unchanged");
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  assert.notEqual(result.status, 0, "untrusted or inconclusive provenance must fail closed");
  assert.doesNotMatch(
    result.stderr,
    /fixture: unexpected|acceptance forbids network/,
    "refusal must come from validation, not an unsupported fixture operation",
  );
}

test("promotion proof requires complete listings with exact identities", async (t) => {
  const firstUnsafeId = "9007199254740992";
  const listings = [
    ["workflow_runs", "runs", false, { event: "push" }],
    ["jobs", "jobs", true, { name: "unrelated job" }],
    ["artifacts (selected run)", "artifacts", true, { name: "unrelated artifact" }],
    ["artifacts (discovery)", "artifacts", false, { name: "unrelated artifact" }],
  ];
  for (const [name, key, hints, fields] of listings) {
    const listing = key === "runs" ? "workflow_runs" : key;
    for (const identity of ["missing", "duplicate", "out-of-range"]) {
      await t.test(`${name}: ${identity} row ID`, (t) => {
        const f = fixture(t);
        const rows = f.state[key];
        const row = { ...rows[0], ...fields };
        const before = f.git("show-ref", "--tags");
        if (identity === "missing") delete row.id;
        if (identity === "duplicate") row.id = String(row.id);
        if (identity === "out-of-range") row.id = firstUnsafeId;
        rows.push(row);

        const result = f.run({ hints });
        refused(f, result, before);
        assert.ok(
          result.stderr.includes(`missing, invalid or duplicate IDs in ${listing} listing`),
          result.stderr,
        );
        assert.ok(result.calls.every((args) => !args.some((arg) => arg.endsWith("/zip"))));
        if (!hints) {
          assert.ok(result.calls.every((args) => !args.some((arg) => arg.includes("/attempts/"))));
        }
      });
    }
  }

  await t.test("distinct rows and the largest safe decimal ID preserve the request", (t) => {
    const f = fixture(t);
    f.state.runs[0].id = String(RUN);
    f.state.runs[0].run_attempt = String(ATTEMPT);
    f.state.runs.push({ ...f.state.runs[0], id: RUN + 1, event: "push" });
    f.state.jobs[0].id = String(Number.MAX_SAFE_INTEGER);
    f.state.artifacts.push({ ...f.state.artifacts[0], id: 801, name: "unrelated artifact" });
    published(f.run(), f.sha);
    published(f.run({ hints: false }), f.sha);
  });

  await t.test("out-of-range run and attempt selectors stop before looking up evidence", (t) => {
    const f = fixture(t);
    const before = f.git("show-ref", "--tags");
    for (const selector of ["PROMOTION_RUN_ID", "PROMOTION_RUN_ATTEMPT"]) {
      const result = f.run({ extraEnv: { [selector]: firstUnsafeId } });
      refused(f, result, before);
      assert.match(result.stderr, /both run and attempt selectors must be positive decimal IDs/);
      assert.equal(result.calls.length, 1, "only the workflow identity was read");
    }
  });
});

const denials = [
  [
    "never-promoted main tip",
    (f) => {
      f.state.runs = [];
      f.state.jobs = [];
      f.state.artifacts = [];
    },
  ],
  [
    "unhinted manual repair has no unchecked fallback",
    (f) => {
      f.state.runs = [];
      f.state.jobs = [];
      f.state.artifacts = [];
    },
    { hints: false },
  ],
  [
    "proof for previously promoted A cannot publish newer main B",
    (f) => {
      f.state.receipt.sha = f.historical;
      f.state.runs[0].head_sha = f.historical;
      f.state.artifacts[0].workflow_run.head_sha = f.historical;
    },
  ],
  [
    "missing invocation context is not permission to publish",
    (f) => {
      f.state.runs = [];
      f.state.jobs = [];
      f.state.artifacts = [];
    },
    { hints: false, extraEnv: { GITHUB_EVENT_NAME: "", GITHUB_WORKFLOW_REF: "" } },
  ],
  [
    "caller-supplied success assertions are not proof",
    (f) => {
      f.state.runs = [];
      f.state.artifacts = [];
    },
    {
      extraEnv: {
        PROMOTION_VERIFIED: "true",
        PROMOTION_SUCCESS: "true",
        PROMOTED_VERSION_ID: "12345678-1234-4234-8234-123456789abc",
      },
    },
  ],
  [
    "receipt from another repository",
    (f) => {
      f.state.receipt.repository = "outsider/r";
    },
  ],
  [
    "run from another repository",
    (f) => {
      f.state.runs[0].repository.full_name = "outsider/r";
    },
  ],
  [
    "fork producing head",
    (f) => {
      f.state.runs[0].head_repository = { id: 200, full_name: "outsider/r" };
    },
  ],
  [
    "wrong producing workflow path despite matching display name",
    (f) => {
      f.state.runs[0].path = ".github/workflows/pretend-production.yml";
    },
  ],
  [
    "wrong workflow in receipt",
    (f) => {
      f.state.receipt.workflow = ".github/workflows/release.yml";
    },
  ],
  [
    "pull-request producer",
    (f) => {
      f.state.runs[0].event = "pull_request";
      f.state.runs[0].head_branch = "feature";
    },
  ],
  [
    "non-main workflow producer",
    (f) => {
      f.state.runs[0].head_branch = "unreviewed";
    },
  ],
  [
    "wrong producing run in receipt",
    (f) => {
      f.state.receipt.run_id = "699";
    },
  ],
  [
    "stale attempt receipt",
    (f) => {
      f.state.receipt.run_attempt = "1";
    },
  ],
  [
    "wrong attempt returned by provider",
    (f) => {
      f.state.runs[0].run_attempt = 1;
    },
  ],
  [
    "job from another attempt",
    (f) => {
      f.state.jobs[0].run_attempt = 1;
    },
  ],
  [
    "job from another producing run",
    (f) => {
      f.state.jobs[0].run_id = 699;
    },
  ],
  [
    "receipt claims success for another job",
    (f) => {
      f.state.receipt.job = "release";
    },
  ],
  [
    "successful unrelated job cannot stand in for production",
    (f) => {
      f.state.jobs[0].name = "lint";
    },
  ],
  [
    "artifact name selects a stale attempt",
    (f) => {
      f.state.artifacts[0].name = artifactName(f.sha).replace(/-2$/, "-1");
    },
  ],
  [
    "artifact metadata belongs to another repository",
    (f) => {
      f.state.artifacts[0].workflow_run.repository_id = 200;
    },
  ],
  [
    "failed deploy job despite successful-looking receipt",
    (f) => {
      f.state.jobs[0].conclusion = "failure";
    },
  ],
  [
    "promotion step failed even though job claims success",
    (f) => {
      f.state.jobs[0].steps[0].conclusion = "failure";
    },
  ],
  [
    "post-promotion smoke failed",
    (f) => {
      f.state.jobs[0].steps[1].conclusion = "failure";
    },
  ],
  [
    "post-promotion smoke skipped",
    (f) => {
      f.state.jobs[0].steps[1].conclusion = "skipped";
    },
  ],
  [
    "post-promotion smoke missing",
    (f) => {
      f.state.jobs[0].steps.splice(1, 1);
    },
  ],
  [
    "post-promotion smoke still running",
    (f) => {
      f.state.jobs[0].steps[1].status = "in_progress";
      f.state.jobs[0].steps[1].conclusion = null;
    },
  ],
  [
    "globally green workflow cannot substitute for missing deploy proof",
    (f) => {
      f.state.runs[0].conclusion = "success";
      f.state.jobs = f.state.jobs.slice(1);
    },
  ],
  [
    "artifact belongs to another run",
    (f) => {
      f.state.artifacts[0].workflow_run.id = 699;
    },
  ],
  [
    "expired artifact",
    (f) => {
      f.state.artifacts[0].expired = true;
    },
  ],
  [
    "missing artifact",
    (f) => {
      f.state.artifacts = [];
    },
  ],
  [
    "ambiguous duplicate artifact",
    (f) => {
      f.state.artifacts.push({ ...f.state.artifacts[0], id: 801 });
    },
  ],
  [
    "malformed receipt JSON",
    (f) => {
      f.state.receiptText = "{incomplete";
    },
  ],
  [
    "unsupported receipt schema",
    (f) => {
      f.state.receipt.schema = 99;
    },
  ],
  [
    "missing promoted version identity",
    (f) => {
      delete f.state.receipt.promoted_version_id;
    },
  ],
  [
    "malformed promoted version identity",
    (f) => {
      f.state.receipt.promoted_version_id = "unknown";
    },
  ],
  ...["unavailable", "forbidden", "malformed-api", "download"].map((mode) => [
    `${mode} evidence lookup`,
    (f) => {
      f.state.proofError = mode;
    },
  ]),
];

for (const [name, change, options] of denials) {
  test(`refuses new tag: ${name}`, (t) => {
    const f = fixture(t);
    change(f);
    const tags = f.git("show-ref", "--tags");
    refused(f, f.run(options), tags);
  });
}

// Transport retries: only the read-only GitHub transport may retry, only for
// HTTP 429, 5xx or a timeout, at most twice. The proof itself is not weakened.
const ZIP = "artifacts/800/zip";
const attemptsAt = (result, part) =>
  result.calls.filter((args) => args.some((arg) => arg.includes(part))).length;

for (const status of [429, 500, 504]) {
  test(`retries HTTP ${status} once and publishes the same request`, (t) => {
    const f = fixture(t);
    f.state.flaky = { status, times: 1, match: ZIP };
    const result = f.run();
    published(result, f.sha);
    assert.equal(attemptsAt(result, ZIP), 2, "one failure and one retry");
  });
}

test("retries a timeout that names no HTTP status", (t) => {
  const f = fixture(t);
  f.state.flaky = {
    times: 1,
    match: "workflows/deploy-production.yml",
    message:
      'gh: Get "https://api.github.com/x": net/http: request canceled (Client.Timeout exceeded)',
  };
  const result = f.run();
  published(result, f.sha);
  assert.equal(attemptsAt(result, "workflows/deploy-production.yml"), 2);
});

test("HTTP 502 once on every evidence read still publishes the exact request", (t) => {
  const f = fixture(t);
  f.state.flaky = { status: 502, times: 1 };
  const result = f.run();
  published(result, f.sha);
  const calls = new Map();
  for (const args of result.calls) {
    const route = args.find((arg) => arg.startsWith("repos/"));
    calls.set(route, (calls.get(route) || 0) + 1);
  }
  assert.ok(calls.size >= 5, "workflow, run, jobs, artifacts and archive were all read");
  for (const [route, count] of calls) assert.equal(count, 2, `${route}: one failure, one retry`);
});

test("two transient failures are the most a read will retry", (t) => {
  const f = fixture(t);
  f.state.flaky = { status: 503, times: 2, match: ZIP };
  const result = f.run();
  published(result, f.sha);
  assert.equal(attemptsAt(result, ZIP), 3);
});

test("a persistent HTTP 502 is refused after exactly two retries", (t) => {
  const f = fixture(t);
  f.state.flaky = { status: 502, times: 1000 };
  const tags = f.git("show-ref", "--tags");
  const result = f.run();
  refused(f, result, tags);
  assert.match(
    result.stderr,
    /production promotion proof unreadable: gh failed \(HTTP 502\); not publishing/,
  );
  assert.equal(result.calls.length, 3, "one attempt and two retries, then fail closed");
  assert.ok(result.calls.every((args) => !args.some((arg) => arg.endsWith("/zip"))));
});

test("a persistent unavailable archive download is refused after exactly two retries", (t) => {
  const f = fixture(t);
  f.state.proofError = "download";
  const result = f.run();
  refused(f, result, f.git("show-ref", "--tags"));
  assert.match(result.stderr, /gh failed \(HTTP 503\); not publishing/);
  assert.equal(attemptsAt(result, ZIP), 3);
});

for (const [status, text] of [
  [400, "Bad Request"],
  [401, "Bad credentials"],
  [403, "Resource not accessible by integration"],
  [404, "Not Found"],
  [422, "Unprocessable Entity"],
  [403, "request timed out"],
]) {
  test(`never retries HTTP ${status} (${text})`, (t) => {
    const f = fixture(t);
    // A retry would succeed here, so a refusal proves the failure was terminal.
    f.state.flaky = { times: 1, message: `gh: ${text} (HTTP ${status})` };
    const result = f.run();
    refused(f, result, f.git("show-ref", "--tags"));
    assert.match(result.stderr, new RegExp(`gh failed \\(HTTP ${status}\\); not publishing`));
    assert.equal(result.calls.length, 1, "no second attempt");
  });
}

test("malformed API JSON is terminal and never retried", (t) => {
  const f = fixture(t);
  f.state.proofError = "malformed-api";
  const result = f.run();
  refused(f, result, f.git("show-ref", "--tags"));
  assert.match(result.stderr, /malformed API response/);
  assert.equal(result.calls.length, 1);
});

test("a transient failure does not bypass the archive digest check", (t) => {
  const f = fixture(t);
  f.state.flaky = { status: 502, times: 1, match: ZIP };
  const result = f.run({ artifactDigest: `sha256:${"0".repeat(64)}` });
  refused(f, result, f.git("show-ref", "--tags"));
  assert.match(result.stderr, /artifact archive digest mismatch/);
  assert.equal(attemptsAt(result, ZIP), 2, "the archive was read once more, then refused");
});

test("a transient failure does not bypass receipt validation", (t) => {
  const f = fixture(t);
  f.state.flaky = { status: 502, times: 1, match: ZIP };
  f.state.receipt.sha = "f".repeat(40);
  const result = f.run();
  refused(f, result, f.git("show-ref", "--tags"));
  assert.match(result.stderr, /receipt does not bind the selected SHA/);
  assert.equal(attemptsAt(result, ZIP), 2, "the archive was read once more, then refused");
});

test("only a named 429, 5xx or a timeout is transient", () => {
  const { transient } = require("./release-promotion-proof.cjs");
  const t = (error, stderr = "", status) => transient(error, stderr, status);
  // The 15 s per-call cap surfaces as ETIMEDOUT with no stderr.
  assert.equal(t({ code: "ETIMEDOUT" }), true);
  assert.equal(t({}, "gh: i/o timeout"), true);
  assert.equal(t({}, "x", "429"), true);
  assert.equal(t({}, "x", "503"), true);
  // A named status decides, whatever else the error says.
  assert.equal(t({ code: "ETIMEDOUT" }, "x", "404"), false);
  assert.equal(t({}, "request timed out", "403"), false);
  // Oversized output and unknown failures are terminal.
  assert.equal(t({ code: "ENOBUFS" }), false);
  assert.equal(t({ status: 1 }, "gh: boom"), false);
});

test("the last HTTP status in stderr decides whether to retry", (t) => {
  const f = fixture(t);
  f.state.flaky = { times: 1, message: "gh: upstream reported HTTP 503 (HTTP 404)" };
  const result = f.run();
  refused(f, result, f.git("show-ref", "--tags"));
  assert.match(result.stderr, /gh failed \(HTTP 404\); not publishing/);
  assert.equal(result.calls.length, 1, "a 404 is never retried");
});

test("a failing git ancestry check in the proof is terminal and never retried", (t) => {
  const f = fixture(t);
  const tags = f.git("show-ref", "--tags");
  const log = path.join(f.root, "git-calls");
  // The request builder's own ancestry check runs first and passes; the
  // proof's check is the second call and fails with retryable-looking text.
  fs.writeFileSync(
    path.join(f.root, "bin", "git"),
    `#!/bin/sh\necho call >> "${log}"\n[ "$(wc -l < "${log}")" -le 1 ] && exit 0\necho "fatal: timed out (HTTP 503)" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  const result = f.run();
  refused(f, result, tags);
  assert.match(result.stderr, /git failed \(HTTP 503\); not publishing/);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 2, "no third git call");
});

test("discovers trusted evidence without requiring a caller assertion", (t) => {
  const f = fixture(t);
  const result = f.run({ hints: false });
  published(result, f.sha);
  const prior = result.calls.map((argv) => argv.join(" ")).join("\n");
  assert.match(prior, /actions\/.*runs/, "provider run identity is checked before the request");
  assert.match(prior, /jobs/, "successful promotion and smoke are checked before the request");
  assert.match(prior, /artifacts/, "receipt producer metadata is checked before the request");
});

test("successful promotion permits repair when downstream publication made the workflow red", (t) => {
  const f = fixture(t);
  assert.equal(f.state.runs[0].conclusion, "failure");
  published(f.run(), f.sha);
});

test("globally successful production run with valid proof also permits repair", (t) => {
  const f = fixture(t);
  f.state.runs[0].conclusion = "success";
  f.state.jobs[1].conclusion = "success";
  published(f.run(), f.sha);
});

test("ordinary workflow-call publication works while its producing workflow is still running", (t) => {
  const f = fixture(t);
  f.state.runs[0].status = "in_progress";
  f.state.runs[0].conclusion = null;
  published(f.run({ workflowCall: true }), f.sha);
});

test("CalVer plans keep the original repair identity and distinguish a later attempt", (t) => {
  const f = fixture(t);
  const [producer] = f.state.runs;
  producer.status = "in_progress";
  producer.conclusion = null;
  const original = f.run({ workflowCall: true });
  published(original, f.sha);

  producer.status = "completed";
  producer.conclusion = "failure";
  const laterAttempt = ATTEMPT + 1;
  const laterArtifact = {
    ...f.state.artifacts[0],
    id: 801,
    name: artifactName(f.sha, laterAttempt),
  };
  f.state.previousAttempts[ATTEMPT] = { run: producer, jobs: f.state.jobs };
  f.state.latestAttempt = laterAttempt;
  f.state.runs[0] = { ...producer, run_attempt: laterAttempt };
  f.state.jobs = f.state.jobs.map((job) => ({
    ...job,
    id: job.id + 10,
    run_attempt: laterAttempt,
  }));
  f.state.additionalReceipts[laterArtifact.id] = {
    ...f.state.receipt,
    run_attempt: String(laterAttempt),
  };
  // Both artifacts remain on the same run. A repair can still select the older one.
  f.state.artifacts.unshift(laterArtifact);
  const repair = f.run();
  published(repair, f.sha);
  assert.deepEqual(repair.request, original.request);

  const later = f.run({ extraEnv: { PROMOTION_RUN_ATTEMPT: String(laterAttempt) } });
  published(later, f.sha, {
    attempt: laterAttempt,
    artifactId: laterArtifact.id,
  });
  assert.notEqual(later.archiveDigests[laterArtifact.id], original.archiveDigests[800]);
});

test("a selected older deployed SHA need not equal the producer workflow checkout SHA", (t) => {
  const f = fixture(t);
  const workflowHead = f.commit("docs: later main tip, not the selected deployment");
  f.state.runs[0].head_sha = workflowHead;
  f.state.artifacts[0].workflow_run.head_sha = workflowHead;
  // The successful producer's receipt binds the selected target, not github.sha.
  published(f.run(), f.sha);
});

test("discovery skips promotions of other commits and finds this SHA's receipt", (t) => {
  const f = fixture(t);
  const other = { ...f.state.artifacts[0], id: 801, name: artifactName(f.historical) };
  f.state.artifacts.unshift(other);
  published(f.run({ hints: false }), f.sha);
});

test("an artifact without a digest is not usable releaser evidence", (t) => {
  const f = fixture(t);
  refused(f, f.run({ artifactDigest: null }), f.git("show-ref", "--tags"));
});

test("refuses a promotion proof ZIP that disagrees with its artifact digest", (t) => {
  const f = fixture(t);
  const matching = f.run();
  published(matching, f.sha);
  const matchingDigest = matching.archiveDigests[800];
  const last = matchingDigest.endsWith("0") ? "1" : "0";
  const artifactDigest = `${matchingDigest.slice(0, -1)}${last}`;
  const tags = f.git("show-ref", "--tags");
  const result = f.run({ artifactDigest });
  assert.equal(result.archiveDigests[800], matchingDigest, "only the metadata changed");
  refused(f, result, tags);
  assert.equal(result.output, "");
  assert.match(result.stderr, /artifact archive digest mismatch/);
  const zipRoute = `repos/${REPO}/actions/artifacts/800/zip`;
  assert.equal(result.calls.filter((args) => args.includes(zipRoute)).length, 1);
});

// A receipt is not trusted merely because JSON claims it came from this job.
// The workflow graph must produce it *after* identity-aware post-smoke, in the
// existing successful deploy job; release depends on that job, not vice versa.
const smokeVersion =
  "${{ steps.reissue.outputs.version_id || steps.gradual.outputs.promoted-version-id }}";

test("workflow publishes the attempt-bound receipt only after successful identity-aware smoke", () => {
  const { parse } = require("yaml");
  const workflow = parse(
    fs.readFileSync(path.join(__dirname, "..", ".github/workflows/deploy-production.yml"), "utf8"),
  );
  const deploy = workflow.jobs["deploy-production"];
  const smokeAt = deploy.steps.findIndex(
    (step) =>
      step.env?.PROMOTED_VERSION_ID === smokeVersion && step.run?.includes("--expected-version-id"),
  );
  assert.ok(smokeAt >= 0, "successful identity-aware post-promotion smoke remains required");
  const proofAt = deploy.steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/upload-artifact@") &&
      step.with?.name ===
        "production-promotion-${{ needs.preflight.outputs.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
  );
  assert.ok(proofAt > smokeAt, "trusted receipt must be uploaded after post-promotion smoke");
  assert.notEqual(deploy.steps[smokeAt]["continue-on-error"], true);
  assert.notEqual(deploy["continue-on-error"], true);
  for (const step of deploy.steps.slice(smokeAt + 1, proofAt + 1)) {
    assert.doesNotMatch(
      String(step.if ?? ""),
      /always\(|failure\(|!\s*cancelled\(/,
      "failed smoke must not produce usable proof",
    );
    assert.notEqual(step["continue-on-error"], true);
  }
  assert.ok(workflow.jobs.release.needs.includes("deploy-production"));
  assert.doesNotMatch(String(workflow.jobs.release.if ?? ""), /always\(|failure\(/);
});

// GitHub exposes these display names to the verifier as API identifiers. A
// cosmetic rename, duplicate or unrelated namesake must not strand tag repair.
test("workflow proof API names identify the unique semantic producers in order", () => {
  const { parse } = require("yaml");
  const workflow = parse(
    fs.readFileSync(path.join(__dirname, "..", ".github/workflows/deploy-production.yml"), "utf8"),
  );
  const deploy = workflow.jobs["deploy-production"];
  assert.equal(deploy.name, "deploy-production", "verifier selects the deploy job by API name");
  const steps = deploy.steps;
  const producers = [
    [
      "Gradual promotion 5-50-100 with automatic rollback",
      (step) =>
        step.id === "gradual" &&
        step.uses?.startsWith("TogetherWeOwn/.github/actions/gradual-promote@"),
    ],
    [
      "Verify public routes on the promoted version",
      (step) =>
        step.env?.PROMOTED_VERSION_ID === smokeVersion &&
        step.run?.includes("--expected-version-id"),
    ],
    [
      "Record successful production promotion",
      (step) =>
        step.env?.DEPLOY_SHA === "${{ needs.preflight.outputs.sha }}" &&
        step.env?.PROMOTED_VERSION_ID === "${{ steps.gradual.outputs.promoted-version-id }}" &&
        step.run?.includes("promotion.json"),
    ],
    [
      "Upload production promotion proof",
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.with?.name ===
          "production-promotion-${{ needs.preflight.outputs.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
    ],
  ];
  let previousAt = -1;
  for (const [name, matches] of producers) {
    const selected = steps.filter(matches);
    assert.equal(selected.length, 1, `${name} has exactly one semantic producer`);
    const step = selected[0];
    assert.equal(step.name, name, "the actual producer carries the verifier's exact API name");
    assert.equal(
      steps.filter((candidate) => candidate.name === name).length,
      1,
      `${name} is unique, including unrelated steps`,
    );
    const at = steps.indexOf(step);
    assert.ok(at > previousAt, `${name} follows the preceding proof producer`);
    previousAt = at;
  }
});

test("workflow receipt binds the selected SHA, version and producing attempt at runtime", (t) => {
  const { parse } = require("yaml");
  const workflow = parse(
    fs.readFileSync(path.join(__dirname, "..", ".github/workflows/deploy-production.yml"), "utf8"),
  );
  const steps = workflow.jobs["deploy-production"].steps;
  const smokeAt = steps.findIndex(
    (step) =>
      step.env?.PROMOTED_VERSION_ID === smokeVersion && step.run?.includes("--expected-version-id"),
  );
  const uploadAt = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/upload-artifact@") &&
      step.with?.name ===
        "production-promotion-${{ needs.preflight.outputs.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
  );
  assert.ok(uploadAt > smokeAt && smokeAt >= 0, "post-smoke receipt producer is required");
  const f = fixture(t);
  fs.cpSync(__dirname, path.join(f.root, "ci"), { recursive: true });
  const environment = f.environment({
    workflowCall: true,
    extraEnv: { GITHUB_SHA: f.historical, GITHUB_WORKSPACE: f.root },
  });
  const context = {
    "github.repository": REPO,
    "github.run_id": String(RUN),
    "github.run_attempt": String(ATTEMPT),
    "github.sha": f.historical,
    "github.workflow_ref": `${REPO}/.github/workflows/deploy-production.yml@refs/heads/main`,
    "needs.preflight.outputs.sha": f.sha,
    "steps.gradual.outputs.promoted-version-id": f.state.receipt.promoted_version_id,
    "runner.temp": f.root,
    "github.workspace": f.root,
  };
  const expand = (value) =>
    String(value).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, key) => {
      const resolved = key.startsWith("env.") ? environment[key.slice(4)] : context[key];
      assert.notEqual(resolved, undefined, `unmodelled receipt input ${key}`);
      return resolved;
    });
  let executed = 0;
  for (const step of steps.slice(smokeAt + 1, uploadAt)) {
    if (!step.run) continue;
    for (const [key, value] of Object.entries(step.env ?? {})) environment[key] = expand(value);
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", expand(step.run)],
      { cwd: f.root, env: environment, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    executed += 1;
  }
  assert.ok(
    executed > 0,
    "execute the real workflow's receipt writer, not a test-generated receipt",
  );
  const uploadPath = path.resolve(f.root, expand(steps[uploadAt].with.path));
  assert.ok(
    uploadPath.startsWith(`${f.root}${path.sep}`),
    "receipt stays in owned fixture scratch",
  );
  const filename = fs.statSync(uploadPath).isDirectory()
    ? path.join(uploadPath, "promotion.json")
    : uploadPath;
  const receipt = JSON.parse(fs.readFileSync(filename, "utf8"));
  for (const [key, expected] of Object.entries(f.state.receipt)) {
    assert.equal(
      receipt[key],
      expected,
      `producer binds ${key} independently of workflow checkout SHA`,
    );
  }
});

test("the reusable publisher and its caller grant only repository-local Actions reads for proof", () => {
  const { parse } = require("yaml");
  const read = (name) =>
    parse(fs.readFileSync(path.join(__dirname, "..", ".github/workflows", name), "utf8"));
  const release = read("release.yml");
  const deploy = read("deploy-production.yml");
  assert.equal(
    release.jobs.tag.permissions.actions,
    "read",
    "publisher can read run/jobs/artifact evidence",
  );
  assert.equal(
    deploy.jobs.release.permissions.actions,
    "read",
    "reusable workflow cannot elevate its caller token",
  );
});

test("repair workflow does not expose a caller-controlled trust bypass", () => {
  const { parse } = require("yaml");
  const workflow = parse(
    fs.readFileSync(path.join(__dirname, "..", ".github/workflows/release.yml"), "utf8"),
  );
  for (const [name, input] of Object.entries(workflow.on.workflow_dispatch.inputs)) {
    assert.ok(
      !/verified|trusted|success|skip.*proof|bypass/i.test(name),
      `${name} cannot grant promotion trust`,
    );
    // repair only re-runs the same proven operation; it cannot replace evidence.
    if (input.type === "boolean")
      assert.ok(["dry_run", "repair"].includes(name), `${name} is not a trusted boolean`);
  }
  assert.deepEqual(workflow.permissions, {});
  const permissions = workflow.jobs.tag.permissions;
  assert.equal(permissions.contents, "write");
  for (const [name, permission] of Object.entries(permissions)) {
    if (name !== "contents")
      assert.equal(permission, "read", `${name} cannot gain write authority`);
  }
});
