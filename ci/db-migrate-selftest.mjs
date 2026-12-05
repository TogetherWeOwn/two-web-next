import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  PLANETSCALE_PRODUCTION_BRANCH_ID,
  PLANETSCALE_PRODUCTION_HOST,
  PLANETSCALE_STAGING_BRANCH_ID,
  PLANETSCALE_STAGING_HOST,
  assertProductionIdentity,
  captureDriverRaceCrashes,
  isDriverConnectionRaceCrash,
  migrationClient,
  migrationConfig,
  runMigration,
  safeMigrationError,
} from "./db-migrate.mjs";
import { runRepair } from "./db-permissions-repair.mjs";
import { runExecutorAuthority } from "./db-repair-executor.mjs";
import { rehearseProjection } from "./fixtures/web-readiness-projection.mjs";
import { assertReadinessResponseBounds } from "./fixtures/web-readiness-response.mjs";
import { OwnershipRefusal, assertMigratorOwnership } from "./migration-ownership.mjs";
import {
  DefaultAclRefusal,
  SEQUENCE_RIGHTS,
  TABLE_RIGHTS,
  assertRuntimeDefaultAcl,
  assertServingLedgerIsolation,
  validateMigrationSql,
} from "./migration-runtime-rights.mjs";
import { checkProductionIdentity } from "./production-db-identity.mjs";
import { rehearseWebReadiness } from "./web-readiness-rehearsal.mjs";

const mainEnv = {
  GITHUB_REF: "refs/heads/main",
  MIGRATION_TARGET: "staging",
  STAGING_MIGRATION_HOLD: "false",
};
const script = fileURLToPath(new URL("./db-migrate.mjs", import.meta.url));
const source = fileURLToPath(new URL("../drizzle", import.meta.url));
const journal = JSON.parse(readFileSync(join(source, "meta/_journal.json"), "utf8"));
const tags = journal.entries.map((entry) => entry.tag);
// Within the runner's 3-hour cap for the whole selftest run.
const applyNotAfter = new Date(Date.now() + 2 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const productionEnv = {
  MIGRATION_TARGET: "production",
  PRODUCTION_DEPLOY_ENABLED: "true",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SHA: "a".repeat(40),
  PRODUCTION_MIGRATION_APPROVED_SHA: "a".repeat(40),
  PRODUCTION_MIGRATION_IDENTITY_SHA256: "b".repeat(64),
  PRODUCTION_MIGRATION_APPROVED_PENDING_TAGS: tags.join(","),
  PRODUCTION_MIGRATION_APPLY_NOT_AFTER: applyNotAfter,
  PRODUCTION_MIGRATION_DISPATCH_NOT_AFTER: applyNotAfter,
  PRODUCTION_MIGRATION_DISPATCH_PENDING_TAGS: tags.join(","),
};
const identityHash = (database, role) =>
  createHash("sha256").update(database).update(Buffer.of(0)).update(role).digest("hex");

test(
  "readiness traffic accepts the byte limit and cancels an oversized stream",
  assertReadinessResponseBounds,
);

test("permissions repair rejects an unpinned plan before opening a client", async () => {
  await assert.rejects(
    runRepair("forward", { PRODUCTION_DB_REPAIR_PLAN: "{}" }, () => {
      assert.fail("unexpected connection");
    }),
    /raw && raw.length/,
  );
});

test("executor authority rejects malformed, oversized and mismatched plans before connecting", async () => {
  const plan = { operation: "revoke", identity: "a".repeat(64), executor: "repair_legacy" };
  for (const [raw, expected] of [
    ["{", SyntaxError],
    [JSON.stringify(plan).padEnd(1025), /Executor plan exceeds/],
    [JSON.stringify(plan), /Executor plan operation does not match/],
  ]) {
    await assert.rejects(
      runExecutorAuthority(
        "provision",
        {
          PRODUCTION_DB_EXECUTOR_PLAN: raw,
          PRODUCTION_DB_EXECUTOR_PLAN_SHA256: createHash("sha256").update(raw).digest("hex"),
          PRODUCTION_DB_EXECUTOR_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:fixture-password@${PLANETSCALE_PRODUCTION_HOST}:5432/postgres?sslmode=verify-full`,
        },
        () => assert.fail("unexpected connection"),
      ),
      expected,
    );
  }
});

test("permissions repair pins the catalog, preserves the ledger and reverses the exact changes", async () => {
  await fixture(async ({ client, url }) => {
    const inventory = JSON.parse(
      readFileSync(new URL("db-permissions-repair-inventory.json", import.meta.url), "utf8"),
    );
    const snapshot = readFileSync(
      new URL("db-permissions-repair-state.sql", import.meta.url),
      "utf8",
    );
    const createdApp = await ensureRuntimeRole(client);
    const roles = [
      "two_web_migrate",
      "two_web_backup",
      "repair_legacy",
      "repair_other",
      "repair-provisioner",
    ];
    const createdRoles = [];
    const executor = postgres(url.href, { username: "repair_legacy", max: 1 });
    const provisioner = postgres(url.href, { username: "repair-provisioner", max: 1 });
    try {
      for (const role of roles) {
        await client.unsafe(`create role "${role}" nologin`);
        createdRoles.push(role);
      }
      await client
        .unsafe(`
        alter role repair_legacy login password 'ci';
        alter role "repair-provisioner" login password 'ci';
        grant two_web_migrate to "repair-provisioner" with admin true, inherit false, set false;
        grant repair_other, pg_maintain, pg_read_all_stats to repair_legacy;
        create schema drizzle authorization repair_legacy;
        grant create on database "${url.pathname.slice(1)}" to two_web_migrate;
        grant usage, create on schema public to repair_legacy, repair_other, two_web_migrate;
        grant usage on schema drizzle to two_web_app;
        create table public.web_session_grace (id int);
        create table drizzle.__drizzle_migrations (id serial primary key, hash text, created_at bigint);
        alter table drizzle.__drizzle_migrations owner to repair_legacy;
        grant select on drizzle.__drizzle_migrations to two_web_app;
        alter default privileges for role two_web_migrate in schema public
          grant select, insert, update, delete on tables to two_web_app;
        alter default privileges for role two_web_migrate in schema public
          grant select, usage on sequences to two_web_app;
        alter default privileges for role two_web_migrate in schema public
          grant select on tables to two_web_backup;
        alter default privileges for role two_web_migrate in schema public
          grant select, usage on sequences to two_web_backup;
      `)
        .simple();
      const owners = [];
      for (const [name, kind] of inventory) {
        const owner = name.includes("grants") ? "repair_other" : "repair_legacy";
        owners.push(owner);
        if (name.startsWith("drizzle.") || kind !== "TABLE") continue;
        const serial = inventory.some(([, , coupling]) => coupling === name);
        await client.unsafe(`create table ${name} (id ${serial ? "serial" : "int"} primary key)`);
        await client.unsafe(`alter table ${name} owner to ${owner}`);
      }
      await client
        .unsafe(`
        create function public.repair_audit() returns trigger language plpgsql
          as $$begin return new; end$$;
        create trigger repair_audit before update on public.activity_log
          for each row execute function public.repair_audit();
      `)
        .simple();
      const ledger = journal.entries.slice(0, 34).map(({ tag, when }) => ({
        created_at: when,
        hash: createHash("sha256")
          .update(readFileSync(join(source, `${tag}.sql`)))
          .digest("hex"),
      }));
      await client`insert into drizzle.__drizzle_migrations ${client(ledger, "hash", "created_at")}`;

      const observe = async (tx) => (await tx.unsafe(snapshot))[0].digest;
      const readState = () =>
        executor.begin(async (tx) => {
          await tx`set local search_path = pg_catalog`;
          return observe(tx);
        });
      const dsn = `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:fixture-password@${PLANETSCALE_PRODUCTION_HOST}:5432/postgres?sslmode=verify-full`;
      const authority = (operation, member = "repair_legacy") => {
        const raw = JSON.stringify({
          operation,
          executor: member,
          identity: identityHash(url.pathname.slice(1), "repair-provisioner"),
        });
        return runExecutorAuthority(
          operation,
          {
            PRODUCTION_DB_EXECUTOR_PLAN: raw,
            PRODUCTION_DB_EXECUTOR_PLAN_SHA256: createHash("sha256").update(raw).digest("hex"),
            PRODUCTION_DB_EXECUTOR_DATABASE_URL: dsn,
          },
          (config) => {
            config.url.pathname = url.pathname;
            return { begin: provisioner.begin, end: async () => {} };
          },
        );
      };
      const unprovisioned = await readState();
      await assert.rejects(authority("provision", "repair_other"), /approved scope/);
      await client`grant two_web_migrate to repair_legacy with admin false, inherit true, set true`;
      await assert.rejects(authority("revoke"), /Expected values to be strictly deep-equal/);
      await client`revoke two_web_migrate from repair_legacy`;
      assert.equal(await readState(), unprovisioned);
      await authority("provision");
      await authority("provision");
      const before = await readState();
      // Derive the independent expected post-state in a transaction that aborts.
      const rollback = new Error("discard fixture setup");
      let after;
      await assert.rejects(
        executor.begin(async (tx) => {
          await tx`set local search_path = pg_catalog`;
          await tx
            .unsafe(`
          grant usage, create on schema drizzle to two_web_migrate;
          alter default privileges for role two_web_migrate in schema public
            revoke select, insert, update, delete on tables from two_web_app;
          alter default privileges for role two_web_migrate in schema public
            revoke select on tables from two_web_backup;
          alter default privileges for role two_web_migrate in schema public
            revoke select, usage on sequences from two_web_backup;
        `)
            .simple();
          for (const [name, kind, parent] of inventory) {
            if (!parent) await tx.unsafe(`alter ${kind} ${name} owner to two_web_migrate`);
          }
          after = await observe(tx);
          throw rollback;
        }),
        (error) => error === rollback,
      );

      const plan = {
        before,
        after,
        identity: identityHash(url.pathname.slice(1), "repair_legacy"),
        owners,
      };
      const run = (direction, overrides = {}, planDigest, begin = executor.begin) => {
        const raw = JSON.stringify({ ...plan, ...overrides });
        return runRepair(
          direction,
          {
            PRODUCTION_DB_REPAIR_PLAN: raw,
            PRODUCTION_DB_REPAIR_PLAN_SHA256:
              planDigest ?? createHash("sha256").update(raw).digest("hex"),
            PRODUCTION_DB_REPAIR_DATABASE_URL: dsn,
          },
          (config) => {
            assert.equal(planDigest, undefined, "unexpected connection");
            config.url.pathname = url.pathname;
            return { begin, end: async () => {} };
          },
        );
      };
      const waitFor = async (observe, message) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          if ((await observe())[0].seen) return;
          await delay(10);
        }
        assert.fail(message);
      };
      const runDuringSnapshotWrite = async (direction) => {
        const writer = postgres(url.href, {
          max: 1,
          connect_timeout: 5,
          socket: ({ host: [host], port: [port] }) =>
            new Promise((resolve, reject) => {
              const socket = createConnection({ host, port }, () => resolve(socket));
              socket.once("error", reject);
              const write = socket.write.bind(socket);
              let stalled = false;
              socket.write = (packet, ...options) => {
                if (stalled) return true;
                if (!packet.includes("repair_snapshot_writer")) return write(packet, ...options);
                // Flush the completed INSERT but leave the extended exchange
                // waiting for Sync, just as with a client that stops mid-query.
                assert.equal(packet.subarray(-5).toString("hex"), "5300000004");
                const flush = Buffer.from(packet);
                flush[flush.length - 5] = 0x48;
                stalled = true;
                return write(flush, ...options);
              };
            }),
        });
        try {
          const started = Promise.withResolvers();
          const aborted = writer
            .begin(async (tx) => {
              const [{ pid }] = await tx`select pg_backend_pid() as pid`;
              await tx`select set_config('lock_timeout', '350ms', true),
                set_config('statement_timeout', '400ms', true),
                set_config('idle_in_transaction_session_timeout', '1000ms', true),
                set_config('transaction_timeout', '1500ms', true)`;
              const write = tx`insert /* repair_snapshot_writer */
                into public.discord_event_snapshots values (${1})`.execute();
              started.resolve(pid);
              await write;
            })
            .then(
              () => assert.fail("Snapshot writer unexpectedly committed"),
              (error) => {
                started.reject(error);
                assert.equal(error.code, "25P04");
              },
            );
          const drain = async (pid) => {
            await waitFor(
              () => client`select exists (
                select from pg_stat_activity a join pg_locks l using (pid)
                where a.pid = ${pid} and a.state = 'active' and a.wait_event = 'ClientRead'
                  and l.relation = 'public.discord_event_snapshots'::regclass
                  and l.mode = 'RowExclusiveLock' and l.granted) as seen`,
              "Snapshot writer never reached active ClientRead with its table lock",
            );
            await Promise.all([
              run(direction).then((result) => assert.equal(result, "committed")),
              waitFor(
                () => client`select exists (
                  select from pg_locks l
                  where l.relation = 'public.discord_event_snapshots'::regclass
                    and l.mode = 'ExclusiveLock' and not l.granted
                    and ${pid} = any(pg_blocking_pids(l.pid))) as seen`,
                "Repair never waited for the snapshot writer's table lock",
              ),
            ]);
          };
          await Promise.all([aborted, started.promise.then(drain)]);
          const [{ count }] =
            await client`select count(*)::int as count from public.discord_event_snapshots`;
          assert.equal(count, 0);
        } finally {
          await writer.end({ timeout: 5 });
        }
      };
      await assert.rejects(run("forward", {}, "0".repeat(64)), /raw && raw.length/);
      await assert.rejects(run("forward", { after: "0".repeat(64) }));
      assert.equal(await run("readback"), "before");
      await runDuringSnapshotWrite("forward");
      assert.equal(await run("readback"), "after");
      await assert.rejects(run("forward"));
      await runDuringSnapshotWrite("undo");
      assert.equal(await run("readback"), "before");
      const shortWriter = postgres(url.href, { max: 1, connect_timeout: 5 });
      const writing = Promise.withResolvers();
      const releaseWriter = Promise.withResolvers();
      try {
        const writerRolledBack = assert.rejects(
          shortWriter.begin(async (tx) => {
            await tx`insert into public.events values (-1)`;
            writing.resolve();
            await releaseWriter.promise;
            throw rollback;
          }),
          (error) => error === rollback,
        );
        await Promise.race([writing.promise, writerRolledBack]);
        let retried = false;
        const beginWithWriter = (mode, execute) =>
          executor.begin(mode, (tx) =>
            execute(
              new Proxy(tx, {
                apply(target, thisArg, args) {
                  const query = Reflect.apply(target, thisArg, args);
                  if (retried || args[0][0] !== "select pg_sleep(0.25)") return query;
                  retried = true;
                  // Let PostgreSQL run the real retry wait. Hold its result until
                  // the writer rolls back so the next poll cannot race the fixture.
                  return query.then(async (rows) => {
                    releaseWriter.resolve();
                    await writerRolledBack;
                    return rows;
                  });
                },
              }),
            ),
          );
        assert.equal(await run("forward", {}, undefined, beginWithWriter), "committed");
        assert.equal(retried, true, "Repair never rechecked the guard for an unrelated writer");
      } finally {
        releaseWriter.resolve();
        await shortWriter.end({ timeout: 5 });
      }
      assert.equal(await run("undo"), "committed");
      await authority("revoke");
      await authority("revoke");
      assert.equal(await readState(), unprovisioned);
      await authority("provision");
      for (const privilege of ["select", "update (id)", "select (ctid)"]) {
        await client.unsafe(`grant ${privilege} on public.users to two_web_migrate`);
        await assert.rejects(
          run("forward", { before: await readState() }),
          /Migrator ACL overlaps/,
        );
        await client.unsafe(`revoke ${privilege} on public.users from two_web_migrate`);
      }
      const beforeWriter = await readState();
      const writer = postgres(url.href, { max: 1, connect_timeout: 5 });
      try {
        await assert.rejects(
          writer.begin(async (tx) => {
            await tx`grant select (ctid) on public.users to two_web_migrate`;
            await assert.rejects(
              run("forward", { before: beforeWriter }),
              /A database writer is active/,
            );
            throw rollback;
          }),
          (error) => error === rollback,
        );
      } finally {
        await writer.end({ timeout: 5 });
      }
      await authority("revoke");
    } finally {
      await executor.end({ timeout: 5 });
      await provisioner.end({ timeout: 5 });
      for (const role of createdRoles.reverse()) {
        await client.unsafe(`drop owned by "${role}"; drop role "${role}"`).simple();
      }
      await dropRuntimeRoleIfCreated(client, createdApp);
    }
  });
});

function testAdminUrl() {
  const raw =
    process.env.MIGRATION_TEST_DATABASE_URL ?? "postgres://agent_test@agent-testdb:5432/postgres";
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid test URL; value withheld.");
  }
  const agent =
    url.hostname === "agent-testdb" && url.username === "agent_test" && url.password === "";
  const ci =
    process.env.CI === "true" &&
    process.env.GITHUB_ACTIONS === "true" &&
    url.hostname === "postgres" &&
    url.username === "postgres" &&
    url.password === "ci";
  assert.ok(
    (agent || ci) &&
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.pathname === "/postgres" &&
      (!url.port || url.port === "5432") &&
      !url.search &&
      !url.hash,
    "Selftest refuses any database other than agent-testdb or CI Postgres before connecting.",
  );
  return url;
}

async function fixture(callback) {
  const url = testAdminUrl();
  const name = `web_migrate_test_${randomUUID().replaceAll("-", "")}`;
  const options = {
    port: 5432,
    max: 1,
    password: () => decodeURIComponent(url.password),
    onnotice: () => {},
    connect_timeout: 5,
  };
  const admin = postgres(url.href, options);
  let client;
  let created = false;
  try {
    await admin.unsafe(`create database "${name}"`);
    created = true;
    url.pathname = `/${name}`;
    client = postgres(url.href, options);
    const output = [];
    const env = {
      ...mainEnv,
      CI: process.env.CI,
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PLANETSCALE_STAGING_DATABASE_URL: url.href,
      PRODUCTION_DATABASE_URL: url.href,
    };
    const run = (mode, overrides = {}) =>
      runMigration(
        mode,
        { ...env, ...overrides },
        { testDatabase: true, report: (line) => output.push(line) },
      );
    await callback({ client, run, env, output, url });
  } finally {
    try {
      if (client) await client.end();
      if (created) await admin.unsafe(`drop database "${name}" with (force)`);
    } finally {
      await admin.end();
    }
  }
}

// Canonical ACL readout for the default-ACL fixtures: sorted privilege set
// for grantee two_web_app only, relacl NULL reads as the empty set
// (aclexplode(NULL) returns no rows), and PUBLIC entries always fail.
async function runtimeAcl(client, qualifiedName) {
  const rows = await client`
    select case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee) end as grantee,
           acl.privilege_type
      from pg_class as c
      cross join lateral aclexplode(c.relacl) as acl
     where c.oid = to_regclass(${qualifiedName})`;
  assert.ok(
    rows.every((row) => row.grantee !== "PUBLIC"),
    `${qualifiedName} must not grant PUBLIC`,
  );
  return rows
    .filter((row) => row.grantee === "two_web_app")
    .map((row) => row.privilege_type)
    .sort();
}

// Roles are cluster-global while fixture databases are disposable: reuse an
// existing two_web_app (another suite may own it) and only drop a role this
// fixture created itself.
async function ensureRuntimeRole(client) {
  const [existing] = await client`select 1 from pg_roles where rolname = 'two_web_app'`;
  if (!existing) await client.unsafe("CREATE ROLE two_web_app NOLOGIN");
  return !existing;
}

async function dropRuntimeRoleIfCreated(client, created) {
  if (!created) return;
  await client.unsafe("DROP OWNED BY two_web_app");
  await client.unsafe("DROP ROLE two_web_app");
}

// A global default-ACL entry materializes the hard-wired owner ACL
// (creating role = SELECT/UPDATE/USAGE on sequences), whose UPDATE row
// the guard refuses for an unrelated reason. Removing that owner entry
// leaves exactly the reviewed two_web_app USAGE/SELECT row set, which is
// the shape the bootstrap fixtures must discriminate on.
async function setExactGlobalSequenceDefault(client) {
  await client.unsafe("ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO two_web_app");
  await client.unsafe("ALTER DEFAULT PRIVILEGES GRANT SELECT ON SEQUENCES TO two_web_app");
  await client.unsafe("ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM CURRENT_USER");
}

test("the workflow's actual shell gate denies disabled production and non-main refs", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/db-migrate.yml", import.meta.url),
    "utf8",
  );
  const gateAt = workflow.indexOf("      - name: Ref and production enable gate");
  const nextStepAt = workflow.indexOf("\n      - ", gateAt + 1);
  assert.ok(
    gateAt >= 0 && nextStepAt > gateAt && nextStepAt < workflow.indexOf("actions/checkout"),
    "workflow gate must be a distinct step before checkout",
  );
  const gate = workflow.slice(gateAt, nextStepAt).split("        run: |\n")[1];
  assert.ok(gate, "workflow gate must have a Bash script before checkout");
  const script = gate
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
  for (const flag of ["", "false", "TRUE"]) {
    const result = spawnSync("bash", ["-c", script], {
      env: {
        ...process.env,
        ...mainEnv,
        MIGRATION_TARGET: "production",
        PRODUCTION_DEPLOY_ENABLED: flag,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Production migrations are disabled/);
  }
  assert.equal(
    spawnSync("bash", ["-c", script], {
      env: {
        ...process.env,
        ...mainEnv,
        ...productionEnv,
      },
    }).status,
    0,
  );
  assert.equal(
    spawnSync("bash", ["-c", script], {
      env: { ...process.env, ...mainEnv, GITHUB_REF: "refs/heads/topic" },
    }).status,
    1,
  );
  const stagingReadback = spawnSync("bash", ["-c", script], {
    env: { ...process.env, ...mainEnv, READBACK_ONLY: "true" },
    encoding: "utf8",
  });
  assert.equal(stagingReadback.status, 1);
  assert.match(stagingReadback.stderr, /Readback-only is production-only/);
  const productionReadback = spawnSync("bash", ["-c", script], {
    env: { ...process.env, ...mainEnv, ...productionEnv, READBACK_ONLY: "true" },
    encoding: "utf8",
  });
  assert.equal(productionReadback.status, 0, productionReadback.stderr);
  assert.ok(workflow.includes("    runs-on: ubuntu-latest\n"));
  assert.match(workflow, /environment: \$\{\{ inputs.target \}\}/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /bash ci\/check-migration-numbers.sh/);
  for (const mode of ["plan", "apply", "verify"])
    assert.ok(workflow.includes(`node ci/db-migrate.mjs ${mode}`));
});

test("production is denied before connection for unset, false or non-exact flags", async () => {
  for (const flag of [undefined, "", "false", "TRUE", "1"]) {
    const env = { ...mainEnv, MIGRATION_TARGET: "production", PRODUCTION_DEPLOY_ENABLED: flag };
    await assert.rejects(runMigration("apply", env), /PRODUCTION_DEPLOY_ENABLED=true/);
  }
  const result = spawnSync(process.execPath, [script, "apply"], {
    env: {
      ...process.env,
      ...mainEnv,
      MIGRATION_TARGET: "production",
      PRODUCTION_DEPLOY_ENABLED: "",
      PRODUCTION_DATABASE_URL: "postgres://stub:DO_NOT_ECHO@invalid.test/db",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PRODUCTION_DEPLOY_ENABLED=true/);
  assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_ECHO|invalid.test/);
});

test("target/ref/secret/TLS/direct-endpoint checks are fail-closed without fallback", () => {
  assert.throws(() => migrationConfig({ ...mainEnv, MIGRATION_TARGET: "other" }), /Target/);
  assert.throws(() => migrationConfig({ ...mainEnv, GITHUB_REF: "refs/heads/topic" }), /main/);
  assert.throws(
    () => migrationConfig({ ...mainEnv, DATABASE_URL: "unused" }),
    /Missing PLANETSCALE_STAGING/,
  );
  assert.throws(
    () =>
      migrationConfig({
        ...mainEnv,
        ...productionEnv,
        PLANETSCALE_STAGING_DATABASE_URL: "unused",
      }),
    /Missing PRODUCTION_DATABASE_URL/,
  );
  for (const raw of [
    "secret-value",
    "postgres://user:DO_NOT_ECHO@localhost/postgres",
    "postgres://user:DO_NOT_ECHO@ep-stub-pooler.eu.aws.neon.tech/db?sslmode=require",
    "postgres://user:DO_NOT_ECHO@ep-stub.eu.aws.neon.tech/db?sslmode=disable",
  ]) {
    assert.throws(
      () => migrationConfig({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: raw }),
      (error) => {
        assert.doesNotMatch(safeMigrationError(error), /DO_NOT_ECHO|secret-value|postgres:\/\//);
        return true;
      },
    );
  }
  // Retired Neon endpoints are refused for staging: only the pinned
  // PlanetScale staging branch is accepted.
  const retiredNeon = "postgres://user:stub@ep-stub.eu.aws.neon.tech/db?sslmode=require";
  assert.throws(
    () => migrationConfig({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: retiredNeon }),
    /pinned staging endpoint/,
  );
  // Only the pinned direct production host and branch are accepted.
  const production = `postgres://role-stub.${PLANETSCALE_PRODUCTION_BRANCH_ID}:stub@${PLANETSCALE_PRODUCTION_HOST}/db?sslmode=require`;
  assert.equal(
    migrationConfig({
      ...mainEnv,
      ...productionEnv,
      PRODUCTION_DATABASE_URL: production,
    }).target,
    "production",
  );
  for (const wrong of [
    retiredNeon,
    production.replace(PLANETSCALE_PRODUCTION_HOST, PLANETSCALE_STAGING_HOST),
    production.replace(PLANETSCALE_PRODUCTION_BRANCH_ID, PLANETSCALE_STAGING_BRANCH_ID),
    production.replace(".pg.psdb.cloud", "-pooler.pg.psdb.cloud"),
  ]) {
    assert.throws(
      () => migrationConfig({ ...mainEnv, ...productionEnv, PRODUCTION_DATABASE_URL: wrong }),
      /pinned direct production PlanetScale endpoint/,
    );
  }
  // Only the pinned PlanetScale staging branch is accepted for staging: the
  // username suffix carries the branch id, so a production URL in the staging
  // secret fails closed even though staging migrations run automatically on
  // every push to main.
  const stagingPlanetScale = `postgres://role-stub.${PLANETSCALE_STAGING_BRANCH_ID}:stub@${PLANETSCALE_STAGING_HOST}/db?sslmode=require`;
  assert.equal(
    migrationConfig({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: stagingPlanetScale }).target,
    "staging",
  );
  // Production identity is refused explicitly, whether it arrives via the
  // production host, the production branch suffix, or both.
  const productionShaped = [
    `postgres://role-stub.${PLANETSCALE_PRODUCTION_BRANCH_ID}:stub@${PLANETSCALE_PRODUCTION_HOST}/db?sslmode=require`,
    `postgres://role-stub.${PLANETSCALE_PRODUCTION_BRANCH_ID}:stub@${PLANETSCALE_STAGING_HOST}/db?sslmode=require`,
    `postgres://role-stub.${PLANETSCALE_STAGING_BRANCH_ID}:stub@${PLANETSCALE_PRODUCTION_HOST}/db?sslmode=require`,
  ];
  for (const raw of productionShaped) {
    assert.throws(
      () => migrationConfig({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: raw }),
      (error) => {
        assert.match(safeMigrationError(error), /production database/);
        assert.doesNotMatch(safeMigrationError(error), /stub|postgres:\/\//);
        return true;
      },
    );
  }
  // Unpinned PlanetScale hosts and pooled hosts are refused without naming
  // the production identity.
  for (const raw of [
    production,
    production.replace(".pg.psdb.cloud", "-pooler.pg.psdb.cloud"),
    stagingPlanetScale.replace(".pg.psdb.cloud", "-pooler.pg.psdb.cloud"),
  ]) {
    assert.throws(
      () => migrationConfig({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: raw }),
      (error) => {
        assert.doesNotMatch(safeMigrationError(error), /stub|postgres:\/\//);
        return true;
      },
    );
  }
  // A third branch on the pinned staging host is refused as a non-pinned
  // staging endpoint, not as the production identity: with Neon retired,
  // the host plus branch-id suffix is the whole staging identity.
  const thirdBranchOnStagingHost = `postgres://role-stub.9zzz9999zzzz:stub@${PLANETSCALE_STAGING_HOST}/db?sslmode=require`;
  assert.throws(
    () =>
      migrationConfig({
        ...mainEnv,
        PLANETSCALE_STAGING_DATABASE_URL: thirdBranchOnStagingHost,
      }),
    /pinned staging endpoint/,
  );
  assert.doesNotMatch(
    safeMigrationError(new Error("DO_NOT_ECHO postgres://credentials/ SQL")),
    /DO_NOT_ECHO|postgres:\/\/credentials|SQL/,
  );
});

test("driver configuration strips channel binding and pins the port despite PGPORT", async () => {
  const priorPort = process.env.PGPORT;
  process.env.PGPORT = "5433";
  try {
    const staging = `postgres://role-stub.${PLANETSCALE_STAGING_BRANCH_ID}:stub@${PLANETSCALE_STAGING_HOST}/db?sslmode=require`;
    for (const binding of [
      "",
      "&channel_binding=require",
      "&channel_binding=prefer",
      "&channel_binding=disable",
    ]) {
      const config = migrationConfig({
        ...mainEnv,
        PLANETSCALE_STAGING_DATABASE_URL: staging + binding,
      });
      assert.equal(config.url.searchParams.has("channel_binding"), false);
      const client = migrationClient(config); // Lazy constructor only: no live connection.
      try {
        assert.deepEqual(client.options.port, [5432]);
        assert.equal(client.options.connection.channel_binding, undefined);
        assert.equal(client.options.ssl.rejectUnauthorized, true);
      } finally {
        await client.end();
      }
    }
    // `require` (a common libpq default) is accepted wherever it appears and
    // stripped; only unknown values are still refused.
    for (const binding of ["invalid", "prefer&channel_binding=bogus"]) {
      assert.throws(
        () =>
          migrationConfig({
            ...mainEnv,
            PLANETSCALE_STAGING_DATABASE_URL: `${staging}&channel_binding=${binding}`,
          }),
        /channel binding/,
      );
    }
    const url = testAdminUrl();
    url.port = "";
    url.pathname = `/web_migrate_test_${randomUUID().replaceAll("-", "")}`;
    const client = migrationClient(
      migrationConfig(
        {
          ...mainEnv,
          CI: process.env.CI,
          GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
          PLANETSCALE_STAGING_DATABASE_URL: url.href,
        },
        { testDatabase: true },
      ),
    );
    try {
      assert.deepEqual(client.options.port, [5432]);
    } finally {
      await client.end();
    }
  } finally {
    if (priorPort === undefined) delete process.env.PGPORT;
    else process.env.PGPORT = priorPort;
  }
});

test("identity probe uses the real driver in a read-only transaction on disposable Postgres", async () => {
  await fixture(async ({ client, env, url }) => {
    const database = url.pathname.slice(1);
    const [{ login }] = await client`select session_user::text as login`;
    const matched = await checkProductionIdentity(
      {
        PRODUCTION_DATABASE_URL: `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:fixture@${PLANETSCALE_PRODUCTION_HOST}/${database}?sslmode=verify-full`,
        PRODUCTION_DB_IDENTITY_SHA256: identityHash(database, login),
      },
      (_, options) => {
        const sql = migrationClient(migrationConfig(env, { testDatabase: true }), options);
        return {
          begin: (mode, compare) =>
            sql.begin(mode, async (transaction) => {
              const [{ transaction_read_only }] = await transaction`show transaction_read_only`;
              assert.equal(transaction_read_only, "on");
              return compare(transaction);
            }),
          end: (options) => sql.end(options),
        };
      },
    );
    assert.equal(matched, true);
  });
});

test("fresh database: plan is read-only, apply includes bootstraps, zero-pending and idempotent", async () => {
  await fixture(async ({ client, run, output }) => {
    assert.equal((await run("plan")).length, journal.entries.length);
    assert.equal(
      (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
      null,
    );
    await assert.rejects(run("verify"), /remain pending/);
    await run("apply");
    assert.equal((await run("verify")).length, 0);
    assert.notEqual(
      (await client`select to_regclass('drizzle.__drizzle_migrations_id_seq') as sequence`)[0]
        .sequence,
      null,
      "fresh runner ledger keeps the canonical serial sequence both writers insert through",
    );
    await run("apply");
    // The canonical Drizzle migrator must recognize this runner's exact ledger.
    await migrate(drizzle(client), { migrationsFolder: source });
    assert.equal(
      Number((await client`select count(*) from drizzle.__drizzle_migrations`)[0].count),
      journal.entries.length,
    );
    assert.ok(output.some((line) => /Pre-migration PITR timestamp \(UTC\): \d{4}-.*Z/.test(line)));
    assert.ok(output.some((line) => line.includes("0000_init-users")));
    assert.ok(output.some((line) => line === "Post-check: zero pending web migrations."));
  });
});

async function withJournalPrefix(callback) {
  const scratch = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "web-migrate-selftest-"),
  );
  try {
    mkdirSync(join(scratch, "meta"));
    for (const entry of journal.entries)
      copyFileSync(join(source, `${entry.tag}.sql`), join(scratch, `${entry.tag}.sql`));
    await callback(async (client, length) => {
      const prefix = { ...journal, entries: journal.entries.slice(0, length) };
      writeFileSync(join(scratch, "meta/_journal.json"), JSON.stringify(prefix));
      await migrate(drizzle(client), { migrationsFolder: scratch });
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("verified sitemap pages access fewer buffers on a sparse catalog", async (t) => {
  const migration = tags.indexOf("1057_game-sitemap-slug-index");
  assert.ok(migration > 0);
  await withJournalPrefix(async (seedPrefix) => {
    await fixture(async ({ client, run }) => {
      await seedPrefix(client, migration);
      // One in 32 games is published. The rest mix approved but unhydrated
      // games with hydrated games that are no longer allowlisted.
      await client`
        insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at)
        select 1000000000 + n, 'sitemap-fixture-' || lpad(n::text, 6, '0'), n % 2 = 0,
          case when hydrated then 'Fixture game' end,
          case when hydrated then now() end,
          case when hydrated then now() + interval '1 day' end
        from generate_series(1, 128032) as n
        cross join lateral (select n % 32 = 0 or n % 2 = 1 as hydrated) as state`;
      await client`vacuum (analyze) games`;

      const readPage = async (page) => {
        const query = () => client`
          select slug from games where allowlisted and fetched_at is not null
          order by slug limit ${1000} offset ${(page - 1) * 1000}`;
        const [row] = await client`explain (analyze, buffers, format json) ${query()}`;
        const [{ Plan: plan }] = row["QUERY PLAN"];
        return {
          buffers: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
          slugs: (await query()).map(({ slug }) => slug),
        };
      };

      const pages = [1, 4];
      const before = [];
      for (const page of pages) before.push(await readPage(page));
      await run("apply");

      for (const [i, page] of pages.entries()) {
        const after = await readPage(page);
        const slugs = Array.from({ length: 1000 }, (_, j) => {
          const n = ((page - 1) * 1000 + j + 1) * 32;
          return `sitemap-fixture-${String(n).padStart(6, "0")}`;
        });
        assert.deepEqual(before[i].slugs, slugs);
        assert.deepEqual(after.slugs, before[i].slugs);
        const comparison = `Page ${page} buffers: ${before[i].buffers} before, ${after.buffers} after`;
        t.diagnostic(comparison);
        assert.ok(after.buffers < before[i].buffers, comparison);
      }
    });
  });
});

const approvedTags = tags.slice(-4);
const approvedPrefixLength = tags.length - approvedTags.length;
const scopeRefusal = /pending tags do not match the approved scope/;

async function approvedScopeEnv(client, scope = approvedTags) {
  const [{ db, role }] = await client`select current_database() as db, session_user as role`;
  return {
    ...productionEnv,
    PRODUCTION_MIGRATION_IDENTITY_SHA256: identityHash(db, role),
    PRODUCTION_MIGRATION_APPROVED_PENDING_TAGS: scope.join(","),
    PRODUCTION_MIGRATION_DISPATCH_PENDING_TAGS: scope.join(","),
  };
}

test("production checks attempt, deadline and scope before applying the approved suffix", async () => {
  await withJournalPrefix(async (seedPrefix) => {
    await fixture(async ({ client, run, output }) => {
      await seedPrefix(client, approvedPrefixLength);
      assert.equal((await run("plan")).length, approvedTags.length);
      const approved = await approvedScopeEnv(client);
      const before = await migrationState(client);
      for (const pin of [
        undefined,
        "",
        approvedTags.join(", "),
        [...approvedTags].reverse().join(","),
        [approvedTags[0], approvedTags[2]].join(","),
        [...approvedTags, approvedTags.at(-1)].join(","),
        [...approvedTags.slice(0, -1), "9999_unknown"].join(","),
      ]) {
        await assert.rejects(
          run("apply", { ...approved, PRODUCTION_MIGRATION_APPROVED_PENDING_TAGS: pin }),
          /scope must pin an exact contiguous segment/,
        );
      }
      assert.deepEqual(await migrationState(client), before);
      const deadline = (value) => ({
        PRODUCTION_MIGRATION_APPLY_NOT_AFTER: value,
        PRODUCTION_MIGRATION_DISPATCH_NOT_AFTER: value,
      });
      const expired = { ...approved, ...deadline("2000-01-01T00:00:00Z") };
      const replaced = /does not match this dispatch/;
      const invalidDeadline = /requires PRODUCTION_MIGRATION_APPLY_NOT_AFTER in UTC/;
      for (const [overrides, refusal] of [
        [{ GITHUB_RUN_ATTEMPT: "2" }, /requires run attempt 1/],
        [{ GITHUB_RUN_ATTEMPT: undefined }, /requires run attempt 1/],
        [{ PRODUCTION_MIGRATION_APPLY_NOT_AFTER: undefined }, invalidDeadline],
        [{ PRODUCTION_MIGRATION_APPLY_NOT_AFTER: "2099-01-01T00:00:00+00:00" }, invalidDeadline],
        [{ PRODUCTION_MIGRATION_APPLY_NOT_AFTER: "2099-01-01T00:00:00Z\n" }, invalidDeadline],
        [{ PRODUCTION_MIGRATION_APPLY_NOT_AFTER: "2099-02-29T00:00:00Z" }, invalidDeadline],
        [{ PRODUCTION_MIGRATION_DISPATCH_NOT_AFTER: undefined }, replaced],
        [{ PRODUCTION_MIGRATION_DISPATCH_NOT_AFTER: "2000-01-01T00:00:00Z" }, replaced],
        [{ PRODUCTION_MIGRATION_DISPATCH_PENDING_TAGS: undefined }, /approved_pending_tags/],
        [
          { PRODUCTION_MIGRATION_DISPATCH_PENDING_TAGS: approvedTags.slice(0, -1).join(",") },
          /approved_pending_tags/,
        ],
      ]) {
        output.length = 0;
        await assert.rejects(run("apply", { ...approved, ...overrides }), refusal);
        assert.deepEqual(output, []);
        assert.deepEqual(await migrationState(client), before);
      }
      const farFuture = { ...approved, ...deadline("2099-01-01T00:00:00Z") };
      for (const [deadlineEnv, refusal] of [
        [expired, /apply deadline has passed/],
        [farFuture, /more than 3 hours away/],
      ]) {
        output.length = 0;
        await assert.rejects(run("apply", deadlineEnv), refusal);
        assert.ok(output.some((line) => line.startsWith("Pending in approved scope:")));
        assert.ok(!output.some((line) => line.startsWith("Pre-migration PITR timestamp")));
        assert.deepEqual(await migrationState(client), before);
      }

      const readback = { ...expired, GITHUB_RUN_ATTEMPT: "2" };
      assert.deepEqual(
        (await run("plan", readback)).map((entry) => entry.tag),
        approvedTags,
      );
      await assert.rejects(run("verify", approved), /remain pending/);
      await run("apply", approved);
      assert.equal((await migrationState(client)).ledger.length, tags.length);
      assert.equal((await run("verify-scope", readback)).length, 0);
      assert.equal((await run("verify", approved)).length, 0);
      await assert.rejects(run("apply", approved), scopeRefusal);
      await client`update drizzle.__drizzle_migrations set hash = 'edited' where id = 1`;
      await assert.rejects(run("apply"), /exact prefix/);
    });
  });
});

async function migrationState(client) {
  return {
    columns: [
      ...(await client`
      select c.relname, a.attname from pg_attribute a
      join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'drizzle') and a.attnum > 0 and not a.attisdropped
      order by n.nspname, c.relname, a.attnum`),
    ],
    ledger: [...(await client`select * from drizzle.__drizzle_migrations order by id`)],
    sequence: [
      ...(await client`select last_value, is_called from drizzle.__drizzle_migrations_id_seq`),
    ],
  };
}

test("production applies and reads back a bounded range without applying the deferred tail", async () => {
  const start = tags.indexOf("1034_event-echoes");
  const end = tags.indexOf("1038_announcement-send-claims");
  assert.ok(start > 0 && end - start === 4);
  const scope = tags.slice(start, end);
  const deferred = tags.slice(end);
  await withJournalPrefix(async (seedPrefix) => {
    await fixture(async ({ client, run, output }) => {
      const approved = await approvedScopeEnv(client, scope);
      await seedPrefix(client, start - 1);
      const earlier = await migrationState(client);
      await assert.rejects(run("apply", approved), scopeRefusal);
      assert.deepEqual(await migrationState(client), earlier);

      await seedPrefix(client, start);
      const before = await migrationState(client);
      const overlap = await approvedScopeEnv(client, tags.slice(start - 1, end));
      await assert.rejects(run("apply", overlap), scopeRefusal);
      await assert.rejects(
        run("verify-scope", approved),
        /ledger has not reached the approved end/,
      );
      assert.deepEqual(
        (await run("plan", approved)).map((entry) => entry.tag),
        scope,
      );
      assert.deepEqual(await migrationState(client), before);

      const [first] = before.ledger;
      const refusesEditedHash = async (mode) => {
        await client`update drizzle.__drizzle_migrations set hash = 'edited' where id = ${first.id}`;
        const edited = await migrationState(client);
        output.length = 0;
        await assert.rejects(run(mode, approved), /not an exact prefix/);
        assert.ok(!output.some((line) => line.startsWith("Pre-migration PITR timestamp")));
        assert.deepEqual(await migrationState(client), edited);
        await client`update drizzle.__drizzle_migrations set hash = ${first.hash} where id = ${first.id}`;
      };
      await refusesEditedHash("apply");

      // The SQL succeeds, but the final ledger insert is silently skipped.
      // Only the in-transaction end check can catch that before committing DDL.
      await client.unsafe(`create function drizzle.skip_approved_end() returns trigger
        language plpgsql as $$ begin
          if new.created_at = ${journal.entries[end - 1].when} then return null; end if;
          return new;
        end; $$`);
      await client`create trigger skip_approved_end before insert on drizzle.__drizzle_migrations
        for each row execute function drizzle.skip_approved_end()`;
      output.length = 0;
      await assert.rejects(run("apply", approved), /ledger has not reached the approved end/);
      assert.ok(!output.some((line) => line.startsWith("Scoped apply:")));
      const rolledBack = await migrationState(client);
      assert.deepEqual(rolledBack.ledger, before.ledger);
      assert.deepEqual(rolledBack.columns, before.columns);
      await client`drop trigger skip_approved_end on drizzle.__drizzle_migrations`;
      await client`drop function drizzle.skip_approved_end()`;

      for (const mode of ["apply", "verify-scope"]) {
        output.length = 0;
        assert.deepEqual(
          (await run(mode, approved)).map((entry) => entry.tag),
          deferred,
        );
        assert.ok(output.includes(`Deferred web migrations: ${deferred.join(", ")}.`));
        assert.ok(!output.some((line) => line.includes("zero pending web migrations")));
      }
      const after = await migrationState(client);
      assert.deepEqual(after.ledger.slice(0, start), before.ledger);
      assert.deepEqual(
        after.ledger.slice(start).map((row) => Number(row.created_at)),
        journal.entries.slice(start, end).map((entry) => entry.when),
      );
      const [{ tailTable }] =
        await client`select to_regclass('public.announcement_send_claims') as "tailTable"`;
      assert.equal(tailTable, null);
      await refusesEditedHash("verify-scope");
      await assert.rejects(run("verify", approved), /remain pending/);
      await assert.rejects(run("apply", approved), scopeRefusal);
      assert.deepEqual(await migrationState(client), after);

      await seedPrefix(client, end + 1);
      const later = await migrationState(client);
      await assert.rejects(
        run("verify-scope", approved),
        /ledger has advanced past the approved end/,
      );
      assert.deepEqual(await migrationState(client), later);
    });
  });
});

test("production refuses earlier and later exact prefixes, including drift after plan, without writes", async () => {
  await withJournalPrefix(async (seedPrefix) => {
    await fixture(async ({ client, run, output }) => {
      const approved = await approvedScopeEnv(client);
      const assertRefused = async (...modes) => {
        const before = await migrationState(client);
        output.length = 0;
        for (const mode of modes) await assert.rejects(run(mode, approved), scopeRefusal);
        assert.ok(!output.some((line) => line.startsWith("Pre-migration PITR timestamp")));
        assert.deepEqual(await migrationState(client), before);
      };

      await seedPrefix(client, approvedPrefixLength - 1);
      await assertRefused("plan", "apply");
      await seedPrefix(client, approvedPrefixLength);
      assert.deepEqual(
        (await run("plan", approved)).map((entry) => entry.tag),
        approvedTags,
      );
      await seedPrefix(client, approvedPrefixLength + 1);
      // The changed prefix must not be checked until apply holds the lock.
      await client.begin(async (transaction) => {
        await transaction`select pg_advisory_xact_lock(11161001)`;
        await assert.rejects(
          run("apply", approved),
          /Another web migration holds the database lock/,
        );
      });
      await assertRefused("apply", "plan");
      await assert.rejects(run("verify", approved), /remain pending/);
    });
  });
});

test("production apply sees a prefix committed between identity and lock despite a repeatable-read default", async () => {
  await withJournalPrefix(async (seedPrefix) => {
    await fixture(async ({ client, run, env, output }) => {
      await seedPrefix(client, approvedPrefixLength);
      const approved = await approvedScopeEnv(client);
      const [{ db }] = await client`select current_database() as db`;
      await client`alter database ${client(db)} set default_transaction_isolation to 'repeatable read'`;
      assert.deepEqual(
        (await run("plan", approved)).map((entry) => entry.tag),
        approvedTags,
      );
      output.length = 0;
      let committedState;
      await assert.rejects(
        runMigration(
          "apply",
          { ...env, ...approved },
          {
            testDatabase: true,
            report: async (line) => {
              output.push(line);
              if (line !== "Production migration database and role identity matched.") return;
              // The runner awaits this report before attempting its lock. Hold
              // the same advisory lock around the other writer's Drizzle commit.
              const [{ acquired }] =
                await client`select pg_try_advisory_lock(11161001) as acquired`;
              assert.equal(acquired, true);
              try {
                await seedPrefix(client, approvedPrefixLength + 1);
                committedState = await migrationState(client);
              } finally {
                await client`select pg_advisory_unlock(11161001)`;
              }
            },
          },
        ),
        scopeRefusal,
      );
      assert.equal(committedState?.ledger.length, approvedPrefixLength + 1);
      assert.ok(!output.some((line) => line.startsWith("Pre-migration PITR timestamp")));
      assert.deepEqual(await migrationState(client), committedState);
    });
  });
});

test("production refuses a missing pin before access and a changed identity before DDL", async () => {
  for (const pin of [undefined, "", "DO_NOT_ECHO"]) {
    await assert.rejects(
      runMigration("apply", {
        ...mainEnv,
        ...productionEnv,
        PRODUCTION_MIGRATION_IDENTITY_SHA256: pin,
      }),
      { message: "Production migration identity setting is missing or malformed." },
    );
  }
  await fixture(async ({ client, run, output, url }) => {
    const [{ db, role }] = await client`select current_database() as db, session_user as role`;
    const approved = {
      ...productionEnv,
      PRODUCTION_MIGRATION_IDENTITY_SHA256: identityHash(db, role),
    };
    assert.equal((await run("plan", approved)).length, journal.entries.length);
    assert.equal(output[0], "Production migration database and role identity matched.");
    output.length = 0;
    const refusal = {
      message: "Production migration database or role identity did not match; values withheld.",
    };
    // The live database matches the digest but not the URL pin. Exercise that
    // comparison independently without pointing a connection at another database.
    const wrongUrl = new URL("/wrong_database", url);
    await assert.rejects(
      assertProductionIdentity(
        client,
        { target: "production", url: wrongUrl, identity: identityHash(db, role) },
        (line) => output.push(line),
      ),
      refusal,
    );
    for (const pin of [identityHash(db, "wrong_role"), identityHash("wrong_database", role)]) {
      await assert.rejects(
        run("apply", { ...approved, PRODUCTION_MIGRATION_IDENTITY_SHA256: pin }),
        refusal,
      );
    }
    // New connections start with a different effective role, even though the
    // authenticated role and database still match the successful plan.
    await client`alter database ${client(db)} set role to pg_read_all_data`;
    try {
      await assert.rejects(run("apply", approved), refusal);
      // Even an approved effective role cannot stand in for the login role.
      await assert.rejects(
        run("apply", {
          ...approved,
          PRODUCTION_MIGRATION_IDENTITY_SHA256: identityHash(db, "pg_read_all_data"),
        }),
        refusal,
      );
    } finally {
      await client`alter database ${client(db)} reset role`;
    }
    assert.deepEqual(output, []);
    const [state] =
      await client`select to_regnamespace('drizzle') as schema, to_regclass('public.users') as users`;
    assert.deepEqual({ ...state }, { schema: null, users: null });
  });
});

test("production plan and both verification modes check identity inside the journal transaction", async () => {
  await fixture(async ({ client, env }) => {
    const [{ db, role }] = await client`select current_database() as db, session_user as role`;
    const approved = {
      ...env,
      ...productionEnv,
      PRODUCTION_MIGRATION_IDENTITY_SHA256: identityHash(db, role),
    };
    const checked = [];
    const run = (mode) =>
      runMigration(mode, approved, {
        testDatabase: true,
        report: async (line) => {
          if (line !== "Production migration database and role identity matched.") return;
          const [runner] = await client`
            select state from pg_catalog.pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()`;
          assert.equal(runner?.state, "idle in transaction");
          checked.push(mode);
        },
      });
    assert.equal((await run("plan")).length, journal.entries.length);
    await assert.rejects(run("verify"), /remain pending/);
    await assert.rejects(run("verify-scope"), /ledger has not reached the approved end/);
    assert.deepEqual(checked, ["plan", "verify", "verify-scope"]);
  });
});

test("canonical Drizzle migrator applies a pending migration after the runner", async () => {
  const scratch = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "web-migrate-canonical-after-runner-"),
  );
  try {
    mkdirSync(join(scratch, "meta"));
    const extraTag = "1999_canonical-after-runner";
    const entries = [
      ...journal.entries,
      {
        idx: journal.entries.length,
        version: journal.version,
        when: journal.entries.at(-1).when + 1,
        tag: extraTag,
        breakpoints: true,
      },
    ];
    writeFileSync(
      join(scratch, "meta/_journal.json"),
      JSON.stringify({ version: journal.version, dialect: journal.dialect, entries }),
    );
    for (const entry of journal.entries)
      copyFileSync(join(source, `${entry.tag}.sql`), join(scratch, `${entry.tag}.sql`));
    writeFileSync(
      join(scratch, `${extraTag}.sql`),
      "CREATE TABLE canonical_after_runner (id integer);\n--> statement-breakpoint\n",
    );
    await fixture(async ({ client, run }) => {
      await run("apply");
      await migrate(drizzle(client), { migrationsFolder: scratch });
      const rows =
        await client`select id, hash, created_at from drizzle.__drizzle_migrations order by id`;
      assert.equal(rows.length, journal.entries.length + 1);
      assert.ok(rows.every((row) => Number.isInteger(row.id)));
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("unreviewed default ACL refuses plan and apply with the offending reason", async () => {
  for (const grant of [
    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT UPDATE ON SEQUENCES TO PUBLIC",
  ]) {
    await fixture(async ({ client, run }) => {
      await client.unsafe(grant);
      for (const mode of ["plan", "apply"]) {
        let failure;
        try {
          await run(mode);
        } catch (error) {
          failure = error;
        }
        assert.ok(failure, `${grant} must refuse ${mode}`);
        assert.match(safeMigrationError(failure), /default-ACL guard refused/, `${grant} ${mode}`);
      }
      assert.equal(
        (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
        null,
        "a refused apply must not create the ledger",
      );
    });
  }
});

test("another role's default ACL does not block this migration", async () => {
  await fixture(async ({ client, run }) => {
    const other = `preflight_other_${randomUUID().replaceAll("-", "")}`;
    await client.unsafe(`CREATE ROLE "${other}" NOLOGIN`);
    try {
      await client.unsafe(
        `ALTER DEFAULT PRIVILEGES FOR ROLE "${other}" IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC`,
      );
      assert.equal((await run("plan")).length, journal.entries.length);
    } finally {
      await client.unsafe(
        `ALTER DEFAULT PRIVILEGES FOR ROLE "${other}" IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC`,
      );
      await client.unsafe(`DROP ROLE "${other}"`);
    }
  });
});

test("runtime-role connection is refused while the reviewed sequence default passes", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await client.unsafe(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO two_web_app",
      );
      await client.unsafe(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO two_web_app",
      );
      assert.equal((await run("plan")).length, journal.entries.length);
      await client.unsafe(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM two_web_app",
      );
      await client.unsafe("SET ROLE two_web_app");
      try {
        await assert.rejects(assertRuntimeDefaultAcl(client), (error) => {
          assert.ok(error instanceof DefaultAclRefusal);
          assert.match(error.message, /must not run as the runtime role/);
          return true;
        });
      } finally {
        await client.unsafe("RESET ROLE");
      }
    } finally {
      await client
        .unsafe(
          "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM two_web_app",
        )
        .catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("fresh bootstrap under a global sequence default refuses and leaves no ledger", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      // A global (no IN SCHEMA) sequence default fires in every schema,
      // including drizzle, so the reviewed public-scoped shape must not
      // cover it: apply must fail closed before the ledger exists.
      await setExactGlobalSequenceDefault(client);
      let failure;
      try {
        await run("apply");
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, "a global sequence default must refuse apply");
      assert.match(safeMigrationError(failure), /default-ACL guard refused/);
      assert.equal(
        (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
        null,
        "rollback must leave no ledger after the refused bootstrap",
      );
    } finally {
      await client
        .unsafe("ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM two_web_app")
        .catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("a sequence default appearing after preflight still rolls back the bootstrap ledger", async () => {
  await fixture(async ({ client, env, output }) => {
    const created = await ensureRuntimeRole(client);
    let armed = false;
    try {
      let failure;
      try {
        // Arm the global default from a second connection after the
        // in-transaction preflight has passed (its PITR receipt is the
        // last summary before bootstrap DDL), so only the post-bootstrap
        // ledger readout can refuse this apply.
        await runMigration("apply", env, {
          testDatabase: true,
          report: async (line) => {
            output.push(line);
            if (!armed && line.startsWith("Pre-migration PITR timestamp")) {
              armed = true;
              await setExactGlobalSequenceDefault(client);
            }
          },
        });
      } catch (error) {
        failure = error;
      }
      assert.ok(armed, "the runner must reach its PITR receipt before bootstrap");
      assert.ok(failure, "a default that fires on the bootstrap ledger must refuse apply");
      assert.match(safeMigrationError(failure), /default-ACL guard refused/);
      assert.equal(
        (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
        null,
        "rollback must leave no ledger after the refused bootstrap",
      );
    } finally {
      await client
        .unsafe("ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM two_web_app")
        .catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("already-bootstrapped database: global default and exposed ledger both refuse", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await run("apply");
      const [ledger] =
        await client`select pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id') as sequence_name`;
      assert.ok(ledger.sequence_name, "ledger must keep its serial sequence");
      assert.deepEqual(await runtimeAcl(client, "drizzle.__drizzle_migrations"), []);
      assert.deepEqual(await runtimeAcl(client, ledger.sequence_name), []);
      // A global default added after bootstrap refuses further runs even
      // though it has not granted the existing ledger anything yet.
      await setExactGlobalSequenceDefault(client);
      let failure;
      try {
        await run("plan");
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, "a global sequence default must refuse an already-bootstrapped plan");
      assert.match(safeMigrationError(failure), /default-ACL guard refused/);
      await client.unsafe("ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM two_web_app");
      assert.equal((await run("plan")).length, 0);
      // A legacy exposure granted before the guard existed stays refused
      // after the default is removed: the ledger readout itself is the
      // invariant, and the runner never revokes it away.
      await client.unsafe(`GRANT USAGE ON SEQUENCE ${ledger.sequence_name} TO two_web_app`);
      assert.deepEqual(await runtimeAcl(client, ledger.sequence_name), ["USAGE"]);
      failure = undefined;
      try {
        await run("apply");
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, "an exposed ledger sequence must refuse apply");
      assert.match(safeMigrationError(failure), /default-ACL guard refused/);
      await client.unsafe(`REVOKE ALL ON SEQUENCE ${ledger.sequence_name} FROM two_web_app`);
      assert.deepEqual(await runtimeAcl(client, ledger.sequence_name), []);
      assert.equal((await run("plan")).length, 0);
    } finally {
      await client
        .unsafe("ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM two_web_app")
        .catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

async function createFixtureLedger(client) {
  await client.unsafe(`
    CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (
      id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
    )`);
}

async function assertLedgerRefused(client, run, reason) {
  await assert.rejects(assertRuntimeDefaultAcl(client), (error) => {
    assert.ok(error instanceof DefaultAclRefusal);
    assert.match(error.message, reason);
    return true;
  });
  for (const mode of ["plan", "apply", "verify"]) {
    await assert.rejects(run(mode), (error) => {
      assert.match(safeMigrationError(error), /default-ACL guard refused/);
      assert.match(safeMigrationError(error), reason);
      return true;
    });
  }
  assert.equal(
    Number((await client`select count(*) from drizzle.__drizzle_migrations`)[0].count),
    0,
    "refusal must leave the pre-existing ledger unchanged, without applying migrations",
  );
  assert.equal((await client`select to_regclass('public.users') as name`)[0].name, null);
}

test("web readiness bridge rehearsal: locked expansion and scoped runtime cutover", async () => {
  await fixture(async ({ client, url }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await fixture(({ client: botOwner, url: botUrl }) =>
        rehearseWebReadiness(client, url, botOwner, botUrl),
      );
    } finally {
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("protected readiness projection installs, scopes access and undoes both ledger states", async () => {
  await fixture(rehearseProjection);
});

test("implicit ledger rights refuse; object grants preserve runtime and audit operations", async () => {
  await fixture(async ({ client }) => {
    const created = await ensureRuntimeRole(client);
    const login = `serving_${randomUUID().replaceAll("-", "")}`;
    await client.unsafe(`CREATE ROLE "${login}" LOGIN`);
    try {
      assert.equal((await client`select to_regnamespace('drizzle') as schema`)[0].schema, null);
      await assert.rejects(
        assertServingLedgerIsolation(client, login),
        /ledger identity.*not found/,
      );
      await client.begin(async (tx) => {
        await assertRuntimeDefaultAcl(tx);
        for (const role of ["pg_read_all_data", "pg_write_all_data", "pg_maintain"]) {
          await tx.unsafe(`GRANT ${role} TO two_web_app`);
          await assert.rejects(assertRuntimeDefaultAcl(tx), new RegExp(`/${role}/implicit`));
          await tx.unsafe(`REVOKE ${role} FROM two_web_app`);
        }
      });
      await createFixtureLedger(client);
      await client.begin(async (tx) => {
        await tx`ALTER SEQUENCE drizzle.__drizzle_migrations_id_seq OWNED BY NONE`;
        await assert.rejects(assertServingLedgerIsolation(tx, login), /ledger identity.*not found/);
        await tx`ALTER SEQUENCE drizzle.__drizzle_migrations_id_seq OWNED BY drizzle.__drizzle_migrations.id`;
        await assertServingLedgerIsolation(tx, login);
      });

      await client.unsafe(`GRANT pg_read_all_data, pg_write_all_data TO "${login}"`);
      const effective = () => client`
        select has_schema_privilege(${login}::name, 'drizzle', 'USAGE, CREATE') as schema_access,
          has_table_privilege(${login}::name, 'drizzle.__drizzle_migrations',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') as table_access,
          has_any_column_privilege(${login}::name, 'drizzle.__drizzle_migrations',
            'SELECT, INSERT, UPDATE, REFERENCES') as column_access,
          has_sequence_privilege(${login}::name, 'drizzle.__drizzle_migrations_id_seq',
            'SELECT, UPDATE, USAGE') as sequence_access`;
      assert.deepEqual(await runtimeAcl(client, "drizzle.__drizzle_migrations"), []);
      assert.deepEqual(Object.values((await effective())[0]), [true, true, true, true]);
      await assertRuntimeDefaultAcl(client);
      await assert.rejects(assertServingLedgerIsolation(client, login), /implicit USAGE/);
      await assert.rejects(assertServingLedgerIsolation(client, `${login}_missing`), /not found/);

      await client.unsafe(`
        CREATE TABLE public.events (id serial PRIMARY KEY, title text NOT NULL);
        CREATE TABLE public.agent_event_audits (id serial PRIMARY KEY, created_at timestamptz DEFAULT now());
        CREATE TABLE public.member_data_access_logs (id serial PRIMARY KEY, occurred_at timestamptz DEFAULT now());
        CREATE TABLE public.activity_log (id serial PRIMARY KEY, created_at timestamptz DEFAULT now());
        ${readFileSync(join(source, "1018_audit-immutability.sql"), "utf8")}
        GRANT USAGE ON SCHEMA public TO "${login}";
        GRANT SELECT, INSERT, UPDATE ON public.events TO "${login}";
        GRANT USAGE ON SEQUENCE public.events_id_seq TO "${login}";
        GRANT SELECT, INSERT, DELETE ON public.agent_event_audits, public.member_data_access_logs TO "${login}";
        GRANT SELECT, INSERT ON public.activity_log TO "${login}";
        GRANT USAGE ON SEQUENCE public.agent_event_audits_id_seq,
          public.member_data_access_logs_id_seq, public.activity_log_id_seq TO "${login}";
        REVOKE pg_read_all_data, pg_write_all_data FROM "${login}";
      `);
      assert.deepEqual(Object.values((await effective())[0]), [false, false, false, false]);
      await assertServingLedgerIsolation(client, login);
      await client.unsafe("GRANT SELECT (hash) ON drizzle.__drizzle_migrations TO PUBLIC");
      await assert.rejects(assertServingLedgerIsolation(client, login), /hash\/PUBLIC\/SELECT/);
      await client.unsafe("REVOKE SELECT (hash) ON drizzle.__drizzle_migrations FROM PUBLIC");
      await assertServingLedgerIsolation(client, login);

      await client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE "${login}"`);
        const [{ id }] = await tx`INSERT INTO events (title) VALUES ('Fixture') RETURNING id`;
        await tx`UPDATE events SET title = 'Changed' WHERE id = ${id}`;
        assert.equal((await tx`SELECT title FROM events WHERE id = ${id}`)[0].title, "Changed");
        for (const [table, age] of [
          ["agent_event_audits", "created_at"],
          ["member_data_access_logs", "occurred_at"],
          ["activity_log", "created_at"],
        ]) {
          const [sequence] = await tx`
            select has_sequence_privilege(${`public.${table}_id_seq`}, 'USAGE') as usage,
                   has_sequence_privilege(${`public.${table}_id_seq`}, 'SELECT, UPDATE') as excess`;
          assert.deepEqual({ ...sequence }, { usage: true, excess: false });
          const [{ id }] = await tx`INSERT INTO ${tx(table)} DEFAULT VALUES RETURNING id`;
          assert.equal((await tx`SELECT id FROM ${tx(table)} WHERE id = ${id}`).length, 1);
          await assert.rejects(
            tx.savepoint((sp) => sp.unsafe(`UPDATE ${table} SET ${age} = now()`)),
            { code: "42501" },
          );
          await assert.rejects(
            tx.savepoint((sp) => sp.unsafe(`TRUNCATE ${table}`)),
            { code: "42501" },
          );
          await assert.rejects(
            tx.savepoint((sp) => sp.unsafe(`DELETE FROM ${table}`)),
            { code: "42501" },
          );
          if (table !== "activity_log") {
            await tx.unsafe(`INSERT INTO ${table} (${age}) VALUES (now() - interval '91 days')`);
            assert.equal(
              (await tx.unsafe(`DELETE FROM ${table} WHERE ${age} < now() - interval '90 days'`))
                .count,
              1,
            );
          }
        }
      });
    } finally {
      await client.unsafe(`DROP OWNED BY "${login}"`);
      await client.unsafe(`DROP ROLE "${login}"`);
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("runtime ownership refuses even when ledger relation ACLs are NULL", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await createFixtureLedger(client);
      assert.notEqual((await client`select current_user as name`)[0].name, "two_web_app");
      await client.unsafe("ALTER TABLE drizzle.__drizzle_migrations OWNER TO two_web_app");
      const objects = await client`
        select c.relacl, pg_get_userbyid(c.relowner) as owner
          from pg_class c
         where c.oid in (
           'drizzle.__drizzle_migrations'::regclass,
           pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id')::regclass
         )`;
      assert.equal(objects.length, 2);
      for (const object of objects) {
        assert.equal(object.owner, "two_web_app");
        assert.equal(object.relacl, null);
      }
      await assertLedgerRefused(client, run, /migration ledger object: .*\/two_web_app\/OWNER/);
      // Ownership still permits DDL even after explicit ACLs are revoked.
      await client.unsafe("REVOKE ALL ON TABLE drizzle.__drizzle_migrations FROM two_web_app");
      await client.unsafe(
        "REVOKE ALL ON SEQUENCE drizzle.__drizzle_migrations_id_seq FROM two_web_app",
      );
      await assertLedgerRefused(client, run, /migration ledger object: .*\/two_web_app\/OWNER/);
    } finally {
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

for (const inherit of [true, false]) {
  test(`runtime-accessible ledger owner refuses with INHERIT ${inherit}`, async () => {
    await fixture(async ({ client, run }) => {
      const group = `ledger_owner_${randomUUID().replaceAll("-", "")}`;
      const created = await ensureRuntimeRole(client);
      await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
      try {
        await createFixtureLedger(client);
        await client.unsafe(`ALTER TABLE drizzle.__drizzle_migrations OWNER TO "${group}"`);
        assert.equal((await run("plan")).length, journal.entries.length);
        await client.unsafe(`GRANT "${group}" TO two_web_app WITH INHERIT ${inherit}, SET TRUE`);
        assert.equal(
          (await client`select pg_has_role('two_web_app', ${group}, 'USAGE') as inherited`)[0]
            .inherited,
          inherit,
        );
        assert.equal(
          (await client`select pg_has_role('two_web_app', ${group}, 'SET') as assumable`)[0]
            .assumable,
          true,
        );
        await assertLedgerRefused(client, run, /migration ledger object: .*\/OWNER/);
      } finally {
        await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
        await client.unsafe(`DROP OWNED BY "${group}"`);
        await client.unsafe(`DROP ROLE "${group}"`);
        await dropRuntimeRoleIfCreated(client, created);
      }
    });
  });
}

for (const grantee of ["two_web_app", "PUBLIC"]) {
  for (const privilege of ["SELECT", "UPDATE"]) {
    test(`column-only ${privilege} for ${grantee} refuses ledger admission`, async () => {
      await fixture(async ({ client, run }) => {
        const created = await ensureRuntimeRole(client);
        try {
          await createFixtureLedger(client);
          await client.unsafe(
            `GRANT ${privilege} (hash) ON drizzle.__drizzle_migrations TO ${grantee}`,
          );
          const rows = await client`
            select acl.privilege_type,
                   case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee) end as grantee
              from pg_attribute a
              cross join lateral aclexplode(a.attacl) acl
             where a.attrelid = 'drizzle.__drizzle_migrations'::regclass and a.attname = 'hash'`;
          assert.ok(
            rows.some((row) => row.privilege_type === privilege && row.grantee === grantee),
          );
          assert.deepEqual(await runtimeAcl(client, "drizzle.__drizzle_migrations"), []);
          await assertLedgerRefused(
            client,
            run,
            new RegExp(
              `migration ledger object: __drizzle_migrations\\.hash/${grantee}/${privilege}`,
            ),
          );
        } finally {
          await dropRuntimeRoleIfCreated(client, created);
        }
      });
    });
  }
}

for (const [object, privilege] of [
  ["TABLE drizzle.__drizzle_migrations", "SELECT"],
  ["SEQUENCE drizzle.__drizzle_migrations_id_seq", "USAGE"],
  ["TABLE drizzle.__drizzle_migrations", "UPDATE (hash)"],
]) {
  test(`inherited ${privilege} on ${object} refuses ledger admission`, async () => {
    await fixture(async ({ client, run }) => {
      const group = `ledger_reader_${randomUUID().replaceAll("-", "")}`;
      const created = await ensureRuntimeRole(client);
      await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
      try {
        await createFixtureLedger(client);
        await client.unsafe(`GRANT ${privilege} ON ${object} TO "${group}"`);
        // An unrelated grantee is benign; only runtime inheritance makes
        // this same catalog grant prohibited.
        assert.equal((await run("plan")).length, journal.entries.length);
        await client.unsafe(`GRANT "${group}" TO two_web_app WITH INHERIT TRUE`);
        assert.equal(
          (await client`select pg_has_role('two_web_app', ${group}, 'USAGE') as inherited`)[0]
            .inherited,
          true,
        );
        await assertLedgerRefused(client, run, /runtime rights on migration ledger object/);
        await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
        assert.equal((await run("plan")).length, journal.entries.length);
      } finally {
        await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
        await client.unsafe(`DROP OWNED BY "${group}"`);
        await client.unsafe(`DROP ROLE "${group}"`);
        await dropRuntimeRoleIfCreated(client, created);
      }
    });
  });
}

test("runtime-administered ledger owner and grantee refuse without INHERIT or SET", async () => {
  await fixture(async ({ client, run }) => {
    const group = `ledger_admin_${randomUUID().replaceAll("-", "")}`;
    const created = await ensureRuntimeRole(client);
    await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
    try {
      await createFixtureLedger(client);
      await client.unsafe(`ALTER TABLE drizzle.__drizzle_migrations OWNER TO "${group}"`);
      // The column grant keeps a non-owner ledger row in the mix; ownership
      // already makes it redundant. With no runtime link both are benign.
      await client.unsafe(`GRANT UPDATE (hash) ON drizzle.__drizzle_migrations TO "${group}"`);
      assert.equal((await run("plan")).length, journal.entries.length);
      // ADMIN OPTION alone is effective authority: its holder can re-grant
      // itself the role WITH INHERIT/SET, so neither USAGE nor SET needs to
      // hold today for the runtime to reach the group's ledger rights.
      await client.unsafe(
        `GRANT "${group}" TO two_web_app WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
      );
      const probes = (
        await client`
        select pg_has_role('two_web_app', ${group}, 'USAGE') as inherited,
               pg_has_role('two_web_app', ${group}, 'SET') as assumable,
               pg_has_role('two_web_app', ${group}, 'MEMBER WITH ADMIN OPTION') as administers`
      )[0];
      assert.equal(probes.inherited, false);
      assert.equal(probes.assumable, false);
      assert.equal(probes.administers, true);
      await assertLedgerRefused(client, run, /runtime rights on migration ledger object/);
      await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
      assert.equal((await run("plan")).length, journal.entries.length);
    } finally {
      await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
      await client.unsafe(`DROP OWNED BY "${group}"`);
      await client.unsafe(`DROP ROLE "${group}"`);
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("multi-hop runtime-administered ledger chain refuses on an ADMIN-only runtime link", async () => {
  await fixture(async ({ client, run }) => {
    const owner = `ledger_owner_${randomUUID().replaceAll("-", "")}`;
    const hop = `ledger_hop_${randomUUID().replaceAll("-", "")}`;
    const created = await ensureRuntimeRole(client);
    await client.unsafe(`CREATE ROLE "${owner}" NOLOGIN`);
    await client.unsafe(`CREATE ROLE "${hop}" NOLOGIN`);
    try {
      await createFixtureLedger(client);
      await client.unsafe(`ALTER TABLE drizzle.__drizzle_migrations OWNER TO "${owner}"`);
      assert.equal((await run("plan")).length, journal.entries.length);
      // Two-hop ADMIN chain: the owner reaches the runtime only through the
      // hop role. The owner-to-hop link carries INHERIT; only the runtime's
      // own hop-to-runtime link lacks INHERIT and SET, and that link carries
      // ADMIN. The single-hop USAGE/SET/ADMIN probes all read false on the
      // owner, yet the runtime holds bare membership of it and can escalate
      // link by link.
      await client.unsafe(`GRANT "${owner}" TO "${hop}" WITH INHERIT TRUE`);
      await client.unsafe(
        `GRANT "${hop}" TO two_web_app WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
      );
      const probes = (
        await client`
        select pg_has_role('two_web_app', ${owner}, 'USAGE') as inherited,
               pg_has_role('two_web_app', ${owner}, 'SET') as assumable,
               pg_has_role('two_web_app', ${owner}, 'MEMBER WITH ADMIN OPTION') as administers,
               pg_has_role('two_web_app', ${owner}, 'MEMBER') as member`
      )[0];
      assert.equal(probes.inherited, false);
      assert.equal(probes.assumable, false);
      assert.equal(probes.administers, false);
      assert.equal(probes.member, true);
      await assertLedgerRefused(client, run, /runtime rights on migration ledger object/);
      await client.unsafe(`REVOKE "${hop}" FROM two_web_app`);
      assert.equal((await run("plan")).length, journal.entries.length);
    } finally {
      await client.unsafe(`REVOKE "${hop}" FROM two_web_app`).catch(() => {});
      await client.unsafe(`REVOKE "${owner}" FROM "${hop}"`).catch(() => {});
      await client.unsafe(`DROP OWNED BY "${owner}"`).catch(() => {});
      await client.unsafe(`DROP OWNED BY "${hop}"`).catch(() => {});
      await client.unsafe(`DROP ROLE IF EXISTS "${hop}"`).catch(() => {});
      await client.unsafe(`DROP ROLE IF EXISTS "${owner}"`).catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

// The drizzle schema owner can drop and recreate the ledger whatever the
// ledger's own ACLs say, so schema ownership and schema rights refuse too.
test("runtime-owned drizzle schema refuses with no rights on the ledger objects", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await createFixtureLedger(client);
      await client.unsafe("ALTER SCHEMA drizzle OWNER TO two_web_app");
      assert.deepEqual(await runtimeAcl(client, "drizzle.__drizzle_migrations"), []);
      const [schema] = await client`
        select pg_get_userbyid(nspowner) as owner, nspacl from pg_namespace where nspname = 'drizzle'`;
      assert.equal(schema.owner, "two_web_app");
      assert.equal(schema.nspacl, null);
      await assertLedgerRefused(
        client,
        run,
        /migration ledger object: schema drizzle\/two_web_app\/OWNER/,
      );
    } finally {
      // DROP OWNED cannot drop a schema that still holds the ledger.
      await client.unsafe("ALTER SCHEMA drizzle OWNER TO CURRENT_USER").catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

for (const grantee of ["two_web_app", "PUBLIC"]) {
  for (const privilege of ["CREATE", "USAGE"]) {
    test(`${privilege} on schema drizzle for ${grantee} refuses ledger admission`, async () => {
      await fixture(async ({ client, run }) => {
        const created = await ensureRuntimeRole(client);
        try {
          await createFixtureLedger(client);
          assert.equal((await run("plan")).length, journal.entries.length);
          await client.unsafe(`GRANT ${privilege} ON SCHEMA drizzle TO ${grantee}`);
          await assertLedgerRefused(
            client,
            run,
            new RegExp(`migration ledger object: schema drizzle/${grantee}/${privilege}`),
          );
          await client.unsafe(`REVOKE ${privilege} ON SCHEMA drizzle FROM ${grantee}`);
          assert.equal((await run("plan")).length, journal.entries.length);
        } finally {
          await dropRuntimeRoleIfCreated(client, created);
        }
      });
    });
  }
}

for (const [shape, link] of [
  ["owner via ADMIN-only membership", "WITH ADMIN TRUE, INHERIT FALSE, SET FALSE"],
  ["CREATE via inherited membership", "WITH INHERIT TRUE"],
]) {
  test(`runtime-reachable drizzle schema ${shape} refuses ledger admission`, async () => {
    await fixture(async ({ client, run }) => {
      const group = `ledger_schema_${randomUUID().replaceAll("-", "")}`;
      const created = await ensureRuntimeRole(client);
      await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
      try {
        await createFixtureLedger(client);
        await client.unsafe(
          shape.startsWith("owner")
            ? `ALTER SCHEMA drizzle OWNER TO "${group}"`
            : `GRANT CREATE ON SCHEMA drizzle TO "${group}"`,
        );
        // An unrelated schema owner or grantee is benign; only the runtime
        // link makes the same catalog state prohibited.
        assert.equal((await run("plan")).length, journal.entries.length);
        await client.unsafe(`GRANT "${group}" TO two_web_app ${link}`);
        assert.equal(
          (await client`select pg_has_role('two_web_app', ${group}, 'MEMBER') as member`)[0].member,
          true,
        );
        await assertLedgerRefused(
          client,
          run,
          new RegExp(
            `migration ledger object: schema drizzle/${group}/${shape.startsWith("owner") ? "OWNER" : "CREATE"}`,
          ),
        );
        await client.unsafe(`REVOKE "${group}" FROM two_web_app`);
        assert.equal((await run("plan")).length, journal.entries.length);
      } finally {
        await client.unsafe(`REVOKE "${group}" FROM two_web_app`).catch(() => {});
        await client.unsafe("ALTER SCHEMA drizzle OWNER TO CURRENT_USER").catch(() => {});
        await client.unsafe(`DROP OWNED BY "${group}"`).catch(() => {});
        await client.unsafe(`DROP ROLE IF EXISTS "${group}"`).catch(() => {});
        await dropRuntimeRoleIfCreated(client, created);
      }
    });
  });
}

test("sequence post-default matrix for login, group, and runtime roles", async () => {
  await fixture(async ({ client }) => {
    const suffix = randomUUID().replaceAll("-", "");
    const group = `mig_group_${suffix}`;
    const login = `mig_login_${suffix}`;
    const created = await ensureRuntimeRole(client);
    try {
      await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
      await client.unsafe(`CREATE ROLE "${login}" LOGIN`);
      await client.unsafe(`GRANT "${group}" TO "${login}"`);
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        await client.unsafe(
          `ALTER DEFAULT PRIVILEGES FOR ROLE "${group}" GRANT ${privilege} ON TABLES TO two_web_app`,
        );
      }
      await client.unsafe(
        `ALTER DEFAULT PRIVILEGES FOR ROLE "${group}" GRANT UPDATE ON SEQUENCES TO two_web_app`,
      );
      // Cell (i): as the login role without SET ROLE to the group, the
      // preflight scopes to current_user, so the group's defaults are
      // invisible — and correctly so, because they fire only for objects
      // created while current_user is the group role.
      await client.unsafe(`SET ROLE "${login}"`);
      try {
        await assertRuntimeDefaultAcl(client);
      } finally {
        await client.unsafe("RESET ROLE");
      }
      // Cell (ii): after assuming the group role (legal through the login
      // role's membership), its table and sequence defaults refuse.
      await client.unsafe(`SET ROLE "${login}"`);
      await client.unsafe(`SET ROLE "${group}"`);
      try {
        await assert.rejects(assertRuntimeDefaultAcl(client), (error) => {
          assert.ok(error instanceof DefaultAclRefusal);
          assert.match(error.message, /unreviewed default ACL/);
          return true;
        });
      } finally {
        await client.unsafe("RESET ROLE");
      }
      // Cell (iii): as the runtime role, the identity refusal fires; it is
      // not default-ACL evidence.
      await client.unsafe("SET ROLE two_web_app");
      try {
        await assert.rejects(assertRuntimeDefaultAcl(client), (error) => {
          assert.ok(error instanceof DefaultAclRefusal);
          assert.match(error.message, /must not run as the runtime role/);
          return true;
        });
      } finally {
        await client.unsafe("RESET ROLE");
      }
    } finally {
      await client.unsafe("RESET ROLE").catch(() => {});
      await client
        .unsafe(
          `ALTER DEFAULT PRIVILEGES FOR ROLE "${group}" REVOKE ALL ON TABLES FROM two_web_app`,
        )
        .catch(() => {});
      await client
        .unsafe(
          `ALTER DEFAULT PRIVILEGES FOR ROLE "${group}" REVOKE ALL ON SEQUENCES FROM two_web_app`,
        )
        .catch(() => {});
      await client.unsafe(`REVOKE "${group}" FROM "${login}"`).catch(() => {});
      await client.unsafe(`DROP ROLE IF EXISTS "${login}"`).catch(() => {});
      await client.unsafe(`DROP ROLE IF EXISTS "${group}"`).catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("ownership guard: inherited group ownership passes, foreign and non-inherited ownership refuse", async () => {
  await fixture(async ({ client, run }) => {
    const suffix = randomUUID().replaceAll("-", "");
    const group = `own_group_${suffix}`;
    const migrator = `own_migrator_${suffix}`;
    const noninherited = `own_noninherit_${suffix}`;
    const foreign = `own_foreign_${suffix}`;
    try {
      await client.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
      await client.unsafe(`CREATE ROLE "${migrator}" LOGIN`);
      await client.unsafe(`CREATE ROLE "${noninherited}" LOGIN`);
      await client.unsafe(`CREATE ROLE "${foreign}" NOLOGIN`);
      await client.unsafe(`GRANT "${group}" TO "${migrator}" WITH INHERIT TRUE`);
      await client.unsafe(`GRANT "${group}" TO "${noninherited}" WITH INHERIT FALSE`);
      await client.unsafe(`GRANT CREATE ON SCHEMA public TO "${group}", "${foreign}"`);
      await client.unsafe("CREATE SCHEMA drizzle");
      await client.unsafe(`GRANT USAGE, CREATE ON SCHEMA drizzle TO "${foreign}"`);
      // web_sessions owned by a group the migrator inherits (the repaired
      // production shape); join_attempts owned by an unrelated role; an
      // unreviewed table under the same foreign owner stays out of scope.
      // The migration ledger under the foreign owner is in scope too: it is
      // runner infrastructure, and its implicit owner rights never appear
      // in relacl for the ledger ACL guard to see. An unrelated table in the
      // drizzle schema is not the ledger and stays out of scope.
      await client.unsafe(`SET ROLE "${group}"`);
      await client.unsafe("CREATE TABLE public.web_sessions (id bigint)");
      await client.unsafe("RESET ROLE");
      await client.unsafe(`SET ROLE "${foreign}"`);
      await client.unsafe("CREATE TABLE public.join_attempts (id bigint)");
      await client.unsafe("CREATE TABLE public.ownership_unreviewed (id bigint)");
      await client.unsafe(
        "CREATE TABLE drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)",
      );
      await client.unsafe("CREATE TABLE drizzle.ownership_unrelated (id bigint)");
      await client.unsafe("RESET ROLE");
      // As the inheriting migrator: the foreign-owned reviewed table refuses
      // by name; the group-owned reviewed table and the unreviewed table do
      // not.
      await client.unsafe(`SET ROLE "${migrator}"`);
      try {
        await assert.rejects(assertMigratorOwnership(client), (error) => {
          assert.ok(error instanceof OwnershipRefusal);
          assert.match(error.message, /Migration ownership guard refused/);
          assert.match(error.message, new RegExp(`public\\.join_attempts \\(owner ${foreign}\\)`));
          assert.match(
            error.message,
            new RegExp(`drizzle\\.__drizzle_migrations \\(owner ${foreign}\\)`),
          );
          assert.match(
            error.message,
            new RegExp(`drizzle\\.__drizzle_migrations_id_seq \\(owner ${foreign}\\)`),
          );
          assert.doesNotMatch(error.message, /web_sessions/);
          assert.doesNotMatch(error.message, /ownership_unreviewed/);
          assert.doesNotMatch(error.message, /ownership_unrelated/);
          return true;
        });
      } finally {
        await client.unsafe("RESET ROLE");
      }
      // plan() through the runner: a superuser connection bypasses ownership
      // (it can ALTER anything), a non-superuser connection surfaces the
      // named refusal instead of a masked driver error.
      const [session] = await client`select rolsuper from pg_roles where rolname = session_user`;
      if (session.rolsuper) {
        assert.equal((await run("plan")).length, journal.entries.length);
      } else {
        let failure;
        try {
          await run("plan");
        } catch (error) {
          failure = error;
        }
        assert.ok(failure, "plan must refuse while a reviewed object is foreign-owned");
        assert.match(safeMigrationError(failure), /Migration ownership guard refused/);
        assert.match(safeMigrationError(failure), /public\.join_attempts/);
      }
      // With the foreign-owned reviewed table and ledger gone, the
      // inheriting migrator passes on group ownership alone (USAGE, not
      // literal equality) — while the unrelated foreign-owned drizzle
      // table still exists and does not block.
      await client.unsafe(`SET ROLE "${foreign}"`);
      await client.unsafe("DROP TABLE public.join_attempts");
      await client.unsafe("DROP TABLE drizzle.__drizzle_migrations");
      await client.unsafe("RESET ROLE");
      await client.unsafe(`SET ROLE "${migrator}"`);
      try {
        await assertMigratorOwnership(client);
      } finally {
        await client.unsafe("RESET ROLE");
      }
      // A membership without INHERIT cannot ALTER as the group and the
      // runner never SET ROLEs, so it still refuses (USAGE, not MEMBER).
      await client.unsafe(`SET ROLE "${noninherited}"`);
      try {
        await assert.rejects(assertMigratorOwnership(client), (error) => {
          assert.ok(error instanceof OwnershipRefusal);
          assert.match(error.message, new RegExp(`public\\.web_sessions \\(owner ${group}\\)`));
          return true;
        });
      } finally {
        await client.unsafe("RESET ROLE");
      }
    } finally {
      await client.unsafe("RESET ROLE").catch(() => {});
      await client.unsafe(`SET ROLE "${foreign}"`).catch(() => {});
      await client.unsafe("DROP TABLE IF EXISTS public.ownership_unreviewed").catch(() => {});
      await client.unsafe("DROP TABLE IF EXISTS public.join_attempts").catch(() => {});
      await client.unsafe("DROP TABLE IF EXISTS drizzle.__drizzle_migrations").catch(() => {});
      await client.unsafe("DROP TABLE IF EXISTS drizzle.ownership_unrelated").catch(() => {});
      await client.unsafe("RESET ROLE").catch(() => {});
      await client.unsafe(`SET ROLE "${group}"`).catch(() => {});
      await client.unsafe("DROP TABLE IF EXISTS public.web_sessions").catch(() => {});
      await client.unsafe("RESET ROLE").catch(() => {});
      await client.unsafe(`REVOKE "${group}" FROM "${migrator}"`).catch(() => {});
      await client.unsafe(`REVOKE "${group}" FROM "${noninherited}"`).catch(() => {});
      // Schema grants and anything else the fixture roles hold in this
      // database block DROP ROLE, and roles are cluster-global: strip them
      // here or every run leaks two roles onto the shared test cluster.
      await client
        .unsafe(`REVOKE CREATE ON SCHEMA public FROM "${group}", "${foreign}"`)
        .catch(() => {});
      await client
        .unsafe(`REVOKE USAGE, CREATE ON SCHEMA drizzle FROM "${foreign}"`)
        .catch(() => {});
      for (const role of [migrator, noninherited, foreign, group]) {
        await client.unsafe(`DROP OWNED BY "${role}"`).catch(() => {});
        await client.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch((error) => {
          console.log(`ownership fixture cleanup: could not drop role ${role}: ${error.message}`);
        });
      }
    }
  });
});

test("schema-scoped drizzle default refuses instead of staying invisible", async () => {
  await fixture(async ({ client, run }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await client`create schema drizzle`;
      await client.unsafe(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT UPDATE ON SEQUENCES TO two_web_app",
      );
      await assert.rejects(assertRuntimeDefaultAcl(client), (error) => {
        assert.ok(error instanceof DefaultAclRefusal);
        assert.match(error.message, /unreviewed default ACL: S\/drizzle\/two_web_app\/UPDATE/);
        return true;
      });
      let failure;
      try {
        await run("plan");
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, "a drizzle-scoped sequence default must refuse plan");
      assert.match(safeMigrationError(failure), /default-ACL guard refused/);
    } finally {
      await client
        .unsafe(
          "ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle REVOKE ALL ON SEQUENCES FROM two_web_app",
        )
        .catch(() => {});
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("post-apply readout equals the stated grants for a censused pair", async () => {
  await fixture(async ({ client }) => {
    const created = await ensureRuntimeRole(client);
    try {
      await assertRuntimeDefaultAcl(client);
      // Reuse an existing censused table/sequence pair in a synthetic SQL
      // string: no file under drizzle/ and no new ceiling entry.
      const sql = `
        CREATE TABLE public.board_view_logs (id serial primary key);
        GRANT DELETE ON TABLE public.board_view_logs TO two_web_app;
        GRANT INSERT ON TABLE public.board_view_logs TO two_web_app;
        GRANT SELECT ON TABLE public.board_view_logs TO two_web_app;
        GRANT USAGE ON SEQUENCE public.board_view_logs_id_seq TO two_web_app;
        GRANT SELECT ON SEQUENCE public.board_view_logs_id_seq TO two_web_app;`;
      assert.deepEqual(validateMigrationSql("1999_fixture.sql", sql), []);
      const statements = sql
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
      await client.begin(async (transaction) => {
        for (const statement of statements) await transaction.unsafe(statement);
      });
      const [serial] =
        await client`select pg_get_serial_sequence('public.board_view_logs', 'id') as sequence_name`;
      assert.equal(serial.sequence_name, "public.board_view_logs_id_seq");
      assert.deepEqual(
        await runtimeAcl(client, "public.board_view_logs"),
        [...TABLE_RIGHTS["public.board_view_logs"]].sort(),
      );
      assert.deepEqual(
        await runtimeAcl(client, serial.sequence_name),
        [...SEQUENCE_RIGHTS["public.board_view_logs_id_seq"]].sort(),
      );
    } finally {
      await dropRuntimeRoleIfCreated(client, created);
    }
  });
});

test("preflight driver failures propagate for masking instead of surfacing driver text", async () => {
  await fixture(async ({ client, run }) => {
    const [db] = await client`select current_database() as name`;
    // PostgreSQL refuses to disallow connections from inside the database
    // itself, so flip the switch from the admin database instead.
    const admin = postgres(testAdminUrl().href, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`alter database "${db.name}" with allow_connections false`);
      try {
        // A catch-all that wraps preflight errors as MigrationError would echo
        // the driver message to the operator; only intentional refusals may
        // surface, so the raw failure must reach the masked branch instead.
        await assert.rejects(run("plan"), (error) => {
          assert.match(safeMigrationError(error), /database details withheld/);
          assert.doesNotMatch(error.message, /database details withheld/);
          return true;
        });
      } finally {
        await admin.unsafe(`alter database "${db.name}" with allow_connections true`);
      }
    } finally {
      await admin.end();
    }
  });
});

test("gapped/newer history and concurrent migration lock are refused", async () => {
  await fixture(async ({ client, run }) => {
    await client`select pg_advisory_lock(11161001)`;
    try {
      await assert.rejects(run("apply"), /holds the database lock/);
    } finally {
      await client`select pg_advisory_unlock(11161001)`;
    }
    await run("apply");
    await client`delete from drizzle.__drizzle_migrations where id = 1`;
    await assert.rejects(run("plan"), /exact prefix/);
  });
  await fixture(async ({ client, run }) => {
    await run("apply");
    await client`insert into drizzle.__drizzle_migrations (hash, created_at) values ('unknown', 9999999999999)`;
    await assert.rejects(run("verify"), /exact prefix/);
  });
});

// The exact postgres-js 3.4.9 write-after-close signature: a rollback write
// scheduled after `closed()` nulled the socket throws from a queued
// `nextWrite` immediate instead of rejecting the query. Every guard pin
// below feeds this synthetic crash, so the suite goes red if the matcher,
// the capture window, or the fatal-by-default path regresses.
function driverRaceCrash() {
  const error = new TypeError("Cannot read properties of null (reading 'write')");
  error.stack = [
    "TypeError: Cannot read properties of null (reading 'write')",
    "    at Immediate.nextWrite (node_modules/postgres/src/connection.js:255:22)",
    "    at process.processImmediate (node:internal/timers:574:21)",
  ].join("\n");
  return error;
}

test("driver race guard matches only the exact postgres write-after-close signature", () => {
  assert.equal(isDriverConnectionRaceCrash(driverRaceCrash()), true);
  // V8 spells the slot as `properties` on current Node and `property` on
  // older ones; the guard tolerates both spellings.
  const singular = driverRaceCrash();
  singular.message = "Cannot read property of null (reading 'write')";
  assert.equal(isDriverConnectionRaceCrash(singular), true);
  // Anything else must stay fatal: a guard that matches too broadly would
  // swallow real crashes. Each negative below pins one matcher clause.
  const wrongSlot = driverRaceCrash();
  wrongSlot.message = "Cannot read properties of null (reading 'read')";
  const plainError = new Error("Cannot read properties of null (reading 'write')");
  plainError.stack = driverRaceCrash().stack;
  const missingFrame = driverRaceCrash();
  missingFrame.stack = missingFrame.stack.replace("nextWrite", "nextTick");
  const missingModule = driverRaceCrash();
  missingModule.stack = missingModule.stack.replace(
    "postgres/src/connection.js",
    "postgres/src/index.js",
  );
  const missingStack = driverRaceCrash();
  missingStack.stack = undefined;
  for (const value of [
    wrongSlot,
    plainError,
    missingFrame,
    missingModule,
    missingStack,
    new TypeError("other"),
    null,
    undefined,
    "Cannot read properties of null (reading 'write')",
    { message: "Cannot read properties of null (reading 'write')" },
  ]) {
    assert.equal(isDriverConnectionRaceCrash(value), false);
  }
});

test("driver race capture swallows the exact crash and restores listeners", async () => {
  const before = process.listeners("uncaughtException").slice();
  const race = captureDriverRaceCrashes();
  try {
    // The capture replaces the listener set (node --test attributes every
    // emitted crash to the running test through its own listener), so only
    // the capture handler is installed inside the window.
    assert.equal(process.listeners("uncaughtException").length, 1);
    setImmediate(() => {
      throw driverRaceCrash();
    });
    setImmediate(() => {
      throw driverRaceCrash();
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(race.crashes.length, 2);
    for (const crash of race.crashes) assert.equal(isDriverConnectionRaceCrash(crash), true);
  } finally {
    race.release();
  }
  assert.deepEqual(process.listeners("uncaughtException"), before);
  race.release();
  assert.deepEqual(process.listeners("uncaughtException"), before);
});

test("capture restores the saved raw listeners before rethrowing a nonmatching error", () => {
  const witness = () => assert.fail("restoration must not dispatch the error to saved listeners");
  process.prependOnceListener("uncaughtException", witness);
  const before = process.rawListeners("uncaughtException");
  const race = captureDriverRaceCrashes();
  try {
    const [handler] = process.listeners("uncaughtException");
    const error = new Error("not-the-driver-race");
    // Call the real handler synchronously: assert.throws observes the rethrow
    // without turning it into an uncaught error in node's own test listener.
    assert.throws(
      () => handler(error),
      (thrown) => {
        assert.equal(thrown, error);
        assert.deepEqual(process.rawListeners("uncaughtException"), before);
        return true;
      },
    );
    assert.deepEqual(race.crashes, []);
    race.release();
    assert.deepEqual(process.rawListeners("uncaughtException"), before);
  } finally {
    race.release();
    process.removeListener("uncaughtException", witness);
  }
});

// Replace only the external driver in a child; journal/admission/reporting and
// runMigration (or the actual CLI entrypoint) execute unchanged. This driver
// deliberately has no begin/onclose Promise.race: the live backend-kill case
// below covers the real driver, while this seam isolates our explicit guard.
function controlledDriver(_url, options) {
  const state = globalThis.migrationDriverFixture;
  state.constructed = true;
  const query = async (text) => {
    state.statements.push(text);
    if (state.closed) {
      state.afterLoss.push(text);
      throw new Error("statement attempted after connection loss");
    }
    if (
      text === "SET LOCAL search_path = public" ||
      text === "SET LOCAL datestyle = 'ISO, YMD'" ||
      text === "SET LOCAL standard_conforming_strings = on"
    )
      return [];
    if (text.includes("pg_try_advisory_xact_lock")) return [{ acquired: true }];
    if (text === "select current_user as current_user") return [{ current_user: "agent_test" }];
    if (text.includes("FROM pg_default_acl AS d")) return [];
    if (text.includes("pg_get_serial_sequence")) return [];
    if (text.includes("rolsuper")) return [{ is_superuser: false }];
    if (text.includes("pg_has_role")) return [];
    if (text.includes("to_regclass")) return [{ ledger: null }];
    if (text.includes("clock_timestamp")) return [{ timestamp: "2026-10-21T00:00:00.000000Z" }];
    throw new Error(`unexpected fixture statement: ${text}`);
  };
  const client = (strings) => query(strings.join("?"));
  client.unsafe = query;
  client.begin = async (callback) => {
    if (process.env.MIGRATION_DRIVER_CRASH) {
      const crash = process.env.MIGRATION_DRIVER_CRASH;
      setImmediate(() => {
        if (crash === "matching" || crash === "matching-reject") {
          const error = new TypeError("Cannot read properties of null (reading 'write')");
          error.stack =
            "TypeError: Cannot read properties of null (reading 'write')\n" +
            "    at Immediate.nextWrite (node_modules/postgres/src/connection.js:255:22)";
          throw error;
        }
        throw new Error("cli-nonmatching-uncaught-exception");
      });
      await new Promise((resolve) => setImmediate(resolve));
      // A rejection after the crash exercises the catch-side dedup guard:
      // the uncaught handler already printed the diagnostic, so the catch
      // must not print it a second time.
      if (crash === "matching-reject") throw new Error("cli-post-crash-rejection");
      console.log("driver continuation after crash");
      return [];
    }
    return callback(client);
  };
  client.end = async () => {
    state.ended = true;
  };
  state.loseConnection = () => {
    state.closed = true;
    options.onclose();
  };
  return client;
}

function withControlledMigrationDriver(callback) {
  const dir = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "migration-driver-"),
  );
  try {
    const preload = join(dir, "driver-preload.mjs");
    const driverUrl = `data:text/javascript,${encodeURIComponent(`export default ${controlledDriver.toString()}`)}`;
    writeFileSync(
      preload,
      `
import { registerHooks } from "node:module";
globalThis.migrationDriverFixture = { statements: [], afterLoss: [], closed: false, ended: false };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "postgres" && context.parentURL === ${JSON.stringify(new URL("./db-migrate.mjs", import.meta.url).href)})
      return { url: ${JSON.stringify(driverUrl)}, shortCircuit: true };
    return nextResolve(specifier, context);
  }
});
`,
    );
    return callback({ dir, preload });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const withheld =
  "Migration failed; database details withheld. Stop and investigate with the authorized database operator; do not substitute credentials.";

test("the PITR connection-loss guard throws MigrationError before any ledger or migration statement", () => {
  withControlledMigrationDriver(({ dir, preload }) => {
    const entry = join(dir, "guard.mjs");
    writeFileSync(
      entry,
      `
import assert from "node:assert/strict";
import { runMigration, safeMigrationError } from ${JSON.stringify(script)};
const state = globalThis.migrationDriverFixture;
const env = ${JSON.stringify({ ...mainEnv, PLANETSCALE_STAGING_DATABASE_URL: "postgres://agent_test@agent-testdb:5432/web_migrate_test_abcdef" })};
let MigrationError;
try { await runMigration("invalid", env); } catch (error) { MigrationError = error.constructor; }
assert.equal(MigrationError.name, "MigrationError");
const reports = [];
let caught;
try {
  await runMigration("apply", env, { testDatabase: true, report: (line) => {
    reports.push(line);
    if (line.startsWith("Pre-migration PITR timestamp")) {
      state.receipt = true;
      state.loseConnection();
    }
  }});
} catch (error) { caught = error; }
assert.equal(state.constructed, true);
assert.equal(state.receipt, true, "the actual runner must reach the PITR receipt");
assert.equal(state.closed, true);
assert.deepEqual(state.afterLoss, [], "no ledger/schema/migration statements may be attempted after loss");
assert.ok(caught instanceof MigrationError, "the explicit guard must refuse with MigrationError, not a driver rejection");
assert.equal(caught.message, ${JSON.stringify(withheld)});
assert.equal(safeMigrationError(caught), ${JSON.stringify(withheld)});
assert.equal(state.ended, true, "the client is still closed in finally");
assert.deepEqual(state.statements, [
  "SET LOCAL search_path = public",
  "SET LOCAL datestyle = 'ISO, YMD'",
  "SET LOCAL standard_conforming_strings = on",
  "select pg_try_advisory_xact_lock(?) as acquired",
  "select current_user as current_user",
  ${JSON.stringify(`
  SELECT d.defaclobjtype AS object_type,
         CASE WHEN d.defaclnamespace = 0 THEN '(global)' ELSE n.nspname END AS schema_name,
         CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
         pg_get_userbyid(acl.grantor) AS grantor,
         acl.privilege_type,
         acl.is_grantable
    FROM pg_default_acl AS d
    LEFT JOIN pg_namespace AS n ON n.oid = d.defaclnamespace
    CROSS JOIN LATERAL aclexplode(d.defaclacl) AS acl
   WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND d.defaclobjtype IN ('r', 'S')
     AND (d.defaclnamespace = 0 OR n.nspname IN ('public', 'drizzle'))
   ORDER BY 1, 2, 3, 4, 5, 6
`)},
  ${JSON.stringify(`
  WITH runtimes AS (
    SELECT oid FROM pg_roles
     WHERE rolname = 'two_web_app' OR (rolcanlogin AND rolname::text = $1::text)
  ), targets(oid) AS (
    SELECT to_regclass('drizzle.__drizzle_migrations')
    UNION ALL
    SELECT CASE WHEN to_regclass('drizzle.__drizzle_migrations') IS NULL THEN NULL
                ELSE pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id')::regclass END
  ), objects AS (
    SELECT c.* FROM targets JOIN pg_class AS c ON c.oid = targets.oid
  ), rights(object_name, grantee, privilege_type, is_grantable) AS (
    SELECT relname, relowner, 'OWNER', true FROM objects
    UNION ALL
    SELECT c.relname, acl.grantee, acl.privilege_type, acl.is_grantable
      FROM objects AS c
      CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
    UNION ALL
    SELECT c.relname || '.' || a.attname, acl.grantee, acl.privilege_type, acl.is_grantable
      FROM objects AS c
      JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
    UNION ALL
    SELECT 'schema ' || n.nspname, n.nspowner, 'OWNER', true
      FROM pg_namespace AS n WHERE n.nspname = 'drizzle'
    UNION ALL
    SELECT 'schema ' || n.nspname, acl.grantee, acl.privilege_type, acl.is_grantable
      FROM pg_namespace AS n
      CROSS JOIN LATERAL aclexplode(n.nspacl) AS acl
     WHERE n.nspname = 'drizzle'
    UNION ALL
    -- Predefined roles confer rights without any object ACL entry. Check
    -- reachability even before bootstrap creates the ledger and schema.
    SELECT 'schema drizzle', oid, 'implicit USAGE', false FROM pg_roles
     WHERE rolname IN ('pg_read_all_data', 'pg_write_all_data')
    UNION ALL
    SELECT '__drizzle_migrations', oid, 'implicit MAINTAIN', false FROM pg_roles
     WHERE rolname = 'pg_maintain'
  )
  SELECT object_name,
         CASE WHEN grantee = 0 THEN 'PUBLIC'
              WHEN $1::text IS NOT NULL THEN 'runtime-reachable role'
              ELSE pg_get_userbyid(grantee) END AS grantee,
         privilege_type,
         is_grantable,
         CASE WHEN grantee = 0 THEN true ELSE EXISTS (
           SELECT 1 FROM runtimes AS runtime WHERE pg_has_role(runtime.oid, rights.grantee, 'MEMBER')
         ) END AS runtime_access
    FROM rights
  UNION ALL
  SELECT 'serving login or ledger identity', 'configured runtime', 'not found', false, true
   WHERE $1::text IS NOT NULL AND (
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolcanlogin AND rolname::text = $1::text)
     OR NOT EXISTS (SELECT 1 FROM objects WHERE relkind = 'r' AND relname = '__drizzle_migrations')
     OR NOT EXISTS (SELECT 1 FROM objects WHERE relkind = 'S')
   )
   ORDER BY 1, 2, 3, 4
`)},
  "select coalesce((select rolsuper from pg_roles where rolname = current_user), false) as is_superuser",
  ${JSON.stringify(`
  SELECT n.nspname || '.' || c.relname AS object_name,
         pg_get_userbyid(c.relowner) AS owner,
         pg_has_role(current_user, pg_get_userbyid(c.relowner), 'USAGE') AS owner_equivalent
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE (n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S'))
      OR (n.nspname = 'drizzle' AND (
        c.relname = '__drizzle_migrations'
        OR c.oid IN (
          SELECT d.objid FROM pg_depend AS d
            JOIN pg_class AS t ON t.oid = d.refobjid
            JOIN pg_namespace AS tn ON tn.oid = t.relnamespace
           WHERE tn.nspname = 'drizzle' AND t.relname = '__drizzle_migrations'
             AND d.classid = 'pg_class'::regclass::oid
             AND d.deptype IN ('a', 'i') AND d.refobjsubid > 0
        )
      ))
   ORDER BY 1
`)},
  "select to_regclass(?) as ledger",
  ${JSON.stringify(`with sample as (select clock_timestamp() as at)
        select to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as timestamp,
          at <= ?::timestamptz as ok,
          ?::timestamptz <= at + interval '3 hours' as bounded
        from sample`)},
]);
assert.ok(reports.includes("Pending: ${journal.entries.length} (${journal.entries.map((entry) => entry.tag).join(", ")})"));
assert.ok(!reports.includes("Post-check: zero pending web migrations."));
console.log("guard refused before DDL");
`,
    );
    const result = spawnSync(process.execPath, ["--import", preload, entry], {
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /guard refused before DDL/);
  });
});

test("the actual CLI rethrows nonmatching uncaught exceptions instead of masking or continuing", () => {
  withControlledMigrationDriver(({ preload }) => {
    const cli = (crash) =>
      spawnSync(process.execPath, ["--import", preload, script, "apply"], {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          ...mainEnv,
          GITHUB_STEP_SUMMARY: "",
          // Synthetic credential accepted by admission only; the loader replaces
          // postgres before construction, so no DNS/socket/database is touched.
          PLANETSCALE_STAGING_DATABASE_URL: `postgres://fixture.${PLANETSCALE_STAGING_BRANCH_ID}:fixture@${PLANETSCALE_STAGING_HOST}/fixture?sslmode=require`,
          MIGRATION_DRIVER_CRASH: crash,
        },
      });
    const negative = cli("nonmatching");
    assert.equal(negative.error, undefined);
    assert.notEqual(negative.status, 0);
    assert.match(negative.stderr, /Error: cli-nonmatching-uncaught-exception/);
    assert.doesNotMatch(negative.stderr, /database details withheld/);
    assert.doesNotMatch(negative.stdout, /driver continuation after crash/);
    const matching = cli("matching");
    assert.equal(matching.error, undefined);
    assert.equal(matching.status, 1);
    assert.equal(matching.stderr.trim(), withheld);
    assert.match(matching.stdout, /driver continuation after crash/);
  });
});

test("a matching crash followed by a runner rejection prints exactly one diagnostic", () => {
  withControlledMigrationDriver(({ preload }) => {
    const result = spawnSync(process.execPath, ["--import", preload, script, "apply"], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        ...mainEnv,
        GITHUB_STEP_SUMMARY: "",
        // Synthetic credential accepted by admission only; the loader replaces
        // postgres before construction, so no DNS/socket/database is touched.
        PLANETSCALE_STAGING_DATABASE_URL: `postgres://fixture.${PLANETSCALE_STAGING_BRANCH_ID}:fixture@${PLANETSCALE_STAGING_HOST}/fixture?sslmode=require`,
        MIGRATION_DRIVER_CRASH: "matching-reject",
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), withheld);
  });
});

test("uncaught errors outside the driver race signature still fail the run", () => {
  const dir = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "driver-race-negative-"),
  );
  try {
    // A non-matching crash inside the window must stay fatal. This runs in a
    // child process because a fatal crash cannot be asserted in-process.
    const fatal = join(dir, "fatal.mjs");
    writeFileSync(
      fatal,
      [
        `import { captureDriverRaceCrashes } from ${JSON.stringify(script)};`,
        "const race = captureDriverRaceCrashes();",
        'setImmediate(() => { throw new Error("not-the-driver-race"); });',
        "for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));",
        "race.release();",
        'console.log("wrongly swallowed");',
        "",
      ].join("\n"),
    );
    const failure = spawnSync(process.execPath, [fatal], { encoding: "utf8" });
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /not-the-driver-race/);
    assert.doesNotMatch(failure.stdout, /wrongly swallowed/);
    // The exact signature is still swallowed in a bare process with no test
    // runner listeners, proving the save/restore path with an empty set.
    const swallowed = join(dir, "swallowed.mjs");
    writeFileSync(
      swallowed,
      [
        `import { captureDriverRaceCrashes, isDriverConnectionRaceCrash } from ${JSON.stringify(script)};`,
        "const race = captureDriverRaceCrashes();",
        "setImmediate(() => {",
        "  const error = new TypeError(\"Cannot read properties of null (reading 'write')\");",
        "  error.stack = [",
        "    \"TypeError: Cannot read properties of null (reading 'write')\",",
        '    "    at Immediate.nextWrite (node_modules/postgres/src/connection.js:255:22)",',
        '    "    at process.processImmediate (node:internal/timers:574:21)",',
        '  ].join("\\n");',
        "  throw error;",
        "});",
        "for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));",
        "if (race.crashes.length !== 1 || !isDriverConnectionRaceCrash(race.crashes[0])) {",
        '  console.error("capture missed the exact signature");',
        "  process.exit(2);",
        "}",
        "race.release();",
        'console.log("captured 1");',
        "",
      ].join("\n"),
    );
    const success = spawnSync(process.execPath, [swallowed], { encoding: "utf8" });
    assert.equal(success.status, 0);
    assert.match(success.stdout, /captured 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connection loss after the PITR receipt fails closed while another session owns the lock", async (t) => {
  await fixture(async ({ client, env, output }) => {
    // Killing the lock holder can surface the driver race crash (a rollback
    // write scheduled after the socket closed) instead of only the clean
    // connection error. Capture that exact signature so the stray crash
    // cannot kill the selftest process; the fail-closed rejection below is
    // still required in both paths.
    const race = captureDriverRaceCrashes();
    let interrupted;
    try {
      const operation = runMigration("apply", env, {
        testDatabase: true,
        report: (line) => {
          output.push(line);
          if (!line.startsWith("Pre-migration PITR timestamp")) return;
          interrupted = (async () => {
            // Select only the lock holder in our UUID-owned fixture, never other backends.
            const holders =
              await client`select a.pid from pg_locks l join pg_stat_activity a using (pid)
            where a.datname = current_database() and l.locktype = 'advisory'
              and l.classid = 0 and l.objid = 11161001 and l.granted`;
            assert.equal(holders.length, 1);
            const [result] =
              await client`select pg_terminate_backend(${holders[0].pid}) as terminated`;
            assert.equal(result.terminated, true);
            await client`select pg_advisory_lock(11161001)`;
          })();
          return interrupted;
        },
      });
      await assert.rejects(operation, (error) => {
        assert.match(safeMigrationError(error), /database details withheld/);
        return true;
      });
      assert.ok(interrupted, "the actual runner reached its pre-DDL PITR receipt");
      await interrupted;
      assert.equal((await client`select to_regclass('public.users') as users`)[0].users, null);
      assert.equal(
        (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
        null,
      );
      assert.ok(!output.includes("Post-check: zero pending web migrations."));
    } finally {
      try {
        if (interrupted) await interrupted;
        // Drain pending immediates while the capture is still attached: the
        // race crash fires from a queued immediate that can land after the
        // fail-closed rejection already resolved.
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
        if (race.crashes.length > 0)
          t.diagnostic(
            `driver race crash captured ${race.crashes.length}x; fail-closed rejection still held`,
          );
      } finally {
        race.release();
        await client`select pg_advisory_unlock(11161001)`;
      }
    }
  });
});

test("hostile database search_path cannot misroute canonical DDL into a shadow schema", async () => {
  await fixture(async ({ client, run, output }) => {
    await client`create schema "other"`;
    const [db] = await client`select current_database() as name`;
    // A hostile role/database default, as a mis-provisioned staging branch
    // could carry. The runner must still apply unqualified canonical SQL to
    // `public`.
    await client.unsafe(`alter database "${db.name}" set search_path = "other", public`);
    await run("apply");
    const columns = await client`select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'events'`;
    assert.ok(
      columns.some((row) => row.column_name === "ics_sequence"),
      "migration 1014 must add ics_sequence to public.events",
    );
    const shadow = await client`select table_name from information_schema.tables
      where table_schema = 'other'`;
    assert.deepEqual(
      shadow.map((row) => row.table_name),
      [],
      "no canonical table may land in the shadow schema",
    );
    assert.equal((await run("verify")).length, 0);
    assert.ok(output.includes("Post-check: zero pending web migrations."));
  });
});

test("hostile database DateStyle cannot skew the PITR receipt", async () => {
  await fixture(async ({ client, run, output }) => {
    const [db] = await client`select current_database() as name`;
    await client.unsafe(`alter database "${db.name}" set datestyle to 'SQL, DMY'`);
    await run("apply");
    const line = output.find((entry) => entry.startsWith("Pre-migration PITR timestamp (UTC): "));
    assert.ok(line, "apply must record a PITR receipt");
    const stamp = line.match(/\(UTC\): (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+)Z/)?.[1];
    assert.ok(stamp, "PITR receipt must stay ISO UTC text under a hostile DateStyle");
    const reported = Date.parse(`${stamp.slice(0, 23)}Z`);
    // epoch extraction is numeric and immune to DateStyle: the receipt must
    // name the actual migration time, not a month/day-swapped impostor.
    const [now] = await client`select extract(epoch from clock_timestamp()) as epoch`;
    assert.ok(
      Math.abs(reported / 1000 - Number(now.epoch)) < 300,
      "PITR receipt must match the server clock within five minutes",
    );
    assert.equal((await run("verify")).length, 0);
  });
});

test("hostile database standard_conforming_strings cannot change migration string lexing", async () => {
  await fixture(async ({ client, run, env }) => {
    const [db] = await client`select current_database() as name`;
    // The runtime-rights guard lexes plain strings without backslash escapes;
    // a hostile database default must not reopen escapes for applied SQL.
    await client.unsafe(`alter database "${db.name}" set standard_conforming_strings = off`);
    const pinned = migrationClient(migrationConfig(env, { testDatabase: true }));
    try {
      const [row] = await pinned`show standard_conforming_strings`;
      assert.equal(row.standard_conforming_strings, "on");
    } finally {
      await pinned.end();
    }
    await run("apply");
    assert.equal((await run("verify")).length, 0);
  });
});

test("failed SQL rolls back the full pending batch; timestamp survives and errors withhold SQL", async () => {
  await fixture(async ({ client, run, output }) => {
    await client`create table profiles (fixture_only integer)`;
    let failure;
    try {
      await run("apply");
    } catch (error) {
      failure = error;
    }
    assert.ok(failure);
    assert.match(safeMigrationError(failure), /database details withheld/);
    assert.equal((await client`select to_regclass('public.users') as users`)[0].users, null);
    assert.equal(
      (await client`select to_regclass('drizzle.__drizzle_migrations') as ledger`)[0].ledger,
      null,
    );
    assert.ok(output.some((line) => line.startsWith("Pre-migration PITR timestamp")));
  });
});
