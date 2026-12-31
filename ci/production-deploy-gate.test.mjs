import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { invalidTargets, mutationCases, wranglerFixture } from "./fixtures/alerts-release.mjs";
import { assertAlertsTarget, updateAlerts } from "./production-alerts-release.mjs";
import { productionKitConfig } from "./production-kit-config.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";
import {
  AUTOMATIC_PROMOTION_EVENTS,
  PRODUCTION_HOLD_MAX_MS,
  KIT_ROUTE_FLAGS,
  PRODUCTION_ORIGIN,
  assertKitProductionCandidate,
  assertProductionCredentials,
  assertProductionHold,
  assertProductionProtection,
  assertProductionRequest,
  assertProductionTarget,
  assertRollbackVersionId,
  checkProductionGate,
  checkRollbackGate,
  isAlreadyLive,
  pendingLedgerTags,
  pendingMigrationTags,
  pendingProductionMigrations,
  productionJournalEntries,
  readLedgerState,
  readLiveProductionCommit,
  readLiveProductionLedger,
  stagingQualityJob,
  stagingQualitySteps,
  targetWebEndUnknown,
  targetWebEntries,
} from "./production-deploy-gate.mjs";
import { resolvePromotionSha } from "./resolve-promotion-sha.mjs";

const enabled = {
  PRODUCTION_DEPLOY_ENABLED: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/tags/production-20261228-050000",
  GITHUB_REPOSITORY: "fixture/repo",
  GITHUB_TOKEN: "fixture-only",
  DEPLOY_SHA: "a".repeat(40),
};
const protectedEnvironment = {
  name: "production",
  protection_rules: [
    {
      type: "required_reviewers",
      prevent_self_review: true,
      reviewers: [{ type: "Team", reviewer: { id: 1 } }],
    },
  ],
};
const noNetwork = () => {
  assert.fail("disabled/invalid requests must not reach the API");
};

for (const flag of [undefined, "", "false", "TRUE", "1", " true", "true "]) {
  test(`refuses flag ${JSON.stringify(flag)} before API access`, async () => {
    await assert.rejects(
      checkProductionGate({ ...enabled, PRODUCTION_DEPLOY_ENABLED: flag }, noNetwork),
      /deployment disabled/,
    );
  });
}
for (const override of [
  { GITHUB_EVENT_NAME: "push" },
  { GITHUB_EVENT_NAME: "pull_request" },
  { GITHUB_REF: "refs/heads/feature" },
  { GITHUB_REF: "refs/heads/main" },
  { GITHUB_REF: "refs/heads/production-x" },
  { GITHUB_REF: "refs/tags/v2026.1228.0" },
]) {
  test(`refuses non-manual or untagged request ${JSON.stringify(override)}`, async () => {
    await assert.rejects(
      checkProductionGate({ ...enabled, ...override }, noNetwork),
      /workflow_dispatch on a production- tag/,
    );
  });
}

test("CLI exits nonzero with an unset flag and no credentials", () => {
  const result = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs"], {
    env: {
      PRODUCTION_DEPLOY_ENABLED: "",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/tags/production-20261228-050000",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deployment disabled/);
});

for (const status of [401, 403, 404, 500]) {
  test(`fails closed when Environment API returns ${status}`, async () => {
    await assert.rejects(
      checkProductionGate(enabled, async () => ({ ok: false, status })),
      new RegExp(`HTTP ${status}`),
    );
  });
}

test("fails closed when Environment API is unavailable", async () => {
  await assert.rejects(
    checkProductionGate(enabled, async () => {
      throw new Error("network unavailable");
    }),
    /network unavailable/,
  );
});

test("requires a production Environment with reviewers and no self-review", () => {
  for (const environment of [
    { name: "production", protection_rules: [] },
    { ...protectedEnvironment, name: "staging" },
    { name: "production", protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
    {
      name: "production",
      protection_rules: [
        { type: "required_reviewers", reviewers: [{ type: "Team" }], prevent_self_review: false },
      ],
    },
  ]) {
    assert.throws(() => assertProductionProtection(environment), /required reviewers/);
  }
});

const dispatchSha = "a".repeat(40);
const otherSha = "b".repeat(40);
function ciEvidence(sha = dispatchSha) {
  const run = {
    id: 42,
    run_attempt: 1,
    head_sha: sha,
    head_branch: "main",
    event: "push",
    path: ".github/workflows/ci.yml",
    head_repository: { full_name: "fixture/repo" },
    status: "completed",
    conclusion: "success",
  };
  return {
    runs: { total_count: 1, workflow_runs: [structuredClone(run)] },
    jobs: {
      total_count: 2,
      jobs: ["a11y", "check"].map((name) => ({
        name,
        run_id: run.id,
        run_attempt: run.run_attempt,
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      })),
    },
    current: structuredClone(run),
  };
}
function stubProductionApi(evidence, seen = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/environments/production")) {
      seen.environment = (seen.environment ?? 0) + 1;
      return Response.json(protectedEnvironment);
    }
    if (/\/commits\/[0-9a-f]{40}$/.test(parsed.pathname)) {
      return Response.json({ commit: { committer: { date: "2025-12-01T00:00:00Z" } } });
    }
    if (parsed.pathname.endsWith("/workflows/e2e-staging.yml/runs")) {
      return Response.json({ total_count: 0, workflow_runs: [] });
    }
    seen.ci = (seen.ci ?? 0) + 1;
    if (parsed.pathname.endsWith("/workflows/ci.yml/runs")) {
      assert.equal(parsed.searchParams.get("head_sha"), dispatchSha);
      assert.equal(parsed.searchParams.get("branch"), "main");
      assert.equal(parsed.searchParams.get("event"), "push");
      return Response.json(evidence.runs);
    }
    if (parsed.pathname.endsWith("/runs/42/jobs")) {
      return Response.json(evidence.jobs);
    }
    if (parsed.pathname.endsWith("/runs/42")) {
      return Response.json(evidence.current);
    }
    assert.fail(`unexpected production gate API path ${parsed.pathname}`);
  };
}
const greenEnv = { ...enabled, GITHUB_SHA: otherSha, DEPLOY_SHA: dispatchSha };
function checkGreen(evidence, seen = {}, env = greenEnv, options = { checkoutSha: dispatchSha }) {
  return checkProductionGate(env, stubProductionApi(evidence, seen), options);
}

test("allows only an enabled main dispatch with verified protection and green exact-SHA CI", async () => {
  const seen = {};
  const firstAttempt = ciEvidence();
  delete firstAttempt.jobs.jobs[0].run_attempt;
  const evidence = await checkGreen(firstAttempt, seen);
  assert.deepEqual(evidence, { sha: dispatchSha, runId: 42, runAttempt: 1 });
  assert.equal(seen.environment, 1);
  assert.equal(seen.ci, 3);
});

const productionEnvironmentLimit = 64 * 1024;

test("production Environment response at exactly 64 KiB advances to CI", async () => {
  const body = JSON.stringify(protectedEnvironment).padEnd(productionEnvironmentLimit);
  assert.equal(Buffer.byteLength(body), productionEnvironmentLimit);
  const seen = {};
  const evidence = await checkProductionGate(greenEnv, async () => new Response(body), {
    checkoutSha: dispatchSha,
    fetchCi: stubProductionApi(ciEvidence(), seen),
  });
  assert.deepEqual(evidence, { sha: dispatchSha, runId: 42, runAttempt: 1 });
  assert.equal(seen.ci, 3);
});

test("oversized production Environment response cancels before further API calls", async () => {
  const protection = new TextEncoder().encode(JSON.stringify(protectedEnvironment));
  const padding = new Uint8Array(productionEnvironmentLimit + 1 - protection.byteLength);
  const chunks = [protection, padding.fill(0x20)];
  let reads = 0;
  let cancelled = false;
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          const chunk = chunks[reads++];
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { "Content-Length": String(protection.byteLength) } },
  );
  const seen = [];
  await assert.rejects(
    checkProductionGate(
      greenEnv,
      async (url) => {
        seen.push(new URL(url).pathname);
        return response;
      },
      { checkoutSha: dispatchSha },
    ),
    { message: "Cannot verify production Environment protection (response exceeds 64 KiB)" },
  );
  assert.deepEqual(seen, ["/repos/fixture/repo/environments/production"]);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
});

test("unreadable production Environment response fails with a sanitized error", async () => {
  const responses = [
    new Response(null),
    new Response("synthetic provider diagnostic"),
    new Response(
      new ReadableStream({
        pull() {
          throw new Error("synthetic stream diagnostic");
        },
      }),
    ),
  ];
  for (const response of responses) {
    await assert.rejects(
      checkProductionGate(greenEnv, async () => response, {
        checkoutSha: dispatchSha,
        fetchCi: noNetwork,
      }),
      { message: "Cannot verify production Environment protection (unreadable JSON response)" },
    );
  }
});

for (const [name, pattern, mutate] of [
  [
    "red CI",
    /Full CI has not completed successfully/,
    (evidence) => {
      evidence.runs.workflow_runs[0].conclusion = "failure";
    },
  ],
  [
    "pending CI",
    /Full CI has not completed successfully/,
    (evidence) => {
      evidence.runs.workflow_runs[0].status = "in_progress";
    },
  ],
  [
    "missing CI",
    /Missing or ambiguous exact-SHA CI evidence/,
    (evidence) => {
      evidence.runs = { total_count: 0, workflow_runs: [] };
    },
  ],
  [
    "ambiguous CI",
    /Missing or ambiguous exact-SHA CI evidence/,
    (evidence) => {
      evidence.runs.total_count = 2;
      evidence.runs.workflow_runs.push(structuredClone(evidence.runs.workflow_runs[0]));
    },
  ],
  [
    "missing check job",
    /Missing or ambiguous check job/,
    (evidence) => {
      evidence.jobs.jobs.pop();
      evidence.jobs.total_count = 1;
    },
  ],
  [
    "rerun between reads",
    /CI changed while checking evidence/,
    (evidence) => {
      evidence.current.run_attempt = 2;
    },
  ],
]) {
  test(`${name} refuses production deployment`, async () => {
    const evidence = ciEvidence();
    mutate(evidence);
    await assert.rejects(checkGreen(evidence), pattern);
  });
}

test("checkout/dispatch SHA mismatch refuses production deployment", async () => {
  await assert.rejects(
    checkGreen(ciEvidence(), {}, greenEnv, { checkoutSha: otherSha }),
    /Checkout does not match deployment SHA/,
  );
});

const repoText = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const kitPair = () => ({
  root: repoText("../wrangler.jsonc"),
  kit: readWranglerConfig(repoText("../web/wrangler.production.jsonc")),
});

test("production uploads and deployments enable Workers Issues", () => {
  const { root, kit } = kitPair();
  for (const config of [
    productionKitConfig(kit),
    readWranglerConfig(root).env.production,
    readWranglerConfig(repoText("../wrangler.jobs.jsonc")).env.production,
    readWranglerConfig(repoText("../tail/wrangler.jsonc")).env.production,
  ]) {
    assert.equal(config.observability.issues?.enabled, true, config.name);
  }
});

test("Mailflare production release settings", () => {
  const result = spawnSync("python3", ["-B", "-m", "unittest", "release_test"], {
    cwd: new URL("../integrations/mailflare/", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("the reviewed Kit candidate passes; drift in name, flags, crons or bindings refuses", () => {
  const { root, kit } = kitPair();
  assert.doesNotThrow(() => assertKitProductionCandidate(root, JSON.stringify(kit)));
  const cases = [
    [(kit) => Object.assign(kit, { name: "two-web-next" }), /two-web-next-production/],
    ...KIT_ROUTE_FLAGS.map((flag) => [(kit) => (kit.vars[flag] = "true"), new RegExp(flag)]),
    [(kit) => (kit.vars.KIT_ROUTE_HOME = false), /KIT_ROUTE_HOME/],
    [(kit) => (kit.triggers.crons = ["*/10 * * * *"]), /empty crons/],
    [(kit) => (kit.routes = [{ pattern: "togetherweown.com" }]), /routes/],
    [(kit) => (kit.workers_dev = true), /workers.dev/],
    [(kit) => (kit.preview_urls = true), /preview URLs/],
    [(kit) => delete kit.preview_urls, /preview URLs/],
    [(kit) => (kit.hyperdrive[0].id = "f".repeat(32)), /hyperdrive bindings/],
    [(kit) => (kit.queues.consumers = [{ queue: "q" }]), /queues bindings/],
    [(kit) => delete kit.tail_consumers, /tail_consumers bindings/],
    [(kit) => (kit.kv_namespaces = [{ binding: "KV", id: "x" }]), /kv_namespaces bindings/],
    [(kit) => (kit.send_email = [{ name: "EMAIL" }]), /unreviewed config section send_email/],
    [(kit) => (kit.assets.binding = "STATIC"), /assets settings/],
    [(kit) => (kit.assets.directory = "./public"), /assets settings/],
    [(kit) => delete kit.assets.run_worker_first, /assets settings/],
    [(kit) => (kit.assets.run_worker_first = "true"), /assets settings/],
    [(kit) => (kit.assets.run_worker_first = ["/*", "!/_app/*"]), /assets settings/],
    [(kit) => (kit.assets.run_worker_first = "false"), /assets settings/],
    [(kit) => (kit.assets.html_handling = "none"), /assets settings/],
    [
      (kit) =>
        Object.assign(kit.assets, {
          run_worker_first: false,
          not_found_handling: "single-page-application",
        }),
      /assets settings/,
    ],
    [(kit) => (kit.vars.APP_URL = "https://example.com"), /var APP_URL/],
    [(kit) => delete kit.vars.DISCORD_MODERATOR_ROLE_IDS, /var DISCORD_MODERATOR_ROLE_IDS/],
  ];
  for (const [mutate, message] of cases) {
    const { root, kit } = kitPair();
    mutate(kit);
    assert.throws(() => assertKitProductionCandidate(root, JSON.stringify(kit)), message);
  }
  for (const run_worker_first of [true, false]) {
    const pair = kitPair();
    pair.kit.assets.run_worker_first = run_worker_first;
    assert.doesNotThrow(() => assertKitProductionCandidate(pair.root, JSON.stringify(pair.kit)));
  }
});

test("--kit-candidate CLI checks the working-directory checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-kit-"));
  try {
    const script = fileURLToPath(new URL("./production-deploy-gate.mjs", import.meta.url));
    const { root, kit } = kitPair();
    mkdirSync(join(dir, "web"));
    mkdirSync(join(dir, "test/fixtures"), { recursive: true });
    cpSync(fileURLToPath(new URL("../public", import.meta.url)), join(dir, "public"), {
      recursive: true,
    });
    cpSync(
      fileURLToPath(new URL("../test/fixtures/route-inventory.json", import.meta.url)),
      join(dir, "test/fixtures/route-inventory.json"),
    );
    mkdirSync(join(dir, "web/src/routes/deals"), { recursive: true });
    writeFileSync(join(dir, "wrangler.jsonc"), root);
    writeFileSync(join(dir, "web/wrangler.production.jsonc"), JSON.stringify(kit));
    const run = () =>
      spawnSync(process.execPath, [script, "--kit-candidate"], { cwd: dir, encoding: "utf8" });
    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /matches root env.production/);
    kit.vars.KIT_ROUTE_ARCHIVE = "true";
    writeFileSync(join(dir, "web/wrangler.production.jsonc"), JSON.stringify(kit));
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /::error::Kit candidate KIT_ROUTE_ARCHIVE/);

    kit.vars.KIT_ROUTE_ARCHIVE = "false";
    kit.assets.run_worker_first = false;
    writeFileSync(join(dir, "web/wrangler.production.jsonc"), JSON.stringify(kit));
    for (const [file, message] of [
      ["robots.txt", /would shadow the route \/robots\.txt/],
      ["about.html", /not a reviewed static type/],
      ["api/missing.txt", /inside the Worker namespace \/api/],
      ["deals/offer.css", /inside the Worker namespace \/deals/],
    ]) {
      mkdirSync(dirname(join(dir, "public", file)), { recursive: true });
      writeFileSync(join(dir, "public", file), "");
      const shadow = run();
      assert.equal(shadow.status, 1, shadow.stdout);
      assert.match(shadow.stderr, /::error::Kit candidate assets settings are unsafe/);
      assert.match(shadow.stderr, message);
      rmSync(join(dir, "public", file.split("/")[0]), { recursive: true });
    }
    mkdirSync(join(dir, "web/static"));
    const staticDir = run();
    assert.equal(staticDir.status, 1, staticDir.stdout);
    assert.match(staticDir.stderr, /web\/static is not edge-reviewed/);
    rmSync(join(dir, "web/static"), { recursive: true });
    assert.equal(run().status, 0);

    kit.assets.run_worker_first = ["/*"];
    writeFileSync(join(dir, "web/wrangler.production.jsonc"), JSON.stringify(kit));
    const badAssets = run();
    assert.equal(badAssets.status, 1, badAssets.stdout);
    assert.match(badAssets.stderr, /::error::Kit candidate assets settings/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sentinel = "00000000000000000000000000000000";
const provisionedId = "11111111111111111111111111111111";
const targetConfig = (hyperdrive) => JSON.stringify({ env: { production: { hyperdrive } } });

test("placeholder Hyperdrive refuses live deployment with fixture-only IDs", () => {
  assert.throws(
    () =>
      assertProductionTarget(
        targetConfig([
          { binding: "DB", id: sentinel },
          { binding: "BOT_DB", id: provisionedId },
        ]),
      ),
    /still a placeholder/,
  );
  assert.throws(
    () =>
      assertProductionTarget(
        targetConfig([
          { binding: "DB", id: provisionedId },
          { binding: "BOT_DB", id: sentinel },
        ]),
      ),
    /still a placeholder/,
  );
  assert.doesNotThrow(() =>
    assertProductionTarget(
      targetConfig([
        { binding: "DB", id: provisionedId },
        { binding: "BOT_DB", id: provisionedId },
      ]),
    ),
  );
});

for (const comment of ["/* inline comment */", "// line comment\n"]) {
  test(`JSONC comments cannot hide the production placeholder (${JSON.stringify(comment)})`, () => {
    const config = `{"env":{"production":{"hyperdrive":[{"binding":"DB","id":${comment}"${sentinel}",},],},},}`;
    assert.throws(() => assertProductionTarget(config), /still a placeholder/);
  });
}

test("provisioned production DB ignores historical comments, unrelated zero IDs and quoted strings", () => {
  const config = `{
    // Historical placeholder: "id": "${sentinel}"
    /* "id": "${sentinel}" */
    "hyperdrive": [{"binding":"DB","id":"${sentinel}"}],
    "vars": {"APP_URL":"https://fixture.example/path//kept", "NOTE":${JSON.stringify(`historical "id": "${sentinel}" /* kept */ ,}`)}},
    "env": {"production": {"hyperdrive": [
      {"binding":"OTHER","id":"${sentinel}"},
      {"binding":"DB","id":/* reviewed replacement */"${provisionedId}",},
      {"binding":"BOT_DB","id":"${provisionedId}",},
    ],},},
  }`;
  const parsed = readWranglerConfig(config);
  assert.equal(parsed.vars.APP_URL, "https://fixture.example/path//kept");
  assert.equal(parsed.vars.NOTE, `historical "id": "${sentinel}" /* kept */ ,}`);
  assert.doesNotThrow(() => assertProductionTarget(config));
});

for (const hyperdrive of [
  undefined,
  null,
  {},
  [],
  [{ binding: "OTHER", id: provisionedId }],
  [{ binding: "DB" }],
  [{ binding: "DB", id: null }],
  [{ binding: "DB", id: [provisionedId] }],
  [{ binding: "DB", id: "not-an-id" }],
  [{ binding: "DB", id: `${provisionedId}0` }],
  [{ binding: "DB", id: ` ${provisionedId}` }],
  [
    { binding: "DB", id: provisionedId },
    { binding: "DB", id: provisionedId },
  ],
]) {
  test(`refuses missing, invalid or duplicate production DB bindings (${JSON.stringify(hyperdrive)})`, () => {
    assert.throws(() => assertProductionTarget(targetConfig(hyperdrive)), /one valid id/);
  });
}

for (const botBinding of [
  undefined,
  null,
  {},
  [],
  [{ binding: "OTHER", id: provisionedId }],
  [{ binding: "BOT_DB" }],
  [{ binding: "BOT_DB", id: null }],
  [{ binding: "BOT_DB", id: [provisionedId] }],
  [{ binding: "BOT_DB", id: "not-an-id" }],
  [{ binding: "BOT_DB", id: `${provisionedId}0` }],
  [{ binding: "BOT_DB", id: ` ${provisionedId}` }],
  [
    { binding: "BOT_DB", id: provisionedId },
    { binding: "BOT_DB", id: provisionedId },
  ],
]) {
  test(`refuses missing, invalid or duplicate production BOT_DB bindings (${JSON.stringify(botBinding)})`, () => {
    const hyperdrive = [{ binding: "DB", id: provisionedId }];
    if (Array.isArray(botBinding)) hyperdrive.push(...botBinding);
    else if (botBinding !== undefined) hyperdrive.push(botBinding);
    assert.throws(() => assertProductionTarget(targetConfig(hyperdrive)), /BOT_DB.*one valid id/);
  });
}

for (const config of [
  "{}",
  '{"hyperdrive":[{"binding":"DB","id":"11111111111111111111111111111111"}]}',
  '{"env":{"staging":{"hyperdrive":[{"binding":"DB","id":"11111111111111111111111111111111"}]}}}',
]) {
  test(`refuses configs without an explicit production DB (${config})`, () => {
    assert.throws(() => assertProductionTarget(config), /one valid id/);
  });
}

for (const config of [
  '{"env":',
  "/* unterminated",
  `${targetConfig([{ binding: "DB", id: provisionedId }])} trailing`,
]) {
  test(`malformed JSONC fails closed (${config})`, () => {
    assert.throws(() => assertProductionTarget(config), SyntaxError);
  });
}

function assertIsolatedBindings(config, jobsConfig) {
  const production = config.env.production;
  assert.notEqual(production.name, config.name);
  assert.equal(production.workers_dev, false);
  assert.equal(production.preview_urls, false);
  assert.deepEqual(production.routes, [{ pattern: "togetherweown.com", custom_domain: true }]);
  assert.equal(production.vars.APP_URL, "https://togetherweown.com");
  assert.equal(production.vars.QA_AUTH_TOKEN, undefined);
  assert.notEqual(production.hyperdrive[0].id, config.hyperdrive[0].id);
  const jobsProduction = jobsConfig.env.production;
  assert.deepEqual(config.triggers, { crons: [] });
  assert.deepEqual(production.triggers, { crons: [] });
  assert.deepEqual(production.queues.consumers ?? [], []);
  assert.deepEqual(jobsProduction.triggers, { crons: ["*/10 * * * *", "0 0 * * *"] });
  const stagingQueues = config.queues.producers.map((producer) => producer.queue);
  for (const producer of production.queues.producers) {
    assert.ok(!stagingQueues.includes(producer.queue));
    assert.ok(
      jobsProduction.queues.consumers.some((consumer) => consumer.queue === producer.queue),
    );
  }
}

test("actual production config retains isolated bindings before and after sentinel replacement", () => {
  const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const config = readWranglerConfig(text);
  const jobsText = readFileSync(new URL("../wrangler.jobs.jsonc", import.meta.url), "utf8");
  const jobsConfig = readWranglerConfig(jobsText);
  assertIsolatedBindings(config, jobsConfig);
  const provisioned = structuredClone(config);
  provisioned.env.production.hyperdrive[0].id = "11111111111111111111111111111111";
  assertIsolatedBindings(provisioned, jobsConfig);
  assert.doesNotThrow(() => assertProductionTarget(JSON.stringify(provisioned)));
});

function assertProductionHyperdrivePlaceholderCommentMatchesId(text) {
  const config = readWranglerConfig(text);
  const id = config.env?.production?.hyperdrive?.find((entry) => entry?.binding === "DB")?.id;
  assert.equal(typeof id, "string");

  const productionStart = text.search(/"production"\s*:\s*\{/);
  assert.ok(productionStart >= 0);
  const hyperdriveOffset = text.slice(productionStart).search(/"hyperdrive"\s*:/);
  assert.ok(hyperdriveOffset >= 0);
  const hyperdriveStart = productionStart + hyperdriveOffset;
  const lines = text.slice(productionStart, hyperdriveStart).trimEnd().split(/\r?\n/);
  const comments = [];
  while (lines.at(-1)?.trimStart().startsWith("//")) {
    comments.unshift(lines.pop().trim());
  }
  const resourceCommentIndex = comments.findIndex(
    (line) => /hyperdrive/i.test(line) && /two-web-next-production/i.test(line),
  );
  assert.ok(resourceCommentIndex >= 0, "production Hyperdrive comment must identify its resource");
  const productionHyperdriveComment = comments.slice(resourceCommentIndex).join(" ");
  const placeholderHyperdriveComment = /placeholder/i.test(productionHyperdriveComment);
  assert.equal(
    placeholderHyperdriveComment,
    id === sentinel,
    id === sentinel
      ? "the production sentinel comment must identify the placeholder Hyperdrive"
      : "a provisioned production Hyperdrive comment must not call its id a placeholder",
  );
}

test("checked-in production Hyperdrive uses placeholder wording only for the sentinel id", () => {
  const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assertProductionHyperdrivePlaceholderCommentMatchesId(text);

  for (const unrelated of [
    "// PLACEHOLDER: unrelated queue setting",
    "// PLACEHOLDER: hyperdrive timeout tuning for queues",
    "// PLACEHOLDER: production hyperdrive timeout tuning for queues",
  ]) {
    const withUnrelatedPlaceholder = text.replace(
      "// Production Hyperdrive for the separately named two-web-next-production",
      `${unrelated}\n      // Production Hyperdrive for the separately named two-web-next-production`,
    );
    assertProductionHyperdrivePlaceholderCommentMatchesId(withUnrelatedPlaceholder);
  }

  const reformattedKeys = text
    .replace('"production": {', '"production" : {')
    .replace('"hyperdrive":', '"hyperdrive" :')
    .replace('"id": "', '"id" : "');
  assertProductionHyperdrivePlaceholderCommentMatchesId(reformattedKeys);

  const productionStart = text.search(/"production"\s*:\s*\{/);
  const hyperdriveOffset = text.slice(productionStart).search(/"hyperdrive"\s*:/);
  const hyperdriveStart = productionStart + hyperdriveOffset;
  const idMatch = /"id"\s*:\s*"/.exec(text.slice(hyperdriveStart));
  assert.ok(idMatch);
  const idStart = hyperdriveStart + idMatch.index + idMatch[0].length;
  const idEnd = text.indexOf('"', idStart);
  const sentinelWithProvisionedComment = `${text.slice(0, idStart)}${sentinel}${text.slice(idEnd)}`;
  assert.throws(
    () => assertProductionHyperdrivePlaceholderCommentMatchesId(sentinelWithProvisionedComment),
    /production sentinel comment must identify the placeholder Hyperdrive/,
  );

  const placeholderOnProvisionedId = text.replace(
    "// Production Hyperdrive for the separately named two-web-next-production",
    "// PLACEHOLDER: replace with the separately provisioned two-web-next-production Hyperdrive",
  );
  assert.throws(
    () => assertProductionHyperdrivePlaceholderCommentMatchesId(placeholderOnProvisionedId),
    /provisioned production Hyperdrive comment must not call its id a placeholder/,
  );
});

test("preserves the owner exception for admin bypass without relaxing self-review protection", () => {
  for (const can_admins_bypass of [true, false]) {
    const environment = { ...protectedEnvironment, can_admins_bypass };
    assert.doesNotThrow(() => assertProductionProtection(environment));
    assert.throws(
      () =>
        assertProductionProtection({
          ...environment,
          protection_rules: [{ ...environment.protection_rules[0], prevent_self_review: false }],
        }),
      /required reviewers/,
    );
  }
});

const credentials = {
  CLOUDFLARE_API_TOKEN: "fixture-only",
  CLOUDFLARE_ACCOUNT_ID: "fixture-account",
};
for (const key of Object.keys(credentials)) {
  for (const value of [undefined, "", "   "]) {
    test(`refuses missing/empty production credential ${key}=${JSON.stringify(value)}`, () => {
      assert.throws(
        () => assertProductionCredentials({ ...credentials, [key]: value }),
        /Production-only Cloudflare credentials/,
      );
    });
  }
}

for (const value of [
  undefined,
  "",
  "   ",
  "not-a-version",
  "12345678-1234-1234-1234-123456789abc\n",
  " 12345678-1234-1234-1234-123456789abc",
  "12345678-1234-1234-1234-123456789abc ",
  "12345678_1234_1234_1234_123456789abc",
  "12345678123412341234123456789abc",
  "{12345678-1234-1234-1234-123456789abc}",
  "ABCDEF12-1234-1234-1234-123456789ABC",
  "12345678-1234-1234-1234-123456789abc; printf HARMLESS",
  "$(printf HARMLESS)",
  "`printf HARMLESS`",
  "12345678-1234-1234-1234-123456789abc || true",
  "12345678-1234-1234-1234-123456789abc$HOME",
  "12345678-1234-1234-1234-123456789abc*",
]) {
  test(`refuses rollback version_id ${JSON.stringify(value)}`, () => {
    assert.throws(() => assertRollbackVersionId(value), /Rollback version_id/);
  });
}

test("accepts only a lowercase Worker Version UUID", () => {
  assert.doesNotThrow(() => assertRollbackVersionId("12345678-1234-1234-1234-123456789abc"));
});

test("version-id CLI fails closed without network access and never echoes the value", () => {
  const hostile = "12345678-1234-1234-1234-123456789abc; printf CREDENTIAL_MARKER";
  const rejected = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", "--version-id"], {
    env: { ROLLBACK_VERSION_ID: hostile },
    encoding: "utf8",
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Rollback version_id/);
  assert.ok(!rejected.stdout.includes("CREDENTIAL_MARKER"));
  assert.ok(!rejected.stderr.includes("CREDENTIAL_MARKER"));
  const accepted = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", "--version-id"], {
    env: { ROLLBACK_VERSION_ID: "12345678-1234-1234-1234-123456789abc" },
    encoding: "utf8",
  });
  assert.equal(accepted.status, 0);
});

test("credential CLI fails closed without printing credentials or accessing the API", () => {
  const missing = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", "--credentials"], {
    env: { CLOUDFLARE_API_TOKEN: credentials.CLOUDFLARE_API_TOKEN },
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Production-only Cloudflare credentials/);
  assert.ok(!missing.stderr.includes(credentials.CLOUDFLARE_API_TOKEN));
  const present = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", "--credentials"], {
    env: credentials,
    encoding: "utf8",
  });
  assert.equal(present.status, 0);
  assert.ok(!present.stdout.includes(credentials.CLOUDFLARE_API_TOKEN));
  assert.ok(!present.stdout.includes(credentials.CLOUDFLARE_ACCOUNT_ID));
});

test("help CLI prints usage without running the gate or touching GITHUB_OUTPUT", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-help-"));
  const output = join(dir, "github-output");
  const result = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", "--help"], {
    env: { GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: node ci\/production-deploy-gate\.mjs/);
  for (const flag of [
    "--credentials",
    "--version-id",
    "--rollback",
    "--already-live",
    "--check-migrations",
    "--ordinary-renderer",
  ]) {
    assert.ok(result.stdout.includes(flag), flag);
  }
  assert.doesNotMatch(result.stdout, /--manual-rollback/);
  assert.equal(result.stderr, "");
  assert.ok(!existsSync(output));
});

for (const flag of ["--bogus", "--check-migration", "--manual-rollback"]) {
  test(`unknown flag ${flag} refuses with usage instead of running the gate`, () => {
    const result = spawnSync(process.execPath, ["ci/production-deploy-gate.mjs", flag], {
      env: {},
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: node ci\/production-deploy-gate\.mjs/);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes("::error::"));
    assert.ok(!result.stderr.match(/deployment disabled/));
  });
}

test("the release admits a route-free Alerts Worker with logging and no automatic tracing", () => {
  const config = readWranglerConfig(repoText("../tail/wrangler.jsonc"));
  assert.doesNotThrow(() => assertAlertsTarget(config));
  for (const change of invalidTargets(config.name)) {
    const production = { ...config.env.production, ...change };
    assert.throws(() => assertAlertsTarget({ ...config, env: { production } }), /route-free/);
  }
});

test("Alerts mutation verifies the serving pin, pager, candidate tag and previous rollback version", () => {
  for (const { fixture, pins, error, calls } of mutationCases) {
    const { run, calls: observed } = wranglerFixture(fixture);
    const mutate = () => updateAlerts(pins, run, () => {});
    if (error) assert.throws(mutate, error);
    else assert.doesNotThrow(mutate);
    assert.deepEqual(observed, calls);
  }
});

const autoEnvironment = {
  name: "production",
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: [{ type: "branch_policy" }],
};
const tipSha = "c".repeat(40);
function stagingRun(file, id, overrides = {}) {
  return {
    id,
    head_sha: tipSha,
    display_title:
      file === "deploy.yml" ? `deploy ${dispatchSha}` : `e2e-staging deploy ${dispatchSha}`,
    head_branch: "main",
    path: `.github/workflows/${file}`,
    head_repository: { full_name: "fixture/repo" },
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}
function stagingEvidence() {
  return {
    "deploy.yml": [stagingRun("deploy.yml", 100)],
    "e2e-staging.yml": [stagingRun("e2e-staging.yml", 200)],
  };
}
function qualitySteps(conclusions = {}) {
  return stagingQualitySteps.map((name) => ({ name, conclusion: conclusions[name] ?? "success" }));
}
function qualityJob(overrides = {}) {
  return { name: stagingQualityJob, conclusion: "success", steps: qualitySteps(), ...overrides };
}
function e2eJobs(journeys = "success") {
  return [{ name: "staging-journeys", conclusion: journeys }, qualityJob()];
}
function withQuality(quality) {
  return { 200: [{ name: "staging-journeys", conclusion: "success" }, quality] };
}
function stubAutoApi(staging, environment = autoEnvironment, seen = {}) {
  const ci = stubProductionApi(ciEvidence());
  return async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/environments/production")) {
      seen.environment = (seen.environment ?? 0) + 1;
      return Response.json(environment);
    }
    if (/\/commits\/[0-9a-f]{40}$/.test(parsed.pathname)) {
      return Response.json({ commit: { committer: { date: "2025-12-01T00:00:00Z" } } });
    }
    for (const file of ["deploy.yml", "e2e-staging.yml"]) {
      if (parsed.pathname.endsWith(`/workflows/${file}/runs`)) {
        seen[file] = (seen[file] ?? 0) + 1;
        assert.equal(parsed.searchParams.get("head_sha"), null);
        assert.equal(parsed.searchParams.get("branch"), "main");
        const page = Number(parsed.searchParams.get("page"));
        const size = Number(parsed.searchParams.get("per_page"));
        const runs = staging[file] ?? [];
        return Response.json({
          total_count: runs.length,
          workflow_runs: runs.slice((page - 1) * size, page * size),
        });
      }
    }
    const jobsOf = parsed.pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
    if (jobsOf && (staging["e2e-staging.yml"] ?? []).some((run) => String(run.id) === jobsOf)) {
      const jobs = staging.jobs?.[jobsOf] ?? e2eJobs(staging.journeys?.[jobsOf]);
      return Response.json({ jobs });
    }
    return ci(url, init);
  };
}
const autoEnv = { ...greenEnv, PRODUCTION_AUTO_APPROVE: "true" };
function checkAuto(staging, environment, seen) {
  return checkProductionGate(autoEnv, stubAutoApi(staging, environment, seen), {
    checkoutSha: dispatchSha,
  });
}

test("auto-approve passes without reviewers when CI, staging deploy and e2e-staging are green on the SHA", async () => {
  const seen = {};
  const evidence = await checkAuto(stagingEvidence(), autoEnvironment, seen);
  assert.equal(evidence.autoApprove, true);
  assert.equal(evidence.sha, dispatchSha);
  assert.deepEqual(evidence.staging, [
    { workflow: "deploy.yml", runId: 100 },
    { workflow: "e2e-staging.yml", runId: 200 },
  ]);
  assert.equal(seen["deploy.yml"], 1);
  assert.equal(seen["e2e-staging.yml"], 1);
});

test("promotion callers require a complete e2e-staging history", async (t) => {
  const staging = stagingEvidence();
  staging["e2e-staging.yml"][0].id = 300;
  const filler = Array.from({ length: 100 }, (_, i) =>
    stagingRun("e2e-staging.yml", 299 - i, {
      display_title: `e2e-staging deploy ${otherSha}`,
      conclusion: "cancelled",
    }),
  );
  const history = [...staging["e2e-staging.yml"], ...filler];
  const firstPage = { total_count: history.length, workflow_runs: history.slice(0, 100) };
  const lastPage = { total_count: history.length, workflow_runs: history.slice(100) };
  const listings = {
    "complete history": [firstPage, lastPage],
    "short first page": [{ ...firstPage, workflow_runs: history.slice(0, 99) }],
    "short last page": [
      { ...firstPage, total_count: 102 },
      { ...lastPage, total_count: 102 },
    ],
    "too many rows for the count": [{ ...firstPage, total_count: 99 }],
    "count decreases to match the returned rows": [{ ...firstPage, total_count: 102 }, lastPage],
    "a repeated run from an earlier page": [firstPage, { ...lastPage, workflow_runs: [filler[0]] }],
    "a missing run ID": [firstPage, { ...lastPage, workflow_runs: [{}] }],
    "a zero run ID": [firstPage, { ...lastPage, workflow_runs: [{ id: 0 }] }],
    "an unsafe run ID": [
      firstPage,
      { ...lastPage, workflow_runs: [{ id: Number.MAX_SAFE_INTEGER + 1 }] },
    ],
    "a missing count": [{ workflow_runs: firstPage.workflow_runs }],
    "a string count": [{ ...firstPage, total_count: "101" }],
    "a negative count": [{ total_count: -1, workflow_runs: [] }],
    "a missing run list": [{ total_count: 0 }],
    "a non-array run list": [{ total_count: 0, workflow_runs: { length: 0 } }],
  };
  const checkout = { checkoutSha: dispatchSha };
  const scheduledEnv = { ...autoEnv, GITHUB_EVENT_NAME: "schedule" };
  const callers = {
    "automatic candidate resolver": (fetchImpl) =>
      resolvePromotionSha({
        repository: autoEnv.GITHUB_REPOSITORY,
        token: autoEnv.GITHUB_TOKEN,
        fetchImpl,
        log: () => {},
      }),
    "automatic production gate": async (fetchImpl) =>
      (await checkProductionGate(scheduledEnv, fetchImpl, checkout)).sha,
    "reviewer production gate": async (fetchImpl) =>
      (await checkProductionGate(greenEnv, fetchImpl, checkout)).sha,
  };
  for (const [caller, check] of Object.entries(callers)) {
    for (const [name, pages] of Object.entries(listings)) {
      await t.test(`${caller}: ${name}`, async () => {
        const api = stubAutoApi(
          { ...staging, "e2e-staging.yml": history },
          caller === "reviewer production gate" ? protectedEnvironment : autoEnvironment,
        );
        const historyPages = [];
        const verdict = check((url, init) => {
          const { pathname, searchParams } = new URL(url);
          if (pathname.endsWith("/workflows/e2e-staging.yml/runs") && searchParams.has("created")) {
            assert.equal(searchParams.get("per_page"), "100");
            const page = Number(searchParams.get("page"));
            historyPages.push(page);
            assert.ok(
              page > 0 && page <= pages.length,
              `unexpected e2e-staging history page ${page}`,
            );
            return Response.json(pages[page - 1]);
          }
          return api(url, init);
        });
        if (name === "complete history") {
          assert.equal(await verdict, dispatchSha);
        } else {
          await assert.rejects(verdict, /Cannot prove whole e2e-staging history/);
        }
        assert.deepEqual(
          historyPages,
          pages.map((_, i) => i + 1),
        );
      });
    }
  }
});

for (const [name, pattern, mutate] of [
  [
    "no staging deploy",
    /Missing or incomplete exact-SHA deploy\.yml/,
    (s) => (s["deploy.yml"] = []),
  ],
  [
    "no e2e-staging",
    /Missing or incomplete exact-SHA e2e-staging\.yml/,
    (s) => (s["e2e-staging.yml"] = []),
  ],
  [
    "failed e2e-staging",
    /Latest e2e-staging\.yml run on the deployment SHA is not successful/,
    (s) => (s["e2e-staging.yml"][0].conclusion = "failure"),
  ],
  [
    "older success but newer failure",
    /Latest e2e-staging\.yml run/,
    (s) => s["e2e-staging.yml"].push(stagingRun("e2e-staging.yml", 201, { conclusion: "failure" })),
  ],
  [
    "staging deploy still running",
    /Latest deploy\.yml run/,
    (s) =>
      s["deploy.yml"].push(
        stagingRun("deploy.yml", 101, { status: "in_progress", conclusion: null }),
      ),
  ],
  [
    "evidence for another SHA",
    /Missing or incomplete exact-SHA deploy\.yml/,
    (s) => (s["deploy.yml"][0].display_title = `deploy ${otherSha}`),
  ],
  [
    "a manual e2e-staging run (tests whatever staging serves)",
    /Missing or incomplete exact-SHA e2e-staging\.yml/,
    (s) => (s["e2e-staging.yml"][0].display_title = `e2e-staging ${dispatchSha}`),
  ],
  [
    "e2e-staging that skipped its journeys",
    /e2e-staging\.yml run 200 did not pass staging-journeys/,
    (s) => (s.journeys = { 200: "skipped" }),
  ],
  [
    "e2e-staging with no staging quality job",
    /e2e-staging\.yml run 200 has missing or ambiguous staging-quality evidence/,
    (s) => (s.jobs = { 200: [{ name: "staging-journeys", conclusion: "success" }] }),
  ],
  [
    "e2e-staging with two staging quality jobs, one failing",
    /e2e-staging\.yml run 200 has missing or ambiguous staging-quality evidence/,
    (s) => (s.jobs = { 200: [...e2eJobs(), qualityJob({ conclusion: "failure" })] }),
  ],
  [
    "staging quality job skipped under a green e2e-staging run",
    /e2e-staging\.yml run 200 did not execute and pass the staging quality gate/,
    (s) => (s.jobs = withQuality(qualityJob({ conclusion: "skipped", steps: [] }))),
  ],
  [
    "staging quality job failed",
    /e2e-staging\.yml run 200 did not execute and pass the staging quality gate/,
    (s) => (s.jobs = withQuality(qualityJob({ conclusion: "failure" }))),
  ],
  [
    "web standards step skipped under a green quality job",
    /e2e-staging\.yml run 200 did not execute and pass the staging quality gate/,
    (s) =>
      (s.jobs = withQuality(
        qualityJob({ steps: qualitySteps({ [stagingQualitySteps[0]]: "skipped" }) }),
      )),
  ],
  [
    "web standards step failing under a green quality job",
    /e2e-staging\.yml run 200 did not execute and pass the staging quality gate/,
    (s) =>
      (s.jobs = withQuality(
        qualityJob({ steps: qualitySteps({ [stagingQualitySteps[0]]: "failure" }) }),
      )),
  ],
  [
    "an e2e-staging pass on a re-run attempt (red then re-run until green)",
    /e2e-staging\.yml run 200 on [0-9a-f]{40} failed or was re-run \(attempt 2\)/,
    (s) => (s["e2e-staging.yml"][0].run_attempt = 2),
  ],
  [
    "an e2e-staging pass with no attempt number",
    /e2e-staging\.yml run 200 on [0-9a-f]{40} failed or was re-run \(attempt unknown\)/,
    (s) => delete s["e2e-staging.yml"][0].run_attempt,
  ],
  [
    "a newer first-attempt pass over an older failed run of the same SHA",
    /e2e-staging\.yml run 200 on [0-9a-f]{40} failed or was re-run/,
    (s) => {
      s["e2e-staging.yml"][0].conclusion = "failure";
      s["e2e-staging.yml"].push(stagingRun("e2e-staging.yml", 201));
      s.jobs = { 201: e2eJobs() };
    },
  ],
  [
    "an older failed run of the SHA more than 300 runs back",
    /e2e-staging\.yml run 1 on [0-9a-f]{40} failed or was re-run/,
    (s) => {
      const other = { display_title: `e2e-staging deploy ${"e".repeat(40)}` };
      for (let id = 650; id > 300; id -= 1) {
        s["e2e-staging.yml"].push(stagingRun("e2e-staging.yml", id, other));
      }
      s["e2e-staging.yml"].push(stagingRun("e2e-staging.yml", 1, { conclusion: "failure" }));
    },
  ],
  [
    "evidence from another branch",
    /e2e-staging\.yml evidence revision\/branch\/workflow mismatch/,
    (s) => (s["e2e-staging.yml"][0].head_branch = "feature"),
  ],
]) {
  test(`auto-approve refuses ${name}`, async () => {
    const staging = stagingEvidence();
    mutate(staging);
    await assert.rejects(checkAuto(staging), pattern);
  });
}

test("auto-approve permits Lighthouse failures when web standards pass", async () => {
  const staging = stagingEvidence();
  staging.jobs = withQuality(
    qualityJob({
      steps: [
        ...qualitySteps(),
        {
          name: "Lighthouse performance budgets (mobile, ci/lighthouserc.cjs)",
          conclusion: "failure",
        },
        {
          name: "Lighthouse quality scores (desktop, categories vs ci/quality-budget.json)",
          conclusion: "failure",
        },
      ],
    }),
  );
  const evidence = await checkAuto(staging);
  assert.equal(evidence.sha, dispatchSha);
});

test("auto-approve still requires the custom branch policy", async () => {
  for (const environment of [
    { ...autoEnvironment, deployment_branch_policy: null },
    {
      ...autoEnvironment,
      deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
    },
    { ...autoEnvironment, protection_rules: [] },
    { ...autoEnvironment, name: "staging" },
  ]) {
    await assert.rejects(
      checkAuto(stagingEvidence(), environment),
      /custom deployment branch policy/,
    );
  }
});

test("auto-approve keeps the enable flag and production- tag checks before any API call", async () => {
  await assert.rejects(
    checkProductionGate({ ...autoEnv, PRODUCTION_DEPLOY_ENABLED: "false" }, noNetwork),
    /deployment disabled/,
  );
  await assert.rejects(
    checkProductionGate({ ...autoEnv, GITHUB_REF: "refs/heads/feature" }, noNetwork),
    /workflow_dispatch on a production- tag/,
  );
});

for (const flag of [undefined, "", "false", "TRUE", "1", " true"]) {
  test(`without PRODUCTION_AUTO_APPROVE=true (${JSON.stringify(flag)}) a reviewer-less Environment is refused`, async () => {
    await assert.rejects(
      checkProductionGate(
        { ...greenEnv, PRODUCTION_AUTO_APPROVE: flag },
        stubAutoApi(stagingEvidence()),
        { checkoutSha: dispatchSha },
      ),
      /required reviewers and prevent self-review/,
    );
  });
}

test("gates the promoted DEPLOY_SHA, never the dispatch-time GITHUB_SHA", async () => {
  const result = await checkGreen(ciEvidence());
  assert.equal(result.sha, dispatchSha);
});

test("refuses a missing or malformed DEPLOY_SHA before any API call", async () => {
  for (const bad of [undefined, "", "main", dispatchSha.slice(1), `${dispatchSha};id`]) {
    const seen = {};
    const env = { ...greenEnv, DEPLOY_SHA: bad };
    await assert.rejects(
      checkGreen(ciEvidence(), seen, env),
      /DEPLOY_SHA must be a full 40-hex commit/,
    );
  }
});

test("a production request needs a production- tag for every event", () => {
  assert.deepEqual([...AUTOMATIC_PROMOTION_EVENTS].sort(), [
    "schedule",
    "workflow_dispatch",
    "workflow_run",
  ]);
  const base = {
    PRODUCTION_DEPLOY_ENABLED: "true",
    GITHUB_REF: "refs/tags/production-20261228-050000",
    PRODUCTION_AUTO_APPROVE: "true",
  };
  for (const event of ["workflow_dispatch", "workflow_run", "schedule"]) {
    assert.doesNotThrow(
      () =>
        assertProductionRequest({
          ...base,
          GITHUB_EVENT_NAME: event,
          PRODUCTION_AUTO_APPROVE: event === "workflow_dispatch" ? undefined : "true",
        }),
      event,
    );
  }
  for (const event of ["workflow_run", "schedule"]) {
    assert.throws(
      () =>
        assertProductionRequest({
          ...base,
          GITHUB_EVENT_NAME: event,
          PRODUCTION_AUTO_APPROVE: "false",
        }),
      /PRODUCTION_AUTO_APPROVE/,
      event,
    );
  }
  for (const env of [
    { ...base, GITHUB_EVENT_NAME: "push" },
    { ...base, GITHUB_EVENT_NAME: "pull_request" },
    { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/feature" },
    { ...base, GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main" },
  ]) {
    assert.throws(() => assertProductionRequest(env), /workflow_dispatch on a production- tag/);
  }
});

test("production hold: empty passes, active holds, expired passes, far-future and malformed refuse", () => {
  const now = Date.parse("2026-10-19T14:00:00Z");
  assert.equal(PRODUCTION_HOLD_MAX_MS, 24 * 60 * 60 * 1000);
  for (const empty of [undefined, "", "   "]) {
    assert.doesNotThrow(() =>
      assertProductionHold({ PRODUCTION_HOLD_UNTIL: empty }, { nowMs: now }),
    );
  }
  assert.throws(
    () => assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2026-10-19T15:00:00Z" }, { nowMs: now }),
    /held until 2026-10-19T15:00:00Z/,
  );
  assert.doesNotThrow(() =>
    assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2026-10-19T13:59:59Z" }, { nowMs: now }),
  );
  assert.doesNotThrow(() =>
    assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2026-10-19T14:00:00Z" }, { nowMs: now }),
  );
  assert.throws(
    () => assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2026-10-20T14:00:01Z" }, { nowMs: now }),
    /more than 24h ahead/,
  );
  assert.throws(
    () => assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2026-10-20T14:00:00Z" }, { nowMs: now }),
    /held until/,
  );
  for (const bad of ["tomorrow", "2026-10-19 15:00:00", "2026-10-19T15:00:00", "not-a-date"]) {
    assert.throws(
      () => assertProductionHold({ PRODUCTION_HOLD_UNTIL: bad }, { nowMs: now }),
      /ISO-8601 UTC/,
    );
  }
  for (const bad of ["2026-13-01T00:00:00Z", "2026-02-31T12:00Z", "2026-04-31T00:00:00Z"]) {
    assert.throws(
      () => assertProductionHold({ PRODUCTION_HOLD_UNTIL: bad }, { nowMs: now }),
      /valid UTC timestamp/,
      bad,
    );
  }
  assert.doesNotThrow(() =>
    assertProductionHold({ PRODUCTION_HOLD_UNTIL: "2024-02-29T12:00Z" }, { nowMs: now }),
  );
});

test("production hold blocks the gate before any API call", async () => {
  const held = {
    ...enabled,
    PRODUCTION_HOLD_UNTIL: new Date(Date.now() + 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z"),
  };
  await assert.rejects(checkProductionGate(held, noNetwork), /held until/);
});

test("live equality: same commit is already live, different or unknown is not", () => {
  const deploy = "a".repeat(40);
  assert.equal(isAlreadyLive(deploy, deploy), true);
  assert.equal(isAlreadyLive(deploy.toUpperCase(), deploy), true);
  assert.equal(isAlreadyLive(deploy, "b".repeat(40)), false);
  assert.equal(isAlreadyLive(deploy, null), false);
  assert.equal(isAlreadyLive(deploy, ""), false);
  assert.equal(isAlreadyLive("", deploy), false);
  assert.equal(PRODUCTION_ORIGIN, "https://togetherweown.com");
});

test("live commit reads the exact revision from a successful /up JSON response", async () => {
  const sha = "c".repeat(40);
  const ok = await readLiveProductionCommit({
    fetchImpl: async () =>
      Response.json({
        status: "degraded",
        db: "ok",
        pending_migrations: 0,
        revision: { version_id: "11111111-1111-4111-8111-111111111111", commit: sha },
      }),
  });
  assert.equal(ok, sha);
});

test("live commit reports unknown for invalid revisions or a failed fetch", async () => {
  for (const body of [
    {},
    { revision: null },
    { revision: {} },
    { revision: { commit: "not-a-sha" } },
  ]) {
    assert.equal(
      await readLiveProductionCommit({ fetchImpl: async () => Response.json(body) }),
      null,
    );
  }
  assert.equal(
    await readLiveProductionCommit({
      fetchImpl: async () => {
        throw new Error("down");
      },
    }),
    null,
  );
});

test("live commit reports unknown for empty, malformed JSON and invalid UTF-8 bodies", async () => {
  const sha = "c".repeat(40);
  const truncated = `{"revision":{"commit":"${sha}"}`;
  const invalidUtf8 = Buffer.concat([
    Buffer.from('{"note":"'),
    Buffer.from([0xff]),
    Buffer.from(`","revision":{"commit":"${sha}"}}`),
  ]);
  for (const body of ["", truncated, invalidUtf8]) {
    const response = new Response(body, { headers: { "content-type": "application/json" } });
    assert.equal(await readLiveProductionCommit({ fetchImpl: async () => response }), null);
  }
});

test("live commit requires HTTP 200 JSON even when another response carries a valid revision", async () => {
  const body = { revision: { commit: "c".repeat(40) } };
  for (const response of [
    Response.json(body, { status: 503 }),
    Response.json(body, { status: 206 }),
    new Response(JSON.stringify(body), { headers: { "content-type": "text/plain" } }),
  ]) {
    assert.equal(await readLiveProductionCommit({ fetchImpl: async () => response }), null);
  }
});

test("live commit refuses redirects at the pinned /up request", async () => {
  const origin = "https://production.invalid";
  let request;
  const live = await readLiveProductionCommit({
    origin,
    fetchImpl: async (url, options) => {
      request = { url: url.href, redirect: options.redirect };
      return Response.json(
        { revision: { commit: "c".repeat(40) } },
        { status: 302, headers: { location: "https://redirect.invalid/up" } },
      );
    },
  });
  assert.deepEqual(request, { url: `${origin}/up`, redirect: "manual" });
  assert.equal(live, null);
});

test("live commit cancels a streamed response over 16 KiB without Content-Length", async () => {
  const sha = "c".repeat(40);
  const json = JSON.stringify({ revision: { commit: sha } });
  const chunk = new TextEncoder().encode(json.padEnd(16 * 1024));
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream(
    {
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(chunk);
        else if (pulls === 2) controller.enqueue(Uint8Array.of(32));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const headers = { "content-type": "application/json; charset=UTF-8" };
  const atLimit = new Response(chunk, { headers });
  assert.equal(await readLiveProductionCommit({ fetchImpl: async () => atLimit }), sha);
  const oversize = new Response(body, { headers });
  assert.equal(await readLiveProductionCommit({ fetchImpl: async () => oversize }), null);
  assert.equal(pulls, 2);
  assert.equal(cancelled, true);
});

test("pending migrations are target tags the live journal lacks", () => {
  assert.deepEqual(pendingMigrationTags(["a", "b", "c"], ["a", "b"]), ["c"]);
  assert.deepEqual(pendingMigrationTags(["a", "b"], ["a", "b"]), []);
  assert.deepEqual(pendingMigrationTags([], ["a"]), []);
  assert.deepEqual(pendingMigrationTags(["a"], []), ["a"]);
});

test("production journal reads retain tags and timestamps at both commits", async () => {
  const targetSha = "a".repeat(40);
  const liveSha = "b".repeat(40);
  const live = [{ tag: "0000_init-users", when: 1790705195521 }];
  const target = [...live, { tag: "1000_join-attempts-throttle", when: 1790713325933 }];
  const contentsUrl =
    "https://api.github.com/repos/fixture/repo/contents/drizzle/meta/_journal.json";
  const journals = new Map([
    [`${contentsUrl}?ref=${targetSha}`, target],
    [`${contentsUrl}?ref=${liveSha}`, live],
  ]);
  const result = await productionJournalEntries({
    repository: "fixture/repo",
    targetSha,
    liveSha,
    token: "fixture-only",
    fetchImpl: async (url) => {
      const entries = journals.get(url);
      assert.ok(entries, `unexpected journal request ${url}`);
      journals.delete(url);
      const journal = {
        version: "7",
        dialect: "postgresql",
        entries: entries.map((entry, idx) => ({ ...entry, idx, version: "7", breakpoints: true })),
      };
      const encoded = Buffer.from(JSON.stringify(journal)).toString("base64");
      const envelope = JSON.stringify({
        encoding: "base64",
        content: encoded.match(/.{1,60}/g).join("\n"),
      });
      return new Response(entries === target ? envelope.padEnd(256 * 1024, " ") : envelope);
    },
  });
  assert.deepEqual(result, { target, live });
  assert.equal(journals.size, 0);
});

test("production journal reads cancel an oversized Contents stream", async () => {
  const targetSha = "a".repeat(40);
  const liveSha = "b".repeat(40);
  const journal = { encoding: "base64", content: Buffer.from('{"entries":[]}').toString("base64") };
  const envelope = Buffer.from(JSON.stringify(journal));
  const chunks = [envelope, Buffer.alloc(256 * 1024 - envelope.length, " "), Buffer.from(" ")];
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
  await assert.rejects(
    productionJournalEntries({
      repository: "fixture/repo",
      targetSha,
      liveSha,
      token: "fixture-only",
      fetchImpl: async (url) => {
        const ref = new URL(url).searchParams.get("ref");
        if (ref === targetSha) return new Response(body);
        assert.equal(ref, liveSha);
        return Response.json(journal);
      },
    }),
    /Migration journal response exceeds 262144 bytes/,
  );
  assert.equal(pulls, 3);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test("production journal reads reject missing and malformed Contents bodies", async () => {
  const targetSha = "a".repeat(40);
  const liveSha = "b".repeat(40);
  for (const [body, error] of [
    [null, /Migration journal lookup returned no body/],
    ["", SyntaxError],
    ["{", SyntaxError],
    [
      JSON.stringify({ encoding: "base64", content: Buffer.from("{}").toString("base64") }),
      /Invalid migration journal/,
    ],
  ]) {
    await assert.rejects(
      productionJournalEntries({
        repository: "fixture/repo",
        targetSha,
        liveSha,
        token: "fixture-only",
        fetchImpl: async (url) => {
          const ref = new URL(url).searchParams.get("ref");
          if (ref === targetSha) return new Response(body);
          assert.equal(ref, liveSha);
          return Response.json({ content: '{"entries":[]}' });
        },
      }),
      error,
    );
  }
});

test("pending migration lookup compares journals at both commits and passes on unknown live", async () => {
  const journal = (tags) => ({
    content: Buffer.from(JSON.stringify({ entries: tags.map((tag) => ({ tag })) })).toString(
      "base64",
    ),
    encoding: "base64",
  });
  const targetSha = "a".repeat(40);
  const liveSha = "b".repeat(40);
  const fetchImpl = async (url) => {
    const ref = new URL(url).searchParams.get("ref");
    const tags = ref === targetSha ? ["0000_a", "0001_b"] : ["0000_a"];
    return Response.json(journal(tags));
  };
  assert.deepEqual(
    await pendingProductionMigrations({
      repository: "o/r",
      targetSha,
      liveSha,
      token: "t",
      fetchImpl,
    }),
    ["0001_b"],
  );
  assert.deepEqual(
    await pendingProductionMigrations({
      repository: "o/r",
      targetSha,
      liveSha: null,
      token: "t",
      fetchImpl,
    }),
    [],
  );
  await assert.rejects(
    pendingProductionMigrations({
      repository: "o/r",
      targetSha: "short",
      liveSha,
      token: "t",
      fetchImpl,
    }),
    /40-hex/,
  );
});

test("target web entries are the 1000-series journal entries", () => {
  const entries = [
    { tag: "0000_init", when: 1 },
    { tag: "1000_a", when: 1000 },
    { tag: "1001_b", when: 1001 },
  ];
  assert.deepEqual(
    targetWebEntries(entries).map((entry) => entry.tag),
    ["1000_a", "1001_b"],
  );
  assert.deepEqual(targetWebEntries([]), []);
  assert.deepEqual(targetWebEntries(null), []);
});

test("unknown target web end fails closed on timestamp-less web entries", () => {
  assert.equal(
    targetWebEndUnknown([
      { tag: "1000_a", when: 1000 },
      { tag: "1001_b", when: 1001 },
    ]),
    false,
  );
  assert.equal(targetWebEndUnknown([]), false);
  assert.equal(targetWebEndUnknown([{ tag: "1000_a" }]), true);
  assert.equal(targetWebEndUnknown([{ tag: "1000_a", when: "1000" }]), true);
  assert.equal(targetWebEndUnknown([{ tag: "0000_init" }]), false);
});

test("ledger-pending tags are target web entries missing from the applied set", () => {
  const target = [
    { tag: "0000_init", when: 1 },
    { tag: "1000_a", when: 1000 },
    { tag: "1001_b", when: 1001 },
    { tag: "1002_c", when: 1002 },
  ];
  assert.deepEqual(pendingLedgerTags(target, [1, 1000, 1001, 1002]), []);
  assert.deepEqual(pendingLedgerTags(target, [1, 1000, 1001, 1002, 9999999999999]), []);
  assert.deepEqual(pendingLedgerTags(target, [1, 1000, 9999999999999]), ["1001_b", "1002_c"]);
  assert.deepEqual(pendingLedgerTags(target, [9999999999999]), ["1000_a", "1001_b", "1002_c"]);
  assert.deepEqual(pendingLedgerTags(target, []), ["1000_a", "1001_b", "1002_c"]);
  assert.throws(() => pendingLedgerTags(target, null), /migration_ledger/);
  assert.throws(() => pendingLedgerTags(target, [1000, "1001"]), /migration_ledger/);
});

test("ledger state requires a current database and the applied set", () => {
  assert.deepEqual(
    readLedgerState({ db: "ok", pending_migrations: 0, migration_ledger: [1000, 1001] }),
    [1000, 1001],
  );
  assert.deepEqual(readLedgerState({ db: "ok", pending_migrations: 0, migration_ledger: [] }), []);
  for (const body of [
    { db: "error", pending_migrations: null, migration_ledger: null },
    { db: "error", pending_migrations: 0, migration_ledger: [1000, 1001] },
    { db: "ok", pending_migrations: 1, migration_ledger: [1000, 1001] },
    { db: "ok", pending_migrations: 0, migration_ledger: null },
    { db: "ok", pending_migrations: 0, migration_ledger: [1000, "1001"] },
    { db: "ok", pending_migrations: 0 },
    {},
  ]) {
    assert.throws(() => readLedgerState(body), /ledger/i);
  }
});

test("live ledger read fails closed with a ledger reason on transport errors", async () => {
  const applied = await readLiveProductionLedger({
    fetchImpl: async () =>
      Response.json({ db: "ok", pending_migrations: 0, migration_ledger: [40, 41, 42] }),
  });
  assert.deepEqual(applied, [40, 41, 42]);
  await assert.rejects(
    readLiveProductionLedger({
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    }),
    /ledger read failed/,
  );
  await assert.rejects(
    readLiveProductionLedger({
      fetchImpl: async () =>
        Response.json({ db: "error", pending_migrations: null, migration_ledger: null }),
    }),
    /ledger/i,
  );
});

test("live ledger read rejects non-2xx responses before reading the body", async (t) => {
  for (const status of [302, 503]) {
    await t.test(`HTTP ${status}`, async () => {
      const response = Response.json(
        { db: "ok", pending_migrations: 0, migration_ledger: [40, 41, 42] },
        { status, statusText: "Untrusted status text" },
      );
      await assert.rejects(
        readLiveProductionLedger({
          origin: "https://stub.invalid",
          fetchImpl: async () => response,
        }),
        { message: `production ledger read failed (HTTP ${status})` },
      );
      assert.equal(response.bodyUsed, false);
    });
  }
});

test("pending migrations stop the promotion with a migrator-blocked error (CLI)", () => {
  const gate = readFileSync(new URL("./production-deploy-gate.mjs", import.meta.url), "utf8");
  assert.match(gate, /run db-migrate\.yml first/);
  assert.match(gate, /least-privilege migrator/);
});

function spawnGateCli(args, env, stub, nodeArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), "gate-cli-"));
  const output = join(dir, "output");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "./ci/test-fetch-stub.mjs",
        ...nodeArgs,
        "ci/production-deploy-gate.mjs",
        ...args,
      ],
      {
        env: {
          GITHUB_OUTPUT: output,
          FETCH_STUB_JSON: JSON.stringify(stub),
          ...env,
        },
        encoding: "utf8",
      },
    );
    return { ...result, written: existsSync(output) ? readFileSync(output, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runWithGreenCi(args) {
  // Match the gate's checkout lookup when the CI container runs as a different user.
  const sha = execFileSync("git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const { runs, jobs, current } = ciEvidence(sha);
  const stubs = [
    { match: "/environments/production", body: protectedEnvironment },
    { match: "/workflows/ci.yml/runs", body: runs },
    { match: "/runs/42/jobs", body: jobs },
    { match: "/runs/42", body: current },
    { match: "/commits/", body: { commit: { committer: { date: "2025-12-01T00:00:00Z" } } } },
    { match: "/workflows/e2e-staging.yml/runs", body: { total_count: 0, workflow_runs: [] } },
    { match: "/up", body: { revision: { commit: sha } } },
    { match: "/runs/99", status: 503 },
  ];
  const env = {
    ...enabled,
    DEPLOY_SHA: sha,
    ROLLBACK_ENVIRONMENT: "production",
    STAGING_E2E_RUN_ID: "99",
  };
  const trace = `
    const stub = fetch;
    globalThis.fetch = (...args) => {
      console.error("FETCH");
      return stub(...args);
    };
  `;
  return spawnGateCli(args, env, stubs, [
    "--import",
    `data:text/javascript,${encodeURIComponent(trace)}`,
  ]);
}

test("gate CLI accepts no arguments and a production rollback with matching CI", () => {
  for (const [args, success] of [
    [[], /^Production dispatch, .*exact-SHA CI checks passed/],
    [["--rollback"], /^production rollback request and exact-SHA CI checks passed/],
  ]) {
    const result = runWithGreenCi(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, success);
    assert.match(result.stderr, /FETCH/);
  }
});

test("gate CLI with one ledger directory reaches the pinned run lookup", () => {
  const result = runWithGreenCi(["--fetch-passive-ledgers", "ledger dir"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Passive ledger lookup failed \(HTTP 503\)/);
});

for (const args of [
  [""],
  ["word"],
  ["", "--manual-rollback"],
  ["word", "--bogus"],
  ["--help", ""],
  ["--rollback", "--bogus"],
  ["--already-live", "extra"],
  ["--fetch-passive-ledgers"],
  ["--fetch-passive-ledgers", ""],
  ["--fetch-passive-ledgers", "--bogus"],
  ["--fetch-passive-ledgers", "dir", "extra"],
]) {
  test(`gate CLI rejects ${JSON.stringify(args)} before reads or writes`, () => {
    const result = runWithGreenCi(args);
    assert.equal(result.status, 2, result.stdout || result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: node ci\/production-deploy-gate\.mjs/);
    assert.doesNotMatch(result.stderr, /FETCH|::error::/);
    assert.equal(result.written, "");
  });
}

test("ordinary renderer CLI admits a Hono homepage and refuses Kit or unproven responses", () => {
  const html = { "content-type": "text/html; charset=UTF-8" };
  const apex = `${PRODUCTION_ORIGIN}/`;
  const run = (response) =>
    spawnGateCli(["--ordinary-renderer"], {}, [{ match: apex, ...response }]);
  const hono = run({ headers: html });
  assert.equal(hono.status, 0, hono.stderr);
  assert.match(hono.stdout, /passed the ordinary Hono renderer check/);

  for (const marker of [{ "x-two-renderer": "kit" }, { "x-sveltekit-page": "true" }]) {
    const kit = run({ headers: { ...html, ...marker } });
    assert.equal(kit.status, 1);
    assert.match(kit.stderr, /Production serves Kit\. Ordinary promotion would upload Hono/);
  }

  for (const response of [
    { headers: { ...html, "x-two-renderer": "unknown" } },
    { status: 302, headers: { ...html, location: apex } },
    { status: 503, headers: html },
    {},
    { fail: true },
  ]) {
    const unproven = run(response);
    assert.equal(unproven.status, 1);
    assert.match(unproven.stderr, /requires a successful production homepage renderer check/);
  }
});

const journalBody = (tags) => ({
  content: Buffer.from(JSON.stringify({ entries: tags.map((tag) => ({ tag })) })).toString(
    "base64",
  ),
  encoding: "base64",
});

test("already-live CLI reports exact GITHUB_OUTPUT for live, stale and unreadable production", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const origin = "http://stub.invalid";
  const served = spawnGateCli(
    ["--already-live"],
    { DEPLOY_SHA: target, PRODUCTION_ORIGIN: origin },
    [{ match: "/up", body: { revision: { commit: target } } }],
  );
  assert.equal(served.status, 0);
  assert.equal(served.written, `already_live=true\nlive_sha=${target}\n`);
  assert.match(served.stdout, /skipping deploy/);
  const stale = spawnGateCli(
    ["--already-live"],
    { DEPLOY_SHA: target, PRODUCTION_ORIGIN: origin },
    [{ match: "/up", body: { revision: { commit: live } } }],
  );
  assert.equal(stale.status, 0);
  assert.equal(stale.written, `already_live=false\nlive_sha=${live}\n`);
  assert.match(stale.stdout, /promoting/);
  const down = spawnGateCli(["--already-live"], { DEPLOY_SHA: target, PRODUCTION_ORIGIN: origin }, [
    { match: "/up", fail: true },
  ]);
  assert.equal(down.status, 0);
  assert.equal(down.written, "already_live=false\nlive_sha=\n");
  assert.match(down.stdout, /unreadable/);
});

test("check-migrations CLI passes a clean journal comparison", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const result = spawnGateCli(
    ["--check-migrations"],
    {
      DEPLOY_SHA: target,
      LIVE_SHA: live,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    },
    [
      { match: `ref=${target}`, body: journalBody(["0000_a", "0001_b"]) },
      { match: `ref=${live}`, body: journalBody(["0000_a", "0001_b"]) },
    ],
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /No pending production migrations/);
});

test("check-migrations CLI stops manual dispatch until db-migrate plus audited confirmation", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const journals = [
    { match: `ref=${target}`, body: journalBody(["0000_a", "0001_b"]) },
    { match: `ref=${live}`, body: journalBody(["0000_a"]) },
  ];
  const base = {
    DEPLOY_SHA: target,
    LIVE_SHA: live,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
    GITHUB_EVENT_NAME: "workflow_dispatch",
  };
  const stopped = spawnGateCli(["--check-migrations"], base, journals);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /0001_b/);
  assert.match(stopped.stderr, /run db-migrate\.yml first/);
  assert.match(stopped.stderr, /migrations_applied=true/);
  const defaulted = spawnGateCli(
    ["--check-migrations"],
    { ...base, MIGRATIONS_APPLIED: "false" },
    journals,
  );
  assert.equal(defaulted.status, 1);
  assert.match(defaulted.stderr, /run db-migrate\.yml first/);
  const continued = spawnGateCli(
    ["--check-migrations"],
    { ...base, MIGRATIONS_APPLIED: "true" },
    journals,
  );
  assert.equal(continued.status, 0);
  assert.match(continued.stdout, /Manual continuation/);
  assert.match(continued.stdout, /0001_b/);
});

test("check-migrations CLI keeps automatic promotion blocked on pending entries", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const journals = [
    { match: `ref=${target}`, body: journalBody(["0000_a", "0001_b"]) },
    { match: `ref=${live}`, body: journalBody(["0000_a"]) },
  ];
  for (const event of ["workflow_run", "schedule"]) {
    const result = spawnGateCli(
      ["--check-migrations"],
      {
        DEPLOY_SHA: target,
        LIVE_SHA: live,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_TOKEN: "t",
        GITHUB_EVENT_NAME: event,
        MIGRATIONS_APPLIED: "true",
      },
      journals,
    );
    assert.equal(result.status, 1, event);
    assert.match(result.stderr, /least-privilege migrator/);
  }
});

test("check-migrations CLI refuses unknown-live manual promotion without audited continuation", () => {
  const target = "a".repeat(40);
  const down = [{ match: "/up", fail: true }];
  const base = {
    DEPLOY_SHA: target,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    PRODUCTION_ORIGIN: "http://stub.invalid",
    MIGRATIONS_APPLIED: "",
  };
  const refused = spawnGateCli(["--check-migrations"], base, down);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /unknown/i);
  assert.match(refused.stderr, /migrations_applied=true/);
  const defaulted = spawnGateCli(
    ["--check-migrations"],
    { ...base, MIGRATIONS_APPLIED: "false" },
    down,
  );
  assert.equal(defaulted.status, 1);
  assert.match(defaulted.stderr, /migrations_applied=true/);
});

test("check-migrations CLI requires audited confirmation for explicit recovery after sustained /up 503", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const env = {
    DEPLOY_SHA: target,
    LIVE_SHA: "",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "fixture-only",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    PRODUCTION_ORIGIN: "http://stub.invalid",
    MIGRATIONS_APPLIED: "false",
  };
  const stubs = [
    { match: "/up", status: 503, body: { revision: { commit: live } } },
    { match: `ref=${target}`, body: journalBody(["0000_a"]) },
    { match: `ref=${live}`, body: journalBody(["0000_a"]) },
  ];
  const refused = spawnGateCli(["--check-migrations"], env, stubs);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /unknown after 3 \/up reads/);
  assert.match(refused.stderr, /migrations_applied=true/);

  const continued = spawnGateCli(
    ["--check-migrations"],
    { ...env, MIGRATIONS_APPLIED: "true" },
    stubs,
  );
  assert.equal(continued.status, 0);
  assert.match(continued.stdout, /Manual continuation/);
  assert.match(continued.stdout, /unknown/i);
  assert.ok(continued.stdout.includes(target));
  assert.match(continued.stdout, /migrations_applied=true/);
});

test("check-migrations CLI keeps automatic promotion halted on unknown live", () => {
  const target = "a".repeat(40);
  const down = [{ match: "/up", fail: true }];
  const halted = spawnGateCli(
    ["--check-migrations"],
    {
      DEPLOY_SHA: target,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_NAME: "schedule",
      PRODUCTION_ORIGIN: "http://stub.invalid",
    },
    down,
  );
  assert.equal(halted.status, 1);
  assert.match(halted.stderr, /halting automatic promotion for a later retry/);
  for (const event of ["workflow_run", "schedule"]) {
    const confirmed = spawnGateCli(
      ["--check-migrations"],
      {
        DEPLOY_SHA: target,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_TOKEN: "t",
        GITHUB_EVENT_NAME: event,
        PRODUCTION_ORIGIN: "http://stub.invalid",
        MIGRATIONS_APPLIED: "true",
      },
      down,
    );
    assert.equal(confirmed.status, 1, event);
    assert.match(confirmed.stderr, /halting automatic promotion for a later retry/);
  }
});

test("check-migrations CLI recovers when an unreadable live commit succeeds on retry", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const journals = [
    { match: `ref=${target}`, body: journalBody(["0000_a"]) },
    { match: `ref=${live}`, body: journalBody(["0000_a"]) },
  ];
  const recovered = spawnGateCli(
    ["--check-migrations"],
    {
      DEPLOY_SHA: target,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      PRODUCTION_ORIGIN: "http://stub.invalid",
    },
    [
      {
        match: "/up",
        sequence: [{ fail: true }, { fail: true }, { body: { revision: { commit: live } } }],
      },
      ...journals,
    ],
  );
  assert.equal(recovered.status, 0);
  assert.match(recovered.stdout, /No pending production migrations/);
});

test("check-migrations CLI halts closed with a ledger reason when the ledger is unreachable", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const stub = [
    { match: `ref=${target}`, body: journalBody(["0000_a", "0001_b"]) },
    { match: `ref=${live}`, body: journalBody(["0000_a"]) },
    { match: "/up", fail: true },
  ];
  const base = {
    DEPLOY_SHA: target,
    LIVE_SHA: live,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
    PRODUCTION_ORIGIN: "http://stub.invalid",
  };
  const automatic = spawnGateCli(
    ["--check-migrations"],
    { ...base, GITHUB_EVENT_NAME: "schedule" },
    stub,
  );
  assert.equal(automatic.status, 1);
  assert.match(automatic.stderr, /ledger/i);
  assert.match(automatic.stderr, /0001_b/);
  assert.match(automatic.stderr, /least-privilege migrator/);
  const manual = spawnGateCli(
    ["--check-migrations"],
    { ...base, GITHUB_EVENT_NAME: "workflow_dispatch" },
    stub,
  );
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /ledger/i);
  assert.match(manual.stderr, /run db-migrate\.yml first/);
  assert.match(manual.stderr, /migrations_applied=true/);
});

test("check-migrations CLI requires a successful bounded response from the deferred ledger read", async (t) => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const first = { tag: "1000_a", when: 1000 };
  const latest = { tag: "1001_b", when: 1001 };
  const dated = (entries) => ({
    content: Buffer.from(JSON.stringify({ entries })).toString("base64"),
    encoding: "base64",
  });
  const run = (readiness) =>
    spawnGateCli(
      ["--check-migrations"],
      {
        DEPLOY_SHA: target,
        LIVE_SHA: live,
        GITHUB_REPOSITORY: "fixture/repo",
        GITHUB_EVENT_NAME: "schedule",
        PRODUCTION_ORIGIN: "https://stub.invalid",
      },
      [
        { match: `ref=${target}`, body: dated([first, latest]) },
        { match: `ref=${live}`, body: dated([first]) },
        { match: "https://stub.invalid/up", ...readiness },
      ],
    );
  const ledger = JSON.stringify({
    db: "ok",
    pending_migrations: 0,
    migration_ledger: [first.when, latest.when],
  });
  const padding = " ".repeat(16 * 1024 - Buffer.byteLength(ledger));

  await t.test("admits the applied ledger at the byte limit", () => {
    const admitted = run({ chunks: [ledger, padding] });
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(admitted.stderr, "");
    assert.equal(
      admitted.stdout,
      `Production ledger holds all 2 target web migration(s) (applied set of 2); clearing automatic promotion for ${target} vs live ${live}\n`,
    );
  });

  for (const [label, readiness, reason] of [
    [
      "HTTP 503",
      { status: 503, statusText: "untrusted status text", chunks: [ledger] },
      "HTTP 503",
    ],
    [
      "a stream over the byte limit",
      { chunks: [ledger, padding, " "] },
      "response exceeds 16384 bytes",
    ],
    ["an empty stream", { chunks: [] }, "response body is unreadable or invalid JSON"],
    [
      "malformed JSON",
      { chunks: ["untrusted payload"] },
      "response body is unreadable or invalid JSON",
    ],
  ]) {
    await t.test(`refuses ${label} before a ledger verdict`, () => {
      const refused = run(readiness);
      assert.equal(refused.status, 1, reason);
      assert.equal(refused.stdout, "");
      assert.equal(refused.written, "");
      assert.equal(
        refused.stderr,
        `::error::Target has 1 production migration(s) production lacks (1001_b); the production ledger read failed (production ledger read failed (${reason})), so this promotion stops here — automatic production migration is blocked until the least-privilege migrator lands\n`,
      );
    });
  }
});

test("check-migrations CLI halts closed when the live Worker predates the ledger signal", () => {
  const target = "a".repeat(40);
  const live = "b".repeat(40);
  const dated = (entries) => ({
    content: Buffer.from(JSON.stringify({ entries })).toString("base64"),
    encoding: "base64",
  });
  const result = spawnGateCli(
    ["--check-migrations"],
    {
      DEPLOY_SHA: target,
      LIVE_SHA: live,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_NAME: "schedule",
      PRODUCTION_ORIGIN: "http://stub.invalid",
    },
    [
      {
        match: `ref=${target}`,
        body: dated([
          { tag: "1000_a", when: 1000 },
          { tag: "1001_b", when: 1001 },
        ]),
      },
      { match: `ref=${live}`, body: dated([{ tag: "1000_a", when: 1000 }]) },
      {
        match: "/up",
        body: { revision: { commit: live }, db: "ok", pending_migrations: 0 },
      },
    ],
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /migration_ledger/);
});

test("production rollback skips staging evidence under auto-approve: it serves a prior version", async () => {
  const seen = {};
  const evidence = await checkRollbackGate(
    { ...autoEnv, ROLLBACK_ENVIRONMENT: "production" },
    stubAutoApi({ "deploy.yml": [], "e2e-staging.yml": [] }, autoEnvironment, seen),
    { checkoutSha: dispatchSha },
  );
  assert.deepEqual(evidence, { sha: dispatchSha, runId: 42, runAttempt: 1 });
  assert.equal(seen.environment, 1);
  assert.equal(seen["deploy.yml"], undefined);
  assert.equal(seen["e2e-staging.yml"], undefined);
});

test("production rollback never waits on a hold, but keeps the enable flag and red-CI refusal", async () => {
  const held = {
    ...greenEnv,
    ROLLBACK_ENVIRONMENT: "production",
    PRODUCTION_HOLD_UNTIL: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
  const evidence = await checkRollbackGate(held, stubProductionApi(ciEvidence()), {
    checkoutSha: dispatchSha,
  });
  assert.equal(evidence.sha, dispatchSha);
  await assert.rejects(
    checkProductionGate(held, noNetwork, { checkoutSha: dispatchSha }),
    /held until/,
  );
  await assert.rejects(
    checkRollbackGate({ ...held, PRODUCTION_DEPLOY_ENABLED: "false" }, noNetwork),
    /deployment disabled/,
  );
  const red = ciEvidence();
  red.runs.workflow_runs[0].conclusion = "failure";
  await assert.rejects(
    checkRollbackGate(held, stubProductionApi(red), { checkoutSha: dispatchSha }),
    /Full CI has not completed successfully/,
  );
});

test("staging rollback needs main and green CI, never the production Environment", async () => {
  const seen = {};
  const env = {
    ...greenEnv,
    GITHUB_REF: "refs/heads/main",
    PRODUCTION_DEPLOY_ENABLED: "",
    ROLLBACK_ENVIRONMENT: "staging",
  };
  for (const event of ["workflow_dispatch", "schedule", "workflow_run"]) {
    const evidence = await checkRollbackGate(
      { ...env, GITHUB_EVENT_NAME: event },
      stubProductionApi(ciEvidence(), seen),
      { checkoutSha: dispatchSha },
    );
    assert.equal(evidence.sha, dispatchSha);
  }
  assert.equal(seen.environment, undefined);
  for (const override of [
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/heads/feature" },
  ]) {
    await assert.rejects(checkRollbackGate({ ...env, ...override }, noNetwork), /on main/);
  }
  await assert.rejects(
    checkRollbackGate({ ...env, DEPLOY_SHA: "main" }, noNetwork),
    /DEPLOY_SHA must be a full 40-hex commit/,
  );
  await assert.rejects(
    checkRollbackGate(env, stubProductionApi(ciEvidence()), { checkoutSha: otherSha }),
  );
});

test("rollback gate refuses an unknown environment before any API call", async () => {
  for (const name of [undefined, "", "Production", "preview", "staging "]) {
    await assert.rejects(
      checkRollbackGate({ ...greenEnv, ROLLBACK_ENVIRONMENT: name }, noNetwork),
      /ROLLBACK_ENVIRONMENT must be production or staging/,
    );
  }
});

test("auto-approve refuses an e2e-staging pass younger than the 30-minute soak, on every trigger", async () => {
  for (const [label, updated_at] of [
    ["10 minutes old", new Date(Date.now() - 10 * 60 * 1000).toISOString()],
    ["missing", undefined],
    ["unparsable", "yesterday"],
  ]) {
    const staging = stagingEvidence();
    staging["e2e-staging.yml"] = [stagingRun("e2e-staging.yml", 200, { updated_at })];
    for (const event of ["workflow_dispatch", "workflow_run", "schedule"]) {
      await assert.rejects(
        checkProductionGate(
          { ...autoEnv, GITHUB_EVENT_NAME: event },
          stubAutoApi(staging, autoEnvironment),
          { checkoutSha: dispatchSha },
        ),
        /has not soaked 30 minutes since it passed/,
        label,
      );
    }
  }
  const soaked = stagingEvidence();
  soaked["e2e-staging.yml"] = [
    stagingRun("e2e-staging.yml", 200, {
      updated_at: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
    }),
  ];
  assert.equal((await checkAuto(soaked, autoEnvironment)).autoApprove, true);
});
