import "./fixtures/staging-reservation-store.mjs";
import "./fixtures/staging-lease-lifecycle.mjs";
import "./fixtures/staging-reservation-acquisition.mjs";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import soakFixture from "../test/fixtures/staging-soak-receipt.json" with { type: "json" };
import { isRedStagingRun } from "./resolve-promotion-sha.mjs";
import { bindStagingE2eReservation } from "./staging-e2e-reservation-receipt.mjs";
import {
  deploySmokeWasScoped,
  observeStaging,
  resolveStagingCandidate,
} from "./staging-provenance.mjs";
import { canAdmitStagingOperation, parseStagingReservation } from "./staging-reservation.mjs";
import { validateStagingSoakReceipt } from "./staging-soak-receipt.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const repository = "example/site";
const provenanceScript = fileURLToPath(new URL("./staging-provenance.mjs", import.meta.url));
const deployedAt = "2026-11-01T10:00:00.000Z";
const now = Date.parse("2026-11-01T11:00:00.000Z");
const run = {
  conclusion: "success",
  head_branch: "main",
  head_repository: { full_name: repository },
  display_title: `deploy ${A}`,
  head_sha: B,
};
const candidate = (workflow_run = run) =>
  resolveStagingCandidate({
    eventName: "workflow_run",
    event: { workflow_run },
    sha: C,
    repository,
  });
const identity =
  (body, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const observe = (body, options = {}) =>
  observeStaging({ expected: A, now, fetchImpl: identity(body), ...options });

test("candidate A survives deploy metadata B and workflow main tip C", () => {
  assert.equal(candidate(), A);
});

test("staging mutation entry requires a verified caller and a successful reservation decision", async () => {
  const { assertStagingMutationAllowed } = await import("./staging-mutation-admission.mjs");
  const verifiedCaller = { operation: "mutation", verifiedOwnerId: 42 };
  const activeLease = {
    sha: A,
    allocationId: "11111111-1111-4111-8111-111111111111",
    ownerId: 42,
    issuedAt: "2026-11-01T10:30:00.000Z",
    expiresAt: "2026-11-01T11:30:00.000Z",
  };
  const instrument = (readLease, decide, caller = verifiedCaller) => {
    const effects = [];
    const enter = async () => {
      await assertStagingMutationAllowed({
        verifiedCaller: caller,
        reservationStore: {
          async readLease() {
            effects.push("read");
            return readLease();
          },
        },
        now: () => now,
        canAdmitStagingOperation(record, context) {
          effects.push({ record, context });
          return decide(record);
        },
      });
      effects.push("proceed");
    };
    return { enter, effects };
  };
  const refusal = { message: "Staging mutation reservation check refused" };
  const context = { ...verifiedCaller, nowMs: now };
  const admittedOnlyWhenAbsent = (record) => record === null;

  const present = instrument(() => activeLease, admittedOnlyWhenAbsent);
  await assert.rejects(present.enter, refusal);
  assert.deepEqual(present.effects, ["read", { record: activeLease, context }]);

  const unreadable = instrument(() => {
    throw new Error("Synthetic store failure");
  }, admittedOnlyWhenAbsent);
  await assert.rejects(unreadable.enter, refusal);
  assert.deepEqual(unreadable.effects, ["read"]);

  const incomplete = instrument(
    () => undefined,
    () => true,
  );
  await assert.rejects(incomplete.enter, refusal);
  assert.deepEqual(incomplete.effects, ["read"]);

  for (const caller of [
    null,
    {},
    { operation: "mutation" },
    { operation: "mutation", verifiedOwnerId: "42" },
    { operation: "mutation", verifiedOwnerId: 0 },
    { operation: "e2e", verifiedOwnerId: 42 },
  ]) {
    const unverified = instrument(() => null, admittedOnlyWhenAbsent, caller);
    await assert.rejects(unverified.enter, refusal);
    assert.deepEqual(unverified.effects, []);
  }

  const ambiguous = instrument(
    () => null,
    () => "allow",
  );
  await assert.rejects(ambiguous.enter, refusal);
  assert.deepEqual(ambiguous.effects, ["read", { record: null, context }]);

  const absent = instrument(() => null, admittedOnlyWhenAbsent);
  await absent.enter();
  assert.deepEqual(absent.effects, ["read", { record: null, context }, "proceed"]);

  const expiredLease = { ...activeLease, expiresAt: new Date(now).toISOString() };
  const expired = instrument(
    () => expiredLease,
    () => true,
  );
  await expired.enter();
  assert.deepEqual(expired.effects, ["read", { record: expiredLease, context }, "proceed"]);
});

const reservedE2e = Object.freeze({
  sha: A,
  allocationId: "aaaa1111-1111-4111-8111-111111111111",
  workerVersion: "bbbb2222-2222-4222-8222-222222222222",
  e2e: Object.freeze({
    runId: 300,
    attempt: 1,
    conclusion: "success",
    startedAt: "2026-11-01T10:10:00Z",
    completedAt: "2026-11-01T10:25:00Z",
  }),
});
const reservationRecord = Object.freeze({
  sha: reservedE2e.sha,
  allocationId: reservedE2e.allocationId,
  ownerId: 12345,
  issuedAt: "2026-11-01T10:05:00Z",
  expiresAt: "2026-11-01T11:05:00Z",
});
const reservationRead = Object.freeze({
  record: reservationRecord,
  verifiedOwnerId: reservationRecord.ownerId,
});
const refusedBinding = /^Error: Staging E2E reservation binding refused$/;

function reservationAdmission() {
  return {
    parseStagingReservation({ sha, allocationId, ownerId, issuedAt, expiresAt }) {
      return {
        sha,
        allocationId,
        ownerId,
        issuedAtMs: Date.parse(issuedAt),
        expiresAtMs: Date.parse(expiresAt),
      };
    },
    canAdmitStagingOperation: mock.fn(
      (record, { verifiedOwnerId }) => verifiedOwnerId === record.ownerId,
    ),
  };
}

test("staging E2E reservation receipt binds the verified lease through completion", () => {
  const admission = reservationAdmission();
  const bound = bindStagingE2eReservation(reservedE2e, {
    before: reservationRead,
    after: { ...reservationRead, record: { ...reservationRecord } },
    admission,
  });
  assert.deepEqual(bound, {
    ...reservedE2e,
    reservation: admission.parseStagingReservation(reservationRecord),
  });
  const calls = admission.canAdmitStagingOperation.mock.calls.map(({ arguments: args }) => args);
  assert.deepEqual(
    calls,
    [reservedE2e.e2e.startedAt, reservedE2e.e2e.completedAt].map((at) => [
      reservationRecord,
      {
        operation: "e2e",
        nowMs: Date.parse(at),
        verifiedOwnerId: reservationRead.verifiedOwnerId,
        observed: { sha: reservedE2e.sha, allocationId: reservedE2e.allocationId },
        e2eSha: reservedE2e.sha,
      },
    ]),
  );
});

test("staging E2E reservation receipt binds one snapshot of the receipt", () => {
  let shaReads = 0;
  const receipt = { ...reservedE2e, e2e: { ...reservedE2e.e2e } };
  Object.defineProperty(receipt, "sha", {
    enumerable: true,
    get: () => (shaReads++ === 0 ? reservedE2e.sha : B),
  });
  const bound = bindStagingE2eReservation(receipt, {
    before: reservationRead,
    after: reservationRead,
    admission: reservationAdmission(),
  });
  assert.equal(shaReads, 1);
  assert.equal(bound.sha, reservedE2e.sha);
  assert.notEqual(bound.e2e, receipt.e2e);
  assert.deepEqual(bound.e2e, reservedE2e.e2e);
});

test("staging E2E reservation receipt binds one snapshot of each lease read", () => {
  const admission = reservationAdmission();
  const shifting = () => {
    let reads = 0;
    return {
      get record() {
        return reads++ === 0 ? { ...reservationRecord, ownerId: 99999 } : reservationRecord;
      },
      verifiedOwnerId: reservationRecord.ownerId,
    };
  };
  const evidence = { before: shifting(), after: shifting(), admission };
  assert.throws(() => bindStagingE2eReservation(reservedE2e, evidence), refusedBinding);
  assert.deepEqual(
    admission.canAdmitStagingOperation.mock.calls.map(({ arguments: [record] }) => record.ownerId),
    [99999],
  );
});

test("staging E2E reservation receipt reads each evidence field once", () => {
  const reads = [];
  const counted = (fields) =>
    Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(fields).map(([key, [label, value]]) => [
          key,
          {
            enumerable: true,
            get() {
              reads.push(label);
              return value();
            },
          },
        ]),
      ),
    );
  const leaseRead = (label) => () =>
    counted({
      record: [`${label}.record`, () => reservationRecord],
      verifiedOwnerId: [`${label}.owner`, () => reservationRead.verifiedOwnerId],
    });
  const evidence = counted({
    before: ["before", leaseRead("before")],
    after: ["after", leaseRead("after")],
    admission: ["admission", reservationAdmission],
  });
  const bound = bindStagingE2eReservation(reservedE2e, evidence);
  assert.equal(bound.reservation.ownerId, reservationRecord.ownerId);
  assert.deepEqual(reads.toSorted(), [
    "admission",
    "after",
    "after.owner",
    "after.record",
    "before",
    "before.owner",
    "before.record",
  ]);
});

test("staging E2E reservation receipt refuses expired, changed, or unverified leases", () => {
  const admission = reservationAdmission();
  const bind = (before, after, receipt = reservedE2e) =>
    bindStagingE2eReservation(receipt, { before, after, admission });
  const changed = (record) => ({ ...reservationRead, record: { ...reservationRecord, ...record } });

  for (const expiresAt of ["2026-11-01T10:24:59.999Z", reservedE2e.e2e.completedAt]) {
    const expired = changed({ expiresAt });
    assert.throws(() => bind(expired, expired), refusedBinding);
  }
  for (const after of [
    changed({ sha: B }),
    changed({ allocationId: reservedE2e.workerVersion }),
    changed({ ownerId: 99999 }),
    changed({ issuedAt: "2026-11-01T10:06:00Z" }),
    changed({ expiresAt: "2026-11-01T11:00:00Z" }),
    null,
    undefined,
  ]) {
    assert.throws(() => bind(reservationRead, after), refusedBinding);
  }
  for (const receipt of [
    { ...reservedE2e, sha: B },
    { ...reservedE2e, allocationId: reservedE2e.workerVersion },
  ]) {
    assert.throws(() => bind(reservationRead, reservationRead, receipt), refusedBinding);
  }
  assert.throws(() => bind(null, reservationRead), refusedBinding);
  assert.throws(() => bind(undefined, undefined), refusedBinding);
  assert.throws(
    () =>
      bind(reservationRead, reservationRead, {
        ...reservedE2e,
        e2e: { ...reservedE2e.e2e, completedAt: "2026-11-31T10:25:00Z" },
      }),
    refusedBinding,
  );
  assert.equal(admission.canAdmitStagingOperation.mock.callCount(), 0);

  admission.canAdmitStagingOperation.mock.mockImplementationOnce(() => {
    throw new Error("private fixture detail");
  });
  assert.throws(() => bind(reservationRead, reservationRead), refusedBinding);
});

test("staging E2E reservation receipt requires the independently verified completion owner", () => {
  const admission = reservationAdmission();
  const after = { ...reservationRead, verifiedOwnerId: 99999 };
  assert.throws(
    () => bindStagingE2eReservation(reservedE2e, { before: reservationRead, after, admission }),
    refusedBinding,
  );
  const calls = admission.canAdmitStagingOperation.mock.calls;
  assert.deepEqual(
    calls.map((call) => call.arguments[1].verifiedOwnerId),
    [reservationRead.verifiedOwnerId, after.verifiedOwnerId],
  );
});

test("staging E2E reservation receipt refuses equal or reversed run boundaries", () => {
  const admission = reservationAdmission();
  const evidence = { before: reservationRead, after: reservationRead, admission };
  for (const completedAt of [reservedE2e.e2e.startedAt, "2026-11-01T10:09:59.999Z"]) {
    const receipt = { ...reservedE2e, e2e: { ...reservedE2e.e2e, completedAt } };
    assert.throws(() => bindStagingE2eReservation(receipt, evidence), refusedBinding);
  }
  assert.equal(admission.canAdmitStagingOperation.mock.callCount(), 0);
});

test("staging E2E reservation receipt preserves an ordinary receipt on confirmed absence", () => {
  const evidence = { before: null, after: null };
  assert.equal(bindStagingE2eReservation(reservedE2e, evidence), reservedE2e);
  assert.throws(
    () => bindStagingE2eReservation({ ...reservedE2e, reservation: reservationRecord }, evidence),
    refusedBinding,
  );
});

test("a deploy title is mandatory, exact, and lowercase", () => {
  for (const title of [
    undefined,
    `deploy ${A} extra`,
    A,
    `deploy ${"A".repeat(40)}`,
    "deploy main",
  ]) {
    assert.throws(() => candidate({ ...run, display_title: title }));
  }
});

test("untrusted, failed, non-main and missing deploy events fail closed", () => {
  for (const change of [
    { conclusion: "failure" },
    { conclusion: undefined },
    { head_branch: "feature" },
    { head_repository: { full_name: "elsewhere/site" } },
    { head_repository: undefined },
  ]) {
    assert.throws(() => candidate({ ...run, ...change }));
  }
  assert.throws(() => candidate(null));
  assert.throws(() => resolveStagingCandidate({ eventName: "push", sha: A, repository }));
});

test("candidate CLI refuses a failed deploy workflow even with successful smoke-skip proof", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "staging-candidate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, "event.json");
  const output = join(directory, "output");
  const requests = join(directory, "requests");
  const preload = join(directory, "fetch.mjs");
  const script = fileURLToPath(new URL("./staging-provenance.mjs", import.meta.url));
  const trigger = {
    ...run,
    id: 55,
    run_attempt: 2,
    status: "completed",
    event: "workflow_run",
    path: ".github/workflows/deploy.yml",
  };
  writeFileSync(
    join(directory, "jobs.json"),
    JSON.stringify({
      total_count: 1,
      jobs: [
        {
          name: "deploy-staging",
          run_id: trigger.id,
          run_attempt: trigger.run_attempt,
          head_sha: trigger.head_sha,
          status: "completed",
          conclusion: "success",
          steps: [
            {
              name: "Record adjacent staging smoke skip",
              status: "completed",
              conclusion: "success",
            },
          ],
        },
      ],
    }),
  );
  writeFileSync(
    preload,
    `import { appendFileSync, readFileSync } from "node:fs";
const jobs = readFileSync(new URL("./jobs.json", import.meta.url), "utf8");
globalThis.fetch = async (url) => {
  appendFileSync(new URL("./requests", import.meta.url), url + "\\n");
  return new Response(jobs);
};
`,
  );

  const execute = (conclusion) => {
    writeFileSync(event, JSON.stringify({ workflow_run: { ...trigger, conclusion } }));
    writeFileSync(output, "");
    writeFileSync(requests, "");
    const result = spawnSync(process.execPath, ["--import", preload, script, "candidate"], {
      cwd: directory,
      env: {
        GITHUB_EVENT_NAME: "workflow_run",
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: A,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };

  const success = execute("success");
  assert.equal(success.status, 0, success.stderr);
  assert.equal(readFileSync(output, "utf8"), `sha=${A}\ndeploy_smoke_scoped=true\n`);
  assert.equal(
    readFileSync(requests, "utf8"),
    `https://api.github.com/repos/${repository}/actions/runs/55/attempts/2/jobs?per_page=100\n`,
  );

  const failure = execute("failure");
  assert.equal(failure.status, 1, failure.stderr);
  assert.equal(
    failure.stderr,
    "::error::Staging provenance refused; qualification is not evidence\n",
  );
  assert.equal(readFileSync(output, "utf8"), "");
  assert.equal(readFileSync(requests, "utf8"), "");
});

test("manual qualification uses the exact main dispatch revision, not a deploy title", () => {
  assert.equal(
    resolveStagingCandidate({
      eventName: "workflow_dispatch",
      event: { workflow_run: run },
      sha: C,
      ref: "refs/heads/main",
      repository,
    }),
    C,
  );
  for (const ref of [undefined, "main", "refs/heads/feature", "refs/tags/v1"]) {
    assert.throws(() => resolveStagingCandidate({ eventName: "workflow_dispatch", sha: A, ref }));
  }
  assert.throws(() =>
    resolveStagingCandidate({
      eventName: "workflow_dispatch",
      sha: "main",
      ref: "refs/heads/main",
    }),
  );
});

function deploySmokeFixture() {
  const trigger = {
    ...run,
    id: 55,
    run_attempt: 2,
    status: "completed",
    event: "workflow_run",
    path: ".github/workflows/deploy.yml",
  };
  const proof = {
    name: "Record adjacent staging smoke skip",
    status: "completed",
    conclusion: "success",
  };
  const job = {
    name: "deploy-staging",
    run_id: 55,
    run_attempt: 2,
    head_sha: B,
    status: "completed",
    conclusion: "success",
    steps: [proof],
  };
  return { trigger, proof, job };
}

test("a smoke skip is proof only on the exact successful deploy attempt", async () => {
  const { trigger, proof, job } = deploySmokeFixture();
  const check = (changes = {}) =>
    deploySmokeWasScoped(trigger, repository, async (url, options) => {
      assert.equal(new URL(url).pathname, "/repos/example/site/actions/runs/55/attempts/2/jobs");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers, undefined);
      return Response.json({ total_count: 1, jobs: [{ ...job, ...changes }] });
    });

  assert.equal(await check(), true);
  for (const changes of [
    { name: undefined },
    { run_id: 56 },
    { run_attempt: 1 },
    { head_sha: A },
    { status: "in_progress" },
    { conclusion: "failure" },
    { steps: undefined },
    { steps: [] },
    { steps: [proof, proof] },
  ]) {
    assert.equal(await check(changes), false, "invalid deploy job metadata must run full E2E");
  }
  for (const conclusion of ["skipped", "failure"]) {
    assert.equal(
      await check({ steps: [{ ...proof, conclusion }] }),
      false,
      `a ${conclusion} smoke marker must run full E2E`,
    );
  }
  for (const [scenario, payload] of [
    ["missing job count", { jobs: [job] }],
    ["missing job", { total_count: 0, jobs: [] }],
    ["multiple jobs reported", { total_count: 2, jobs: [job] }],
    ["multiple jobs returned", { total_count: 1, jobs: [job, job] }],
    ["malformed jobs collection", { total_count: 1, jobs: job }],
  ]) {
    assert.equal(
      await deploySmokeWasScoped(trigger, repository, async () => Response.json(payload)),
      false,
      `${scenario} must run full E2E`,
    );
  }
  assert.equal(
    await deploySmokeWasScoped(
      trigger,
      repository,
      async () => new Response(null, { status: 403 }),
    ),
    false,
    "an HTTP refusal must run full E2E",
  );
  assert.equal(
    await deploySmokeWasScoped(trigger, repository, async () => new Response("{")),
    false,
    "invalid JSON must run full E2E",
  );
  assert.equal(
    await deploySmokeWasScoped(trigger, repository, async () => {
      throw new TypeError("synthetic fetch refusal");
    }),
    false,
    "a rejected metadata request must run full E2E",
  );
});

test("qualification observes the fixed staging endpoint once without redirects or caching", async () => {
  const calls = [];
  const result = await observeStaging({
    expected: A,
    now,
    fetchImpl: async (...args) => {
      calls.push(args);
      return new Response(JSON.stringify({ sha: A, deployedAt, extra: "not retained" }));
    },
  });
  assert.deepEqual(result, { sha: A, deployedAt });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://next.togetherweown.com/version");
  assert.equal(calls[0][1].redirect, "error");
  assert.equal(calls[0][1].headers["cache-control"], "no-cache");
  assert.ok(calls[0][1].signal instanceof AbortSignal);
});

test("qualification bounds the staging identity stream and accepts matching evidence", async () => {
  const encoder = new TextEncoder();
  const candidate = { sha: A, deployedAt };
  const observeBody = (body) => observe({}, { fetchImpl: async () => new Response(body) });
  const maxPadding = 2048 - JSON.stringify({ ...candidate, padding: "" }).length;
  for (const [prefix, padding] of [
    ["", "€"],
    ["\uFEFF\uFEFF", "€".repeat(maxPadding)],
  ]) {
    const bytes = encoder.encode(prefix + JSON.stringify({ ...candidate, padding }));
    const split = bytes.indexOf(0xe2) + 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 4));
        controller.enqueue(bytes.subarray(4, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    assert.deepEqual(await observeBody(body), candidate);
  }

  await assert.rejects(observeBody(`\uFEFF\uFEFF\uFEFF${JSON.stringify(candidate)}`), {
    message: "Staging identity is not JSON",
  });

  for (const chunks of [
    [
      encoder.encode(JSON.stringify({ ...candidate, padding: " ".repeat(maxPadding) })),
      encoder.encode(" "),
    ],
    // An incomplete UTF-8 sequence exceeds the byte cap before it emits another code unit.
    [encoder.encode(`\uFEFF\uFEFF${"€".repeat(2048)}`), Uint8Array.of(0xe2)],
  ]) {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream(
      {
        pull(controller) {
          const chunk = chunks[pulls++];
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    await assert.rejects(observeBody(body), {
      message: "Staging identity response too large",
    });
    assert.equal(cancelled, true);
    assert.equal(pulls, 2);
  }
});

test("identity evidence files retain only validated SHA and timestamp, never response data", () => {
  const directory = mkdtempSync(join(tmpdir(), "staging-identity-"));
  try {
    const canary = "synthetic-qa-token-cookie-member-data";
    const body = {
      sha: A,
      deployedAt,
      token: canary,
      cookie: `session=${canary}`,
      member: { name: canary },
      raw: [canary],
    };
    const mock = join(directory, "fetch.mjs");
    const data = join(directory, "fetch-body.json");
    writeFileSync(data, JSON.stringify(body));
    writeFileSync(
      mock,
      'import { readFileSync } from "node:fs";\nconst text = readFileSync(new URL("./fetch-body.json", import.meta.url), "utf8");\nglobalThis.fetch = async () => new Response(text);\n',
    );
    for (const phase of ["before", "after"]) {
      const output = execFileSync(
        process.execPath,
        ["--import", mock, provenanceScript, "observe", A, phase, "staging-identity/critical"],
        { cwd: directory, encoding: "utf8", timeout: 10_000 },
      );
      assert.ok(!output.includes(canary), "response data must not reach diagnostics");
      const evidence = readFileSync(
        join(directory, "staging-identity", `critical.${phase}.json`),
        "utf8",
      );
      assert.equal(evidence, `${JSON.stringify({ sha: A, deployedAt })}\n`);
      assert.ok(!evidence.includes(canary), "response data must not reach an artifact");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing, malformed, wrong and future identities never qualify", async () => {
  for (const body of [
    null,
    [],
    {},
    { sha: B, deployedAt },
    { sha: C, deployedAt },
    { sha: null, deployedAt },
    { sha: A, deployedAt: null },
    { sha: A, deployedAt: "soon" },
    { sha: A, deployedAt: "2027-01-01T00:00:00.000Z" },
  ]) {
    await assert.rejects(observe(body));
  }
});

test("a replacement during journeys refuses the after observation", async () => {
  const previous = await observe({ sha: A, deployedAt });
  await assert.rejects(observe({ sha: B, deployedAt }, { previous }));
  await assert.rejects(observe({ sha: A, deployedAt: "2026-11-01T10:30:00.000Z" }, { previous }));
  assert.deepEqual(await observe({ sha: A, deployedAt }, { previous }), previous);
});

test("a passing journey ledger cannot replace the after identity in staging evidence", (t) => {
  const { evidence, receipt } = soakFixture;
  const directory = mkdtempSync(join(tmpdir(), "staging-journey-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mock = join(directory, "fetch.mjs");
  writeFileSync(
    mock,
    `globalThis.fetch = async (url) => {
      if (url !== "https://next.togetherweown.com/version") throw new Error("Unexpected fetch");
      return new Response(process.env.FIXTURE_IDENTITY);
    };`,
  );
  for (const matches of [true, false]) {
    const cwd = join(directory, matches ? "exact" : "replaced");
    mkdirSync(join(cwd, "test-results"), { recursive: true });
    writeFileSync(
      join(cwd, "test-results/staging-journeys.json"),
      JSON.stringify({
        stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
        config: { projects: [{ id: "chromium", name: "chromium", repeatEach: 1 }] },
        suites: [
          {
            specs: [
              {
                id: "fixture",
                file: "e2e/staging/fixture.spec.ts",
                title: "synthetic journey",
                tests: [
                  {
                    projectId: "chromium",
                    projectName: "chromium",
                    status: "expected",
                    results: [],
                  },
                ],
              },
            ],
          },
        ],
        errors: [],
      }),
    );
    const runCli = (file, args = [], env = {}) =>
      spawnSync(
        process.execPath,
        ["--import", mock, fileURLToPath(new URL(file, import.meta.url)), ...args],
        { cwd, env, encoding: "utf8", timeout: 10_000 },
      );
    const canary = "synthetic-origin-body";
    const observeIdentity = (phase, identity) =>
      runCli(
        "./staging-provenance.mjs",
        ["observe", evidence.sha, phase, "staging-identity/critical"],
        { FIXTURE_IDENTITY: JSON.stringify({ ...identity, extra: canary }) },
      );
    const readIdentity = (phase) =>
      JSON.parse(readFileSync(join(cwd, `staging-identity/critical.${phase}.json`), "utf8"));
    const beforeResult = observeIdentity("before", evidence.e2e.before);
    assert.equal(beforeResult.status, 0, beforeResult.stderr);
    const before = readIdentity("before");
    assert.deepEqual(before, evidence.e2e.before);

    const afterResult = observeIdentity("after", {
      ...evidence.e2e.after,
      deployedAt: matches ? evidence.e2e.after.deployedAt : "2026-01-01T10:01:00.000Z",
    });
    assert.equal(afterResult.status, matches ? 0 : 1, afterResult.stderr);
    assert.ok(!(afterResult.stdout + afterResult.stderr).includes(canary));
    const ledger = runCli("./check-staging-journeys.mjs", [], {
      GITHUB_SHA: C,
      GITHUB_RUN_ID: String(evidence.e2e.runId),
      GITHUB_RUN_ATTEMPT: String(evidence.e2e.attempt),
    });
    assert.equal(ledger.status, 0, ledger.stderr);
    const diagnostic = JSON.parse(
      readFileSync(join(cwd, "test-results/staging-journey-ledger.json"), "utf8"),
    );
    assert.equal(diagnostic.verdict, "pass");
    assert.deepEqual(diagnostic.counts, { passed: 1, skipped: 0, failed: 0, flaky: 0, total: 1 });

    const conclusion = afterResult.status === 0 ? "success" : "failure";
    assert.equal(isRedStagingRun({ run_attempt: 1, status: "completed", conclusion }), !matches);
    const after = existsSync(join(cwd, "staging-identity/critical.after.json"))
      ? readIdentity("after")
      : undefined;
    const e2e = { ...evidence.e2e, conclusion, before, after };
    const validate = (input) =>
      validateStagingSoakReceipt({ ...evidence, e2e: input }, receipt, {
        nowMs: Date.parse(receipt.floorAt),
      });
    if (matches) {
      assert.deepEqual(after, evidence.e2e.after);
      assert.deepEqual(validate(e2e), receipt);
    } else {
      assert.match(afterResult.stderr, /Staging provenance refused; qualification is not evidence/);
      assert.equal(after, undefined);
      assert.throws(() => validate(e2e), /successful first-attempt E2E evidence/);
      assert.throws(
        () => validate({ ...e2e, conclusion: "success" }),
        /Staging identities do not prove the candidate/,
      );
    }
  }
});

test("an HTTP error or network failure is never retried into green", async () => {
  for (const status of [302, 404, 500]) {
    await assert.rejects(
      observe({ sha: A, deployedAt }, { fetchImpl: identity({ sha: A, deployedAt }, status) }),
    );
  }
  let calls = 0;
  await assert.rejects(
    observe(
      {},
      {
        fetchImpl: async () => {
          calls++;
          throw new Error("offline");
        },
      },
    ),
  );
  assert.equal(calls, 1);
  await assert.rejects(observe({}, { fetchImpl: async () => new Response("not JSON") }));
  await assert.rejects(observe({}, { fetchImpl: async () => new Response("x".repeat(2049)) }));
});

test("the candidate cannot be inferred from a malformed expected SHA", async () => {
  await assert.rejects(observe({ sha: A, deployedAt }, { expected: "main" }));
});

const reservation = Object.freeze({
  sha: "a".repeat(40),
  allocationId: "11111111-1111-4111-8111-111111111111",
  ownerId: 12345,
  issuedAt: "2026-01-01T12:00:00Z",
  expiresAt: "2026-01-01T13:00:00.000Z",
});
const issuedAtMs = Date.parse(reservation.issuedAt);
const expiresAtMs = Date.parse(reservation.expiresAt);
const observed = Object.freeze({ sha: reservation.sha, allocationId: reservation.allocationId });
const mutation = Object.freeze({
  operation: "mutation",
  nowMs: issuedAtMs + 1,
  verifiedOwnerId: reservation.ownerId,
  observed,
});
const e2e = Object.freeze({ ...mutation, operation: "e2e", e2eSha: reservation.sha });

test("staging reservation parses exact identities and a bounded UTC lifetime", () => {
  assert.deepEqual(parseStagingReservation(reservation), {
    ...observed,
    ownerId: reservation.ownerId,
    issuedAtMs,
    expiresAtMs,
  });
});

test("staging reservation blocks mutations and admits only its qualifying E2E", () => {
  assert.equal(canAdmitStagingOperation(reservation, { ...mutation, nowMs: issuedAtMs }), false);
  assert.equal(canAdmitStagingOperation(reservation, { ...e2e, nowMs: issuedAtMs }), true);
  assert.equal(
    canAdmitStagingOperation(reservation, { ...mutation, nowMs: expiresAtMs - 1 }),
    false,
  );
  assert.equal(canAdmitStagingOperation(reservation, { ...e2e, nowMs: expiresAtMs - 1 }), true);

  for (const [description, override] of [
    ["different E2E SHA", { e2eSha: "b".repeat(40) }],
    ["different serving SHA", { observed: { ...observed, sha: "b".repeat(40) } }],
    ["missing observation", { observed: undefined }],
    ["missing allocation", { observed: { sha: reservation.sha } }],
    ["missing owner verification", { verifiedOwnerId: undefined }],
    ["different verified owner", { verifiedOwnerId: reservation.ownerId + 1 }],
    ["coerced owner ID", { verifiedOwnerId: String(reservation.ownerId) }],
    ["future issue time", { nowMs: issuedAtMs - 1 }],
  ]) {
    assert.equal(
      canAdmitStagingOperation(reservation, { ...e2e, ...override }),
      false,
      description,
    );
  }
});

test("staging reservation keeps its mutation hold if the allocation is lost before expiry", () => {
  const replacement = { ...observed, allocationId: "22222222-2222-4222-8222-222222222222" };
  assert.equal(
    canAdmitStagingOperation(reservation, { ...mutation, observed: replacement }),
    false,
  );
  assert.equal(canAdmitStagingOperation(reservation, { ...e2e, observed: replacement }), false);
  assert.equal(canAdmitStagingOperation(null, { ...mutation, observed: replacement }), true);
  assert.equal(
    canAdmitStagingOperation(reservation, { ...e2e, observed: replacement, nowMs: expiresAtMs }),
    true,
  );
});

test("staging reservation opens the gate at verified expiry or explicit absence", () => {
  const atExpiry = { ...mutation, nowMs: expiresAtMs };
  assert.equal(canAdmitStagingOperation(reservation, atExpiry), true);
  assert.equal(canAdmitStagingOperation(reservation, { ...atExpiry, verifiedOwnerId: 1 }), false);
  assert.equal(canAdmitStagingOperation(null, mutation), true);
  assert.equal(canAdmitStagingOperation(null, e2e), true);
  assert.equal(canAdmitStagingOperation(undefined, atExpiry), false);
  assert.equal(canAdmitStagingOperation(null, { ...mutation, operation: "rollback" }), false);
  assert.equal(canAdmitStagingOperation(null, { ...e2e, e2eSha: undefined }), false);
  assert.equal(canAdmitStagingOperation(null), false);
  for (const nowMs of [NaN, Infinity, -1, 1.5, String(expiresAtMs)]) {
    assert.equal(canAdmitStagingOperation(reservation, { ...atExpiry, nowMs }), false);
  }
});

test("staging reservation rejects malformed records and overlong lifetimes even after they would expire", () => {
  const malformed = [
    [],
    JSON.stringify(reservation),
    { ...reservation, ignored: true },
    { ...reservation, [Symbol("ignored")]: true },
    {
      ...reservation,
      get sha() {
        return reservation.sha;
      },
    },
    { ...reservation, sha: reservation.sha.slice(0, 39) },
    { ...reservation, sha: `${reservation.sha}\n` },
    { ...reservation, allocationId: `${reservation.allocationId}\n` },
    { ...reservation, allocationId: "g1111111-1111-4111-8111-111111111111" },
    { ...reservation, allocationId: "A1111111-1111-4111-8111-111111111111" },
    { ...reservation, ownerId: 0 },
    { ...reservation, ownerId: String(reservation.ownerId) },
    { ...reservation, ownerId: Number.MAX_SAFE_INTEGER + 1 },
    { ...reservation, expiresAt: undefined },
    { ...reservation, expiresAt: Infinity },
    {
      ...reservation,
      issuedAt: "2026-02-30T12:00:00Z",
      expiresAt: "2026-03-02T13:00:00Z",
    },
    { ...reservation, expiresAt: "2026-01-01T12:10:00+00:00" },
    { ...reservation, expiresAt: "2026-01-01T12:10:00.0001Z" },
    { ...reservation, expiresAt: "2026-01-01T11:59:00Z" },
    { ...reservation, expiresAt: reservation.issuedAt },
    { ...reservation, expiresAt: "2026-01-01T13:00:00.001Z" },
  ];
  for (const record of malformed) {
    assert.throws(() => parseStagingReservation(record));
    assert.equal(canAdmitStagingOperation(record, e2e), false);
    assert.equal(canAdmitStagingOperation(record, { ...mutation, nowMs: expiresAtMs + 2 }), false);
  }
});
test("exact-attempt jobs streaming preserves proof and falls back to full smoke on size or read failure", async () => {
  const trigger = {
    ...run,
    id: 55,
    run_attempt: 2,
    status: "completed",
    event: "workflow_run",
    path: ".github/workflows/deploy.yml",
  };
  const payload = JSON.stringify({
    total_count: 1,
    jobs: [
      {
        name: "deploy-staging",
        run_id: trigger.id,
        run_attempt: trigger.run_attempt,
        head_sha: trigger.head_sha,
        status: "completed",
        conclusion: "success",
        steps: [
          {
            name: "Record adjacent staging smoke skip",
            status: "completed",
            conclusion: "success",
          },
        ],
      },
    ],
  });
  const encoder = new TextEncoder();
  const budget = 64 * 1024;
  const atLimit = encoder.encode(payload.padEnd(budget));
  const check = (body) => deploySmokeWasScoped(trigger, repository, async () => new Response(body));
  const assertFullSmoke = (scoped) => assert.equal(scoped, false);

  const bounded = new ReadableStream({
    start(controller) {
      controller.enqueue(atLimit.subarray(0, 64));
      controller.enqueue(atLimit.subarray(64));
      controller.close();
    },
  });
  assert.equal(await check(bounded), true);

  for (const cancelTransport of [
    () => new Promise(() => {}),
    () => Promise.reject(new Error("synthetic cancellation refusal")),
  ]) {
    let pulls = 0;
    let cancelled = false;
    const oversized = new ReadableStream(
      {
        pull(controller) {
          pulls++;
          if (pulls === 1) controller.enqueue(atLimit);
          else if (pulls === 2) controller.enqueue(encoder.encode(" "));
          else controller.close();
        },
        cancel() {
          cancelled = true;
          return cancelTransport();
        },
      },
      { highWaterMark: 0 },
    );
    const overflowVerdict = await Promise.race([
      check(oversized),
      new Promise((resolve) => setImmediate(() => resolve("cancellation stalled the verdict"))),
    ]);
    assertFullSmoke(overflowVerdict);
    assert.equal(pulls, 2);
    assert.equal(cancelled, true);
    assert.equal(oversized.locked, false);
  }

  const interrupted = new ReadableStream(
    {
      start(controller) {
        controller.enqueue(encoder.encode(payload));
      },
      pull(controller) {
        controller.error(new Error("synthetic interruption after proof bytes"));
      },
    },
    { highWaterMark: 0 },
  );
  assertFullSmoke(await check(interrupted));
  assert.equal(interrupted.locked, false);
  assertFullSmoke(await check(new Uint8Array()));
});
