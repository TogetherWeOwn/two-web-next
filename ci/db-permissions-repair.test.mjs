import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { parse } from "yaml";
import { PLANETSCALE_PRODUCTION_BRANCH_ID, PLANETSCALE_PRODUCTION_HOST } from "./db-migrate.mjs";
import { runRepair } from "./db-permissions-repair.mjs";
import { runExecutorAuthority } from "./db-repair-executor.mjs";
import { runServingIsolation } from "./db-serving-ledger-isolation.mjs";
import { repairClientWithCloseFailure } from "./fixtures/db-repair-close/postgres.mjs";
import { prepareServingIsolation } from "./fixtures/web-serving-isolation.mjs";
import { addedAfter1033, publicServingRights } from "./web-readiness-scoped-acl.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const workflow = parse(read("../.github/workflows/db-permissions-repair.yml"));
const shell = (script, env, prefix = "") =>
  spawnSync("/bin/bash", ["-c", `${prefix}\n${script}`], { env, encoding: "utf8" });

test("executor authority replays committed provision and revoke without another write", async () => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const executor = "repair_executor";
  const provisioner = "repair_provisioner";
  const identity = { database: "postgres", authenticated: provisioner, effective: provisioner };
  const grantSql =
    "grant two_web_migrate to ? with admin false, inherit true, set true granted by current_user";
  const revokeSql = "revoke two_web_migrate from ? granted by current_user restrict";
  let committed = false;

  for (const [operation, expectedEvents] of [
    ["provision", ["read absent", "grant", "read present"]],
    ["provision", ["read present"]],
    ["revoke", ["read present", "revoke", "read absent"]],
    ["revoke", ["read absent"]],
  ]) {
    const plan = JSON.stringify({
      operation,
      executor,
      identity: hash(`postgres\0${provisioner}`),
    });
    const env = {
      PRODUCTION_DB_EXECUTOR_PLAN: plan,
      PRODUCTION_DB_EXECUTOR_PLAN_SHA256: hash(plan),
      PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
    };
    const events = [];
    await runExecutorAuthority(operation, env, () => {
      events.push("connect");
      return {
        async begin(_isolation, run) {
          let pending = committed;
          await run((strings, ...values) => {
            if (typeof strings === "string") {
              assert.equal(strings, executor);
              return strings;
            }
            const sql = strings.join("?").trim().replace(/\s+/g, " ");
            if (sql.startsWith("set local ")) return [];
            if (sql.startsWith("select pg_catalog.current_database()")) return [identity];
            if (sql.startsWith("select pg_try_advisory_xact_lock(")) return [{ acquired: true }];
            assert.deepEqual(values, [executor]);
            if (sql === grantSql || sql === revokeSql) {
              // postgres.js sends the statement only when its query is awaited.
              return {
                then(resolve) {
                  pending = sql === grantSql;
                  events.push(pending ? "grant" : "revoke");
                  resolve([]);
                },
              };
            }
            assert.match(sql, /^select p\.oid::text as provisioner,/);
            events.push(pending ? "read present" : "read absent");
            return [
              {
                authorized: true,
                provisioner: "123",
                member: pending,
                inherits: pending,
                can_set: pending,
                edges: pending ? [["123", false, true, true]] : [],
              },
            ];
          });
          committed = pending;
          events.push("commit");
        },
        async end(options) {
          assert.deepEqual(options, { timeout: 5 });
          events.push("close start");
          await new Promise((resolve) => setImmediate(resolve));
          events.push("closed");
        },
      };
    });
    assert.equal(committed, operation === "provision");
    assert.deepEqual(events, ["connect", ...expectedEvents, "commit", "close start", "closed"]);
  }
});

test("repair reports fixed failure details while preserving acknowledged outcomes", async (t) => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const inventory = JSON.parse(read("db-permissions-repair-inventory.json"));
  const owner = "repair_owner";
  const migrator = "two_web_migrate";
  const before = "a".repeat(64);
  const after = "b".repeat(64);
  const plan = JSON.stringify({
    before,
    after,
    identity: hash(`postgres\0${owner}`),
    owners: inventory.map(() => owner),
  });
  const fixtureEnv = {
    PRODUCTION_DB_REPAIR_PLAN: plan,
    PRODUCTION_DB_REPAIR_PLAN_SHA256: hash(plan),
    PRODUCTION_DB_REPAIR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
  };
  const snapshot = (repaired) => ({
    digest: repaired ? after : before,
    state: JSON.stringify({
      ledger: {
        count: 34,
        digest: "b1d91750ac74a8ad4744bb603bcae55bd23b919ecdae7621c54ff0fece4b245c",
        ids: "c".repeat(64),
      },
      inventory: {
        ...Object.fromEntries(
          inventory.map(([name, kind, parent]) => [
            name,
            [kind === "TABLE" ? "r" : "S", repaired ? migrator : owner, parent],
          ]),
        ),
        "public.web_session_grace": ["r", owner, null],
      },
      defaults: [
        ["S", "two_web_app", ["SELECT", "USAGE"]],
        ...(repaired
          ? []
          : [
              ["r", "two_web_app", ["INSERT", "SELECT", "UPDATE", "DELETE"]],
              ["r", "two_web_backup", ["SELECT"]],
              ["S", "two_web_backup", ["SELECT", "USAGE"]],
            ]),
      ].flatMap(([kind, grantee, rights]) =>
        rights.map((privilege_type) => ({
          schema: "public",
          owner: migrator,
          grantor: migrator,
          is_grantable: false,
          kind,
          grantee,
          privilege_type,
        })),
      ),
      drizzle_access: [repaired, repaired],
      object_acl: [],
      migrator_ready: repaired,
    }),
  });
  const assertFailure = (operation, fixture, code, detail, env = fixtureEnv) => {
    // Substitute postgres before loading the CLI, so the subprocess cannot connect.
    const cli = spawnSync(
      process.execPath,
      [
        "--import",
        fileURLToPath(new URL("fixtures/db-repair-close/preload.mjs", import.meta.url)),
        fileURLToPath(new URL("db-permissions-repair.mjs", import.meta.url)),
        operation,
      ],
      { env: { ...env, REPAIR_CLOSE_FIXTURE: JSON.stringify(fixture) }, encoding: "utf8" },
    );
    assert.ifError(cli.error);
    assert.equal(cli.signal, null);
    assert.equal(cli.stdout, "");
    assert.equal(cli.stderr, "");
    assert.equal(cli.status, code);
    const protectedStep = shell(
      workflow.jobs.repair.steps.at(-1).run,
      { OPERATION: operation, FIXTURE_STATUS: String(cli.status) },
      `node() {
        printf 'fixture stdout'; printf 'fixture driver detail' >&2; return "$FIXTURE_STATUS";
      }`,
    );
    assert.equal(protectedStep.status, 1);
    assert.equal(protectedStep.stdout, "");
    assert.equal(protectedStep.stderr, `${detail}\n`);
  };

  await t.test("invalid plan emits the admission label", () => {
    assertFailure("forward", {}, 30, "Plan or endpoint admission failed.", {
      ...fixtureEnv,
      PRODUCTION_DB_REPAIR_PLAN_SHA256: "0".repeat(64),
    });
  });
  await t.test("stale identity emits the session label", () => {
    const stalePlan = JSON.stringify({ ...JSON.parse(plan), identity: hash("postgres\0retired") });
    assertFailure("forward", {}, 31, "Connection or session setup failed.", {
      ...fixtureEnv,
      PRODUCTION_DB_REPAIR_PLAN: stalePlan,
      PRODUCTION_DB_REPAIR_PLAN_SHA256: hash(stalePlan),
    });
  });
  await t.test("unclassified catalog emits the readback label", () => {
    assertFailure(
      "readback",
      { states: [{ ...snapshot(false), digest: "d".repeat(64) }] },
      40,
      "Readback phase failed.",
    );
  });

  for (const {
    operation,
    acknowledge,
    states,
    outcome,
    code,
    detail,
    rejectStatement,
    sqlstate,
  } of [
    {
      operation: "forward",
      acknowledge: true,
      states: [false, true],
      outcome: "committed",
      code: 12,
      detail: "Connection close failed after the transaction was acknowledged.",
    },
    {
      operation: "undo",
      acknowledge: true,
      states: [true, false],
      outcome: "committed",
      code: 12,
      detail: "Connection close failed after the transaction was acknowledged.",
    },
    {
      operation: "forward",
      acknowledge: false,
      states: [false, true],
      outcome: "committed",
      code: 39,
      detail: "Transaction completion was not acknowledged.",
    },
    {
      operation: "readback",
      acknowledge: true,
      states: [false],
      outcome: "before",
      code: 13,
      detail: "Connection close failed after reading the approved pre-repair state.",
    },
    {
      operation: "readback",
      acknowledge: true,
      states: [true],
      outcome: "after",
      code: 14,
      detail: "Connection close failed after reading the approved post-repair state.",
    },
    {
      operation: "forward",
      states: [],
      rejectStatement: "lock table public.discord_event_snapshots",
      sqlstate: "55P03",
      code: 41,
      detail: "Snapshot lock was unavailable.",
    },
    {
      operation: "forward",
      states: [],
      rejectStatement: "lock table drizzle.__drizzle_migrations",
      sqlstate: "55P03",
      code: 42,
      detail: "Ledger or catalog lock was unavailable.",
    },
    {
      operation: "forward",
      states: [],
      rejectStatement: "lock table drizzle.__drizzle_migrations",
      sqlstate: "42501",
      code: 34,
      detail: "Ledger or catalog lock phase failed.",
    },
  ]) {
    await t.test(`${operation} exit ${code}`, async () => {
      const fixture = { states: states.map(snapshot), acknowledge, rejectStatement, sqlstate };
      const transactionError = new Error("fixture transaction driver detail");
      const events = [];
      assertFailure(operation, fixture, code, detail);

      await assert.rejects(
        runRepair(operation, fixtureEnv, () =>
          repairClientWithCloseFailure(fixture, events, transactionError),
        ),
        acknowledge
          ? {
              outcome,
              message:
                "Database permissions connection cleanup failed after an acknowledged outcome.",
            }
          : (error) => error === transactionError,
      );
      const mutations =
        operation === "readback" ? 0 : inventory.filter(([, , parent]) => !parent).length + 5;
      assert.deepEqual(
        events,
        rejectStatement
          ? ["begin", "end:5"]
          : ["begin", ...Array(mutations).fill("mutation"), outcome, "end:5"],
      );
    });
  }
});

test("repair dispatch isolates the credential and pins protected main and the same attempt", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.jobs.preflight.environment, undefined);
  const job = workflow.jobs.repair;
  assert.equal(job.environment, "production");
  assert.equal(job.needs, "preflight");
  assert.deepEqual(workflow.concurrency, {
    group: "web-migrate-production",
    "cancel-in-progress": false,
  });
  assert.deepEqual(job.steps[1].with, {
    ref: "${{ github.sha }}",
    "persist-credentials": false,
    "fetch-depth": 0,
  });
  const scope = workflow.jobs.preflight.steps[0];
  const gate = job.steps[0];
  const run = job.steps.at(-1);
  const sha = "a".repeat(40);
  const context = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    BROADER_SCOPE_SECRETS: "false",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_OUTPUT: "/dev/null",
  };
  assert.equal(shell(scope.run, context).status, 0);
  for (const override of [
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REF: "refs/tags/main" },
    { GITHUB_EVENT_NAME: "workflow_call" },
    { BROADER_SCOPE_SECRETS: "true" },
  ]) {
    assert.equal(shell(scope.run, { ...context, ...override }).status, 1);
  }
  const pins = {
    CHECKED_ATTEMPT: "2",
    GITHUB_RUN_ATTEMPT: "2",
    APPROVED_SHA: sha,
    GITHUB_SHA: sha,
    PLAN_SHA256: "b".repeat(64),
  };
  assert.equal(shell(gate.run, pins).status, 0);
  for (const override of [
    { CHECKED_ATTEMPT: "1" },
    { APPROVED_SHA: "not-a-sha" },
    { APPROVED_SHA: "" },
    { PLAN_SHA256: "" },
  ]) {
    assert.equal(shell(gate.run, { ...pins, ...override }).status, 1);
  }
  const dsn = "${{ secrets.PRODUCTION_DB_REPAIR_DATABASE_URL }}";
  assert.equal(run.env.PRODUCTION_DB_REPAIR_DATABASE_URL, dsn);
  assert.equal(JSON.stringify(workflow).split(dsn).length, 2);
  for (const [operation, code, line] of [
    ["forward", 0, "Database permissions repair committed."],
    ["undo", 0, "Database permissions repair inverse committed."],
    ["readback", 10, "Database permissions match the approved pre-repair state."],
    ["readback", 11, "Database permissions match the approved post-repair state."],
    ["forward", 143, "Database permissions operation did not confirm an outcome."],
    ["undo", 10, "Database permissions operation did not confirm an outcome."],
  ]) {
    const result = shell(
      run.run,
      { OPERATION: operation },
      `node() {
      printf 'fixture credential to stdout'; printf 'fixture driver diagnostic' >&2; return ${code};
    }`,
    );
    const success = code === 0 || operation === "readback";
    assert.equal(result.status, success ? 0 : 1);
    assert.equal(result.stdout, success ? `${line}\n` : "");
    assert.equal(result.stderr, success ? "" : `${line}\n`);
  }
});

test("executor CLI distinguishes acknowledged membership from an unconfirmed transaction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "executor-close-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const migration = new URL("./db-migrate.mjs", import.meta.url);
  const executor = fileURLToPath(new URL("./db-repair-executor.mjs", import.meta.url));
  const preload = join(dir, "preload.mjs");
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    preload,
    `
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "postgres" && context.parentURL === ${JSON.stringify(migration.href)}) {
          return { url: pathToFileURL(${JSON.stringify(driver)}).href, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
  `,
  );
  writeFileSync(
    driver,
    `
    import { writeFileSync } from "node:fs";
    const { FIXTURE_FAILURE, FIXTURE_OPERATION } = process.env;
    const events = [];
    process.on("exit", () => writeFileSync(3, JSON.stringify(events)));
    export default function postgres() {
      events.push("connect");
      let present = (FIXTURE_OPERATION === "revoke") !== FIXTURE_FAILURE.includes("no-op");
      const tx = (strings, value) => {
        if (typeof strings === "string") return strings;
        const query = strings.join("?");
        if (query.startsWith("set local ")) return [];
        if (query.includes("current_database()")) {
          return [{ database: "postgres", authenticated: "fixture", effective: "fixture" }];
        }
        if (query.includes("pg_try_advisory_xact_lock")) return [{ acquired: true }];
        if (query.includes("from pg_namespace") && value === "fixture_executor") {
          events.push("rights:" + present);
          return [{
            provisioner: "1", authorized: true, member: present, inherits: present,
            can_set: present && FIXTURE_FAILURE !== "rights",
            edges: present ? [["1", false, true, true]] : [],
          }];
        }
        const verb = query.split(" ", 1)[0];
        if ((verb === "grant" || verb === "revoke") && value === "fixture_executor") {
          events.push(verb);
          present = verb === "grant";
          return [];
        }
        throw new Error("unexpected synthetic statement");
      };
      return {
        async begin(options, callback) {
          events.push(options);
          await callback(tx);
          events.push("callback complete");
          if (FIXTURE_FAILURE === "unsettled") await new Promise(() => {});
          if (FIXTURE_FAILURE.includes("commit")) throw new Error("synthetic commit error");
          events.push("acknowledged");
        },
        async end({ timeout }) {
          events.push("close:" + timeout);
          if (FIXTURE_FAILURE.includes("close")) throw new Error("synthetic close error");
        },
      };
    }
  `,
  );

  const identity = createHash("sha256").update("postgres\0fixture").digest("hex");
  const envForOperation = (operation) => {
    const raw = JSON.stringify({ operation, identity, executor: "fixture_executor" });
    return {
      PRODUCTION_DB_EXECUTOR_PLAN: raw,
      PRODUCTION_DB_EXECUTOR_PLAN_SHA256: createHash("sha256").update(raw).digest("hex"),
      PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:fixture-password@${PLANETSCALE_PRODUCTION_HOST}:5432/postgres?sslmode=verify-full`,
    };
  };
  for (const [operation, failure, code] of [
    ["provision", "", 0],
    ["revoke", "", 0],
    ["provision", "close", 20],
    ["revoke", "close", 21],
    ["provision", "no-op close", 20],
    ["revoke", "no-op close", 21],
    ["revoke", "commit", 1],
    ["provision", "commit and close", 1],
    ["provision", "rights", 1],
    ["revoke", "unsettled", 13],
  ]) {
    const label = `${operation} with ${failure || "no failure"}`;
    const result = spawnSync(process.execPath, ["--import", preload, executor, operation], {
      env: {
        FIXTURE_FAILURE: failure,
        FIXTURE_OPERATION: operation,
        ...envForOperation(operation),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      timeout: 5000,
    });
    const wanted = operation === "provision";
    const alreadyCompliant = failure.includes("no-op");
    const unsettled = failure === "unsettled";
    assert.ifError(result.error);
    assert.equal(result.stdout, "", label);
    if (unsettled) {
      assert.doesNotMatch(result.stderr, /fixture-password|fixture_executor/, label);
    } else {
      assert.equal(result.stderr, "", label);
    }
    assert.deepEqual(
      JSON.parse(result.output[3]),
      [
        "connect",
        "isolation level read committed",
        `rights:${alreadyCompliant ? wanted : !wanted}`,
        ...(alreadyCompliant ? [] : [wanted ? "grant" : "revoke", `rights:${wanted}`]),
        ...(failure === "rights" ? [] : ["callback complete"]),
        ...(unsettled || failure === "rights" || failure.includes("commit")
          ? []
          : ["acknowledged"]),
        ...(unsettled ? [] : ["close:5"]),
      ],
      label,
    );
    assert.equal(result.status, code, label);
  }

  const transactionError = new Error("synthetic transaction rejection");
  let closeAttempts = 0;
  await assert.rejects(
    runExecutorAuthority("provision", envForOperation("provision"), () => ({
      async begin() {
        throw transactionError;
      },
      async end() {
        closeAttempts += 1;
        throw new Error("synthetic close rejection");
      },
    })),
    (error) => error === transactionError,
  );
  assert.equal(closeAttempts, 1);
});

test("database repair recovery pins an unchanged dispatcher and a main ancestor", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "db-repair-revision-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path, contents) => {
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  const repair = ".github/workflows/db-permissions-repair.yml";
  const executor = ".github/workflows/db-repair-executor.yml";
  const isolation = ".github/workflows/db-serving-ledger-isolation.yml";
  const selector = ".github/scripts/select-db-repair-revision.sh";
  const isolationSelector = ".github/scripts/select-db-serving-isolation-revision.sh";
  const releaseInputs = [
    "drizzle/1034_event-echoes.sql",
    "ci/db-repair-executor.mjs",
    ".github/workflows/deploy.yml",
  ];
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "-qm", "before recovery rollout", "--allow-empty");
  const beforeRollout = git("rev-parse", "HEAD");
  for (const path of [repair, executor, selector]) write(path, read(`../${path}`));
  git("add", ".");
  git("commit", "-qm", "repair recovery available");
  const beforeIsolation = git("rev-parse", "HEAD");
  for (const path of [isolation, isolationSelector]) write(path, read(`../${path}`));
  for (const path of releaseInputs) write(path, "Reviewed source fixture\n");
  git("add", ".");
  git("commit", "-qm", "candidate with exact release approval");
  const approved = git("rev-parse", "HEAD");
  const unrelatedDoc = "docs/contributing-example.md";
  write(unrelatedDoc, "# Unrelated prose\n");
  git("add", ".");
  git("commit", "-qm", "main advanced with unrelated prose");
  const tip = git("rev-parse", "HEAD");
  git("checkout", "--detach", approved);
  git("commit", "-qm", "unmerged source", "--allow-empty");
  const unrelated = git("rev-parse", "HEAD");

  const select = (path, operation, dispatch, pin, workflowSha = dispatch) => {
    git("checkout", "--detach", dispatch);
    const yaml = parse(readFileSync(join(cwd, path), "utf8"));
    const step = Object.values(yaml.jobs)
      .flatMap((job) => job.steps)
      .find(
        ({ name }) =>
          name ===
          (path === isolation
            ? "Select the approved serving isolation revision"
            : "Select the approved database repair revision"),
      );
    const result = spawnSync("/bin/bash", ["-c", step.run], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        OPERATION: operation,
        APPROVED_SHA: pin,
        GITHUB_SHA: dispatch,
        GITHUB_WORKFLOW_SHA: workflowSha,
      },
    });
    return [result.status, git("rev-parse", "HEAD")];
  };
  const diagnostic = fileURLToPath(new URL("./diagnose-db-repair-revision.mjs", import.meta.url));
  const diagnose = (...shas) =>
    spawnSync(process.execPath, [diagnostic, ...shas], { cwd, encoding: "utf8" });
  const compare = (dispatch, pin = approved) => {
    const result = diagnose(pin, dispatch);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  // Give the fixture a valid source and exact pins. CI, staging, isolation and
  // independent release approval are operator evidence outside this workflow.
  assert.deepEqual(select(repair, "forward", approved, approved), [0, approved]);
  assert.equal(compare(approved).forward, "SHA matches");
  assert.deepEqual(select(repair, "forward", tip, tip), [0, tip]);
  assert.deepEqual(select(executor, "provision", tip, tip), [0, tip]);
  assert.deepEqual(select(executor, "restore-provision", tip, tip), [0, tip]);
  assert.deepEqual(select(executor, "restore-provision", tip, approved), [1, tip]);
  assert.deepEqual(select(isolation, "forward", tip, tip), [0, tip]);
  for (const [path, operation] of [
    [repair, "undo"],
    [repair, "readback"],
    [executor, "revoke"],
    [executor, "restore-revoke"],
    [isolation, "undo"],
    [isolation, "readback"],
  ]) {
    assert.deepEqual(select(path, operation, tip, approved), [0, approved]);
    assert.deepEqual(select(path, operation, tip, unrelated), [1, tip]);
    assert.deepEqual(select(path, operation, tip, approved, unrelated), [1, tip]);
    assert.deepEqual(select(path, operation, tip, beforeRollout), [1, tip]);
  }
  assert.deepEqual(select(repair, "forward", tip, approved), [1, tip]);
  assert.deepEqual(compare(tip), {
    approved,
    dispatch: tip,
    forward: "Dispatch SHA differs from approval pin",
    undo: "Revision check matches",
    unavailableDispatchPaths: [],
    changedRecoveryPaths: [],
    changedPaths: [unrelatedDoc],
  });
  for (const operation of ["forward", "undo"]) {
    assert.deepEqual(select(repair, operation, approved, approved, ""), [1, approved]);
  }
  for (const shas of [
    [unrelated, tip],
    ["f".repeat(40), tip],
    [approved],
    [approved.slice(0, 7), tip],
    [approved, `${tip}f`],
    [`g${approved.slice(1)}`, tip],
  ]) {
    const result = diagnose(...shas);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
  for (const path of releaseInputs) {
    git("checkout", "--detach", approved);
    write(path, "Changed source fixture\n");
    git("add", ".");
    git("commit", "-qm", `changed ${path}`);
    const changed = git("rev-parse", "HEAD");
    assert.deepEqual(select(repair, "forward", changed, approved), [1, changed]);
    assert.deepEqual(select(repair, "undo", changed, approved), [0, approved]);
    const comparison = compare(changed);
    assert.equal(comparison.forward, "Dispatch SHA differs from approval pin");
    assert.equal(comparison.undo, "Revision check matches");
    assert.deepEqual(comparison.changedRecoveryPaths, []);
    assert.deepEqual(comparison.changedPaths, [path]);
  }
  assert.deepEqual(select(executor, "provision", tip, approved), [1, tip]);
  assert.deepEqual(select(isolation, "forward", tip, approved), [1, tip]);
  assert.deepEqual(select(repair, "undo", tip, beforeIsolation), [0, beforeIsolation]);
  assert.deepEqual(select(repair, "readback", tip, beforeIsolation), [0, beforeIsolation]);
  assert.deepEqual(select(executor, "revoke", tip, beforeIsolation), [0, beforeIsolation]);
  assert.deepEqual(select(isolation, "undo", tip, beforeIsolation), [1, tip]);
  write(isolation, `${read(`../${isolation}`)}\n# changed isolation dispatcher\n`);
  git("commit", "-qam", "changed isolation dispatcher");
  const changedIsolationWorkflow = git("rev-parse", "HEAD");
  assert.deepEqual(select(isolation, "undo", changedIsolationWorkflow, approved), [
    1,
    changedIsolationWorkflow,
  ]);
  git("checkout", "--detach", tip);
  write(isolationSelector, `${read(`../${isolationSelector}`)}\n# changed isolation selector\n`);
  git("commit", "-qam", "changed isolation selector");
  const changedIsolation = git("rev-parse", "HEAD");
  assert.deepEqual(select(isolation, "undo", changedIsolation, approved), [1, changedIsolation]);
  write(repair, `${read(`../${repair}`)}\n# changed dispatcher\n`);
  git("commit", "-qam", "changed dispatcher");
  const changed = git("rev-parse", "HEAD");
  assert.deepEqual(select(repair, "undo", changed, approved), [1, changed]);
  assert.equal(compare(changed).undo, "Workflow or selector changed");
  assert.deepEqual(compare(changed).changedRecoveryPaths, [repair]);
  git("checkout", "--detach", tip);
  write(selector, `${read(`../${selector}`)}\n# changed selector\n`);
  git("commit", "-qam", "changed selector");
  const changedSelector = git("rev-parse", "HEAD");
  assert.deepEqual(select(executor, "revoke", changedSelector, approved), [1, changedSelector]);
  assert.deepEqual(select(repair, "undo", changedSelector, approved), [1, changedSelector]);
  assert.deepEqual(compare(changedSelector).changedRecoveryPaths, [selector]);

  git("checkout", "--detach", tip);
  chmodSync(join(cwd, selector), 0o755);
  git("update-index", "--chmod=+x", selector);
  git("commit", "-qm", "made selector executable");
  const executableSelector = git("rev-parse", "HEAD");
  const executable = compare(executableSelector, executableSelector);
  assert.equal(executable.undo, "Revision check matches");
  assert.deepEqual(executable.unavailableDispatchPaths, []);

  git("checkout", "--detach", tip);
  git("rm", selector);
  git("commit", "-qm", "removed selector");
  const removedSelector = git("rev-parse", "HEAD");
  assert.deepEqual(select(repair, "undo", removedSelector, approved), [1, removedSelector]);
  const removed = compare(removedSelector);
  assert.equal(removed.undo, "Workflow or selector unavailable at dispatch");
  assert.deepEqual(removed.unavailableDispatchPaths, [selector]);
  assert.deepEqual(removed.changedRecoveryPaths, [selector]);
  const stillMissing = compare(removedSelector, removedSelector);
  assert.equal(stillMissing.forward, "Workflow or selector unavailable at dispatch");
  assert.equal(stillMissing.undo, removed.undo);
  assert.deepEqual(stillMissing.changedRecoveryPaths, []);

  const nestedPath = `${selector}/placeholder`;
  write(nestedPath, "A directory cannot serve as the selector.\n");
  git("add", nestedPath);
  git("commit", "-qm", "replaced selector with a directory");
  const directorySelector = git("rev-parse", "HEAD");
  assert.deepEqual(select(repair, "undo", directorySelector, approved), [1, directorySelector]);
  const directory = compare(directorySelector);
  assert.equal(directory.undo, removed.undo);
  assert.deepEqual(directory.unavailableDispatchPaths, [selector]);
  assert.ok(directory.changedPaths.includes(nestedPath));
});

test("executor authority refuses mismatched membership before any write", async () => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const executor = "repair_executor";
  const provisioner = "repair_provisioner";
  const identity = { database: "postgres", authenticated: provisioner, effective: provisioner };
  const plan = JSON.stringify({
    operation: "revoke",
    executor,
    identity: hash(`postgres\0${provisioner}`),
  });
  const env = {
    PRODUCTION_DB_EXECUTOR_PLAN: plan,
    PRODUCTION_DB_EXECUTOR_PLAN_SHA256: hash(plan),
    PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
  };
  const approvedEdge = ["123", false, true, true];

  for (const edge of [["456", false, true, true], ["123", true, true, true], approvedEdge]) {
    const events = [];
    const attempt = runExecutorAuthority("revoke", env, () => ({
      async begin(_isolation, run) {
        let present = true;
        try {
          await run((strings, ...values) => {
            if (typeof strings === "string") {
              assert.equal(strings, executor);
              return strings;
            }
            const sql = strings.join("?").trim().replace(/\s+/g, " ");
            if (sql.startsWith("set local ")) return [];
            if (sql.startsWith("select pg_catalog.current_database()")) return [identity];
            if (sql.startsWith("select pg_try_advisory_xact_lock(")) return [{ acquired: true }];
            assert.deepEqual(values, [executor]);
            if (/^(grant|revoke)\b/i.test(sql)) {
              events.push("write");
              assert.equal(sql, "revoke two_web_migrate from ? granted by current_user restrict");
              present = false;
              return [];
            }
            assert.match(sql, /^select p\.oid::text as provisioner,/);
            events.push(present ? "read present" : "read absent");
            return [
              {
                authorized: true,
                provisioner: "123",
                member: present,
                inherits: present,
                can_set: present,
                edges: present ? [edge] : [],
              },
            ];
          });
          events.push("commit");
        } catch (error) {
          events.push("rollback");
          throw error;
        }
      },
      async end(options) {
        assert.deepEqual(options, { timeout: 5 });
        events.push("close");
      },
    }));

    if (edge === approvedEdge) {
      await attempt;
      assert.deepEqual(events, ["read present", "write", "read absent", "commit", "close"]);
    } else {
      await assert.rejects(attempt, {
        code: "ERR_ASSERTION",
        actual: [edge],
        expected: [approvedEdge],
      });
      assert.deepEqual(events, ["read present", "rollback", "close"]);
    }
  }
});

function repairPlanFixture() {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const inventory = JSON.parse(read("db-permissions-repair-inventory.json"));
  const before = "a".repeat(64);
  const identity = {
    database: "postgres",
    authenticated: "approved_executor",
    effective: "approved_executor",
  };
  const plan = JSON.stringify({
    before,
    after: "b".repeat(64),
    identity: hash(`${identity.database}\0${identity.authenticated}`),
    owners: inventory.map(() => identity.effective),
  });
  const env = {
    PRODUCTION_DB_REPAIR_PLAN: plan,
    PRODUCTION_DB_REPAIR_PLAN_SHA256: hash(plan),
    PRODUCTION_DB_REPAIR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
  };
  return { env, before, identity };
}

test("repair refuses missing plan provenance and stale live identity before a write", async () => {
  const { env } = repairPlanFixture();
  const staleIdentity = {
    database: "postgres",
    authenticated: "stale_executor",
    effective: "stale_executor",
  };

  for (const operation of ["forward", "undo"]) {
    await assert.rejects(
      runRepair(operation, { ...env, PRODUCTION_DB_REPAIR_PLAN_SHA256: "" }, () =>
        assert.fail("Unexpected connection without pinned plan bytes"),
      ),
      /raw && raw.length/,
    );

    const statements = [];
    let closed = false;
    await assert.rejects(
      runRepair(operation, env, () => ({
        begin: async (_, run) =>
          run(([sql]) => {
            statements.push(sql);
            return sql.startsWith("select pg_catalog.current_database()") ? [staleIdentity] : [];
          }),
        end: async () => {
          closed = true;
        },
      })),
      /database or role identity did not match/,
    );
    assert.equal(statements.length, 5);
    assert.ok(statements.slice(0, 4).every((sql) => sql.startsWith("set local ")));
    assert.match(statements.at(-1), /^select pg_catalog\.current_database\(\)/);
    assert.equal(closed, true);
  }
});

test("repair readback refuses an unapproved catalog digest in a read-only transaction", async () => {
  const { env, before, identity } = repairPlanFixture();
  const snapshotSql = read("db-permissions-repair-state.sql");
  const state = JSON.stringify({
    ledger: {
      count: 34,
      digest: "b1d91750ac74a8ad4744bb603bcae55bd23b919ecdae7621c54ff0fece4b245c",
      ids: "d".repeat(64),
    },
  });

  for (const digest of ["c".repeat(64), before]) {
    const calls = [];
    const tx = ([sql]) => {
      calls.push(sql);
      return sql.startsWith("select pg_catalog.current_database()") ? [identity] : [];
    };
    tx.unsafe = (sql) => {
      calls.push(sql);
      return [{ digest, state }];
    };

    const result = runRepair("readback", env, (_, options) => {
      calls.push(["connect", options]);
      return {
        begin: async (mode, run) => {
          calls.push(["begin", mode]);
          return run(tx);
        },
        end: async (options) => {
          calls.push(["end", options]);
        },
      };
    });
    if (digest === before) {
      assert.equal(await result, "before");
    } else {
      await assert.rejects(result, { message: "Unclassified repair state" });
    }
    assert.deepEqual(calls, [
      ["connect", { readOnly: true }],
      ["begin", "isolation level repeatable read read only"],
      "set local search_path = pg_catalog",
      "set local lock_timeout = '2s'",
      "set local statement_timeout = '15s'",
      "set local transaction_timeout = '30s'",
      "select pg_catalog.current_database()::text as database,\n    session_user::text as authenticated, current_user::text as effective",
      snapshotSql,
      ["end", { timeout: 5 }],
    ]);
  }
});

test("serving isolation refuses duplicate ACL entries in a digest-matched plan", async (t) => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const acl = { column: "", grantor: "fixture_owner", grantable: false };
  const plan = {
    identity: hash("postgres\0fixture_owner"),
    servingRole: "two_web_app",
    version: "00000000-0000-4000-8000-000000000001",
    artifact: { sourceSha: "a".repeat(40), digest: "b".repeat(64) },
    before: "c".repeat(64),
    after: "d".repeat(64),
    add: [{ ...acl, kind: "table", name: "events", right: "SELECT" }],
    remove: [{ ...acl, kind: "schema", name: "drizzle", right: "USAGE" }],
    membership: [],
  };
  const reachedConnector = new Error("Reached the synthetic connector");
  const connect = t.mock.fn(() => {
    throw reachedConnector;
  });
  const fetchImpl = t.mock.fn(() => assert.fail("Unexpected serving read"));
  const run = (operation, input) => {
    const raw = JSON.stringify(input);
    return runServingIsolation(
      operation,
      "1033_session-roles-checked-at",
      {
        PRODUCTION_DB_ISOLATION_PLAN: raw,
        PRODUCTION_DB_ISOLATION_PLAN_SHA256: hash(raw),
        PRODUCTION_DB_ISOLATION_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
      },
      { connect, fetchImpl },
    );
  };

  for (const operation of ["forward", "undo"]) {
    await assert.rejects(run(operation, plan), (error) => error === reachedConnector);
    connect.mock.resetCalls();
    for (const list of ["add", "remove"]) {
      const duplicate = { ...plan, [list]: [...plan[list], { ...plan[list][0] }] };
      await assert.rejects(
        run(operation, duplicate),
        { code: "ERR_ASSERTION", operator: "strictEqual", actual: 2, expected: 3 },
        `${operation} with a duplicate ${list} entry`,
      );
    }
    assert.equal(connect.mock.callCount(), 0);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("executor rolls back a grant or revoke when the post-write membership query fails", async () => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const executor = "repair_executor";
  const provisioner = "repair_provisioner";
  const identity = { database: "postgres", authenticated: provisioner, effective: provisioner };
  const refusal = new Error("Synthetic post-write membership query failure");

  for (const [operation, wanted, write] of [
    [
      "provision",
      true,
      "grant two_web_migrate to ? with admin false, inherit true, set true granted by current_user",
    ],
    ["revoke", false, "revoke two_web_migrate from ? granted by current_user restrict"],
  ]) {
    const plan = JSON.stringify({
      operation,
      executor,
      identity: hash(`postgres\0${provisioner}`),
    });
    const env = {
      PRODUCTION_DB_EXECUTOR_PLAN: plan,
      PRODUCTION_DB_EXECUTOR_PLAN_SHA256: hash(plan),
      PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
    };

    for (const failPostWrite of [true, false]) {
      const before = !wanted;
      let committed = before;
      const membershipReads = [];
      const lifecycle = [];
      const attempt = runExecutorAuthority(operation, env, () => ({
        async begin(_isolation, run) {
          let pending = committed;
          // Publish changes only when the transaction callback resolves.
          await run((strings, ...values) => {
            if (typeof strings === "string") {
              assert.equal(strings, executor);
              return strings;
            }
            const sql = strings.join("?").trim().replace(/\s+/g, " ");
            if (sql.startsWith("set local ")) return [];
            if (sql.startsWith("select pg_catalog.current_database()")) return [identity];
            if (sql.startsWith("select pg_try_advisory_xact_lock(")) return [{ acquired: true }];
            assert.deepEqual(values, [executor]);
            if (sql === write) {
              // postgres.js executes the write when its query is awaited.
              return {
                then(resolve) {
                  lifecycle.push("write");
                  pending = wanted;
                  resolve([]);
                },
              };
            }
            assert.match(sql, /^select p\.oid::text as provisioner,/);
            membershipReads.push(pending);
            if (failPostWrite && pending === wanted) return Promise.reject(refusal);
            return [
              {
                authorized: true,
                provisioner: "123",
                member: pending,
                inherits: pending,
                can_set: pending,
                edges: pending ? [["123", false, true, true]] : [],
              },
            ];
          });
          committed = pending;
          lifecycle.push("commit");
        },
        async end(options) {
          assert.deepEqual(options, { timeout: 5 });
          lifecycle.push("close");
        },
      }));

      if (failPostWrite) await assert.rejects(attempt, (error) => error === refusal);
      else await attempt;
      assert.deepEqual(membershipReads, [before, wanted]);
      assert.equal(committed, failPostWrite ? before : wanted);
      assert.deepEqual(
        lifecycle,
        failPostWrite ? ["write", "close"] : ["write", "commit", "close"],
      );
    }
  }
});

test("serving isolation readback verifies endpoints and closes without mutation or locks", async () => {
  const database = "postgres";
  const migrationRole = "fixture_executor";
  // Differs from the production default so a dropped login option fails.
  const login = "fixture_runtime_login";
  const firstEnd = "1033_session-roles-checked-at";
  const { entries } = JSON.parse(read("../drizzle/meta/_journal.json"));
  const migrationCount = entries.findIndex(({ tag }) => tag === firstEnd) + 1;
  assert.ok(migrationCount > 0);
  const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const ledger = readMigrationFiles({ migrationsFolder })
    .slice(0, migrationCount)
    .map(({ hash, folderMillis }) => ({ hash, created_at: folderMillis }));
  const requiredRights = publicServingRights.filter(({ name }) => !addedAfter1033.has(name));
  const publicAcl = Array.from(
    Map.groupBy(requiredRights, ({ kind, name, column }) =>
      JSON.stringify([kind, name, column]),
    ).values(),
    (rights) => {
      const [{ kind, name, column }] = rights;
      return {
        kind,
        name,
        column,
        owner: migrationRole,
        direct: rights.map(({ right }) => [right, migrationRole, false]),
      };
    },
  );
  const ledgerSchema = { kind: "schema", name: "drizzle", column: "", owner: migrationRole };
  const ledgerAccess = { ...ledgerSchema, direct: [["USAGE", migrationRole, false]] };
  const ledgerIsolated = { ...ledgerSchema, direct: [] };
  const broadRoles = ["pg_read_all_data", "pg_write_all_data"].map((role) => ({
    role,
    grantor: migrationRole,
    admin: false,
    inherit: true,
    set: false,
  }));
  const before = { acl: [...publicAcl, ledgerAccess], membership: broadRoles };
  const after = { acl: [...publicAcl, ledgerIsolated], membership: [] };
  const unclassified = { ...after, acl: [...publicAcl, ledgerAccess] };
  const catalogQuery = /^with objects as \(/;
  const membershipQuery = /^select role\.rolname/;

  for (const { state, result, allowed } of [
    { state: before, result: "before" },
    { state: after, result: "after", allowed: true },
    { state: unclassified, result: "unclassified" },
    { state: after, result: "missing effective rights", allowed: false },
  ]) {
    // Offer only the ordered readback statements. An advisory lock, explicit
    // relation lock, role change or write fails at the connector boundary.
    const steps = [
      [/^set local search_path = pg_catalog, pg_temp$/, []],
      [/^set local lock_timeout = '500ms'$/, []],
      [/^set local statement_timeout = '5s'$/, []],
      [/^set local transaction_timeout = '25s'$/, []],
      [
        /^select pg_catalog\.current_database\(\)/,
        [{ database, authenticated: migrationRole, effective: migrationRole }],
      ],
      [
        /^select hash, created_at from drizzle\.__drizzle_migrations order by created_at, id limit \?$/,
        ledger,
        [entries.length + 1],
      ],
      [catalogQuery, state.acl, [login]],
      [membershipQuery, state.membership, [login]],
    ];
    if (allowed !== undefined) {
      steps.push(
        [/^WITH runtimes AS \(/, [], [login]],
        [
          /^select bool_and\(case/,
          [{ allowed }],
          [login, login, login, JSON.stringify(requiredRights)],
        ],
      );
    }
    if (allowed) steps.push([/^select rolcanlogin and not/, [{ scoped: true }], [login]]);

    let queryCount = 0;
    const execute = (sql, params) => {
      const step = steps[queryCount++];
      assert.ok(step, `Unexpected readback statement: ${sql}`);
      const [pattern, rows, expectedParams] = step;
      const statement = sql.trim().replace(/\s+/g, " ");
      assert.doesNotMatch(
        statement,
        /;|\bpg_(?:try_)?advisory_|\bfor (?:no key update|key share|update|share)\b/i,
      );
      assert.match(statement, pattern);
      if (expectedParams) assert.deepEqual(params, expectedParams);
      return rows;
    };
    const tx = (strings, ...params) => execute(strings.join("?"), params);
    tx.unsafe = execute;
    const lifecycle = [];
    const { run, plan } = await prepareServingIsolation({
      owner([sql]) {
        if (catalogQuery.test(sql)) return before.acl;
        assert.match(sql, membershipQuery);
        return before.membership;
      },
      login,
      database,
      migrationRole,
      firstEnd,
      timestamps: ledger.map(({ created_at }) => created_at),
      connect(_, options) {
        assert.deepEqual(options, { readOnly: true });
        return {
          async begin(mode, work) {
            lifecycle.push("begin");
            assert.equal(mode, "isolation level repeatable read read only");
            try {
              return await work(tx);
            } finally {
              lifecycle.push("transaction ended");
            }
          },
          async end(options) {
            lifecycle.push("closed");
            assert.deepEqual(options, { timeout: 5 });
          },
        };
      },
    });

    if (result === "unclassified") {
      await assert.rejects(run("readback"), {
        code: "ERR_ASSERTION",
        operator: "strictEqual",
        expected: JSON.parse(plan).after,
      });
    } else if (result === "missing effective rights") {
      await assert.rejects(run("readback"), /Required Web\/Jobs privileges are missing/);
    } else {
      assert.equal(await run("readback"), result);
    }
    assert.equal(queryCount, steps.length, result);
    assert.deepEqual(lifecycle, ["begin", "transaction ended", "closed"], result);
  }
});

test("executor dispatch scopes its credential and suppresses subprocess output", () => {
  const workflow = parse(read("../.github/workflows/db-repair-executor.yml"));
  const { preflight, authority } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.operation.options, [
    "provision",
    "revoke",
    "restore-provision",
    "restore-revoke",
  ]);
  assert.equal(preflight.environment, undefined);
  assert.equal(authority.environment, "production");
  assert.equal(authority.needs, "preflight");
  assert.deepEqual(workflow.concurrency, {
    group: "web-migrate-production",
    "cancel-in-progress": false,
  });
  assert.deepEqual(authority.steps[1].with, {
    ref: "${{ github.sha }}",
    "persist-credentials": false,
    "fetch-depth": 0,
  });
  const gate = authority.steps[0];
  const sha = "a".repeat(40);
  assert.equal(
    shell(gate.run, {
      GITHUB_SHA: sha,
      APPROVED_SHA: sha,
      GITHUB_RUN_ATTEMPT: "2",
      CHECKED_ATTEMPT: "1",
      PLAN_SHA256: "b".repeat(64),
    }).status,
    1,
  );
  const run = authority.steps.at(-1);
  const dsn = "${{ secrets.PRODUCTION_DB_EXECUTOR_DATABASE_URL }}";
  assert.equal(run.env.PRODUCTION_DB_EXECUTOR_DATABASE_URL, dsn);
  assert.equal(JSON.stringify(workflow).split(dsn).length, 2);
  assert.ok(!JSON.stringify(workflow).includes("PRODUCTION_DB_REPAIR_DATABASE_URL"));
  for (const code of [0, 1, 13, 20, 21]) {
    const result = shell(
      run.run,
      { OPERATION: "revoke" },
      `node() { printf 'fixture credential'; printf 'fixture error' >&2; return ${code}; }`,
    );
    assert.equal(result.status, code === 0 ? 0 : 1);
    assert.equal(result.stdout, code ? "" : "Approved executor membership state confirmed.\n");
    assert.equal(
      result.stderr,
      code ? "Executor membership operation did not confirm an outcome.\n" : "",
    );
  }
});

test("executor authority refuses changed plan bytes before connecting", async (t) => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const operation = "provision";
  const identity = hash("postgres\0repair_provisioner");
  const plan = JSON.stringify({ operation, executor: "repair_executor", identity });
  const approvedDigest = hash(plan);
  const env = {
    PRODUCTION_DB_EXECUTOR_PLAN: plan,
    PRODUCTION_DB_EXECUTOR_PLAN_SHA256: approvedDigest,
    PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`,
  };
  const admitted = new Error("Fixture reached the transaction boundary");
  const connect = t.mock.fn((config) => {
    assert.equal(config.identity, identity);
    return {
      async begin() {
        throw admitted;
      },
      async end() {},
    };
  });

  // A trailing space preserves the parsed plan and changes the approved bytes.
  const changedPlan = `${plan} `;
  await assert.rejects(
    runExecutorAuthority(operation, { ...env, PRODUCTION_DB_EXECUTOR_PLAN: changedPlan }, connect),
    { code: "ERR_ASSERTION", actual: hash(changedPlan), expected: approvedDigest },
  );
  assert.equal(connect.mock.callCount(), 0);

  await assert.rejects(
    runExecutorAuthority(operation, env, connect),
    (error) => error === admitted,
  );
  assert.equal(connect.mock.callCount(), 1);
});
