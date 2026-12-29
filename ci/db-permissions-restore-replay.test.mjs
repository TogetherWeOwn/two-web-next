import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  PLANETSCALE_PRODUCTION_BRANCH_ID,
  PLANETSCALE_PRODUCTION_HOST,
  webMigrationLockKey,
} from "./db-migrate.mjs";
import { runRepair } from "./db-permissions-repair.mjs";
import { runExecutorAuthority } from "./db-repair-executor.mjs";
import {
  bootstrap,
  fixtureCluster,
  newPassword,
  withClient,
} from "./fixtures/db-restore-replay/cluster.mjs";
import {
  app,
  backup,
  bot,
  botReader,
  botTables,
  customer,
  executor,
  grantAdmin,
  inventory,
  migrator,
  owners,
  provisioner,
  roleCatalog,
  seed,
  setPassword,
  webRoles,
} from "./fixtures/db-restore-replay/seed.mjs";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const hash = (input) => createHash("sha256").update(input).digest("hex");
const snapshotSql = read("db-permissions-repair-state.sql");
const postPinSql = read("db-permissions-repair-post-pin.sql");
const MISSING_EDGE = [true, false, false];

async function denies(query, code = "42501") {
  await assert.rejects(query, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

function changes(before, after, removed, added) {
  const encoded = (rows) => rows.map((row) => JSON.stringify(row)).sort();
  const difference = (left, right) => {
    const other = new Set(encoded(right));
    return encoded(left).filter((row) => !other.has(row));
  };
  assert.deepEqual(difference(before, after), encoded(removed));
  assert.deepEqual(difference(after, before), encoded(added));
}

async function assertLogin(sql, role, database) {
  const [identity] = await sql`select session_user::text as login, current_user::text as effective,
      current_database()::text as database`;
  assert.deepEqual(identity, { login: role, effective: role, database });
}

async function readAs(connect, role, database, readRows) {
  return withClient(connect(role, database), (sql) =>
    sql.begin("read only", async (tx) => {
      await assertLogin(tx, role, database);
      return readRows(tx);
    }),
  );
}

async function botReads(connect) {
  await readAs(connect, bot, "two_bot", async (tx) => {
    for (const table of botTables) {
      const rows = await tx`select id from ${tx(`public.${table}`)} order by id`;
      assert.deepEqual(
        rows.map(({ id }) => id),
        [1, 2],
      );
    }
  });
  await readAs(connect, botReader, "two_bot", async (tx) => {
    const [row] = await tx`select
      (select count from web_v1.live_counts) as live,
      (select count from web_v1.rank_counts) as ranks,
      exists (select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','p')
        and has_table_privilege(current_user, c.oid, 'SELECT')) as base_read`;
    assert.deepEqual(row, { live: 2, ranks: 2, base_read: false });
    await denies(tx.savepoint((sp) => sp`select id from public.events`));
  });
}

async function webReads(connect, repaired) {
  await readAs(connect, app, "postgres", async (tx) => {
    const [counts] = await tx`select (select count(*)::int from public.events) as events,
      (select count(*)::int from public.rsvps) as rsvps, (select count(*)::int from public.queue_jobs) as jobs,
      (select count(*)::int from drizzle.__drizzle_migrations) as ledger`;
    assert.deepEqual(counts, { events: 2, rsvps: 1, jobs: 1, ledger: 34 });
  });
  await readAs(connect, backup, "postgres", async (tx) => {
    const rows = await tx`select id from public.events order by id`;
    assert.deepEqual(
      rows.map(({ id }) => id),
      [1, 2],
    );
    const [row] = await tx`select
      has_table_privilege(current_user, 'public.events', 'INSERT') as writes,
      has_column_privilege(current_user, 'public.web_session_grace', 'id', 'SELECT') as grace_column,
      has_table_privilege(current_user, 'public.web_session_grace', 'SELECT') as grace_table`;
    assert.deepEqual(row, { writes: false, grace_column: true, grace_table: false });
  });
  await readAs(connect, migrator, "postgres", async (tx) => {
    if (repaired) {
      const [{ count }] = await tx`select count(*)::int as count from drizzle.__drizzle_migrations`;
      assert.equal(count, 34);
    } else {
      await denies(tx.savepoint((sp) => sp`select id from drizzle.__drizzle_migrations`));
    }
  });
}

async function observeRepair(tx) {
  const [{ digest, state }] = await tx.unsafe(snapshotSql);
  return { digest, state: JSON.parse(state) };
}

const inspect = (connect) =>
  readAs(connect, executor, "postgres", async (tx) => {
    await tx`set local search_path = pg_catalog`;
    return observeRepair(tx);
  });

function namedRepairScope({ state }) {
  const {
    inventory,
    schema_db_acl,
    object_acl,
    defaults,
    app,
    ledger,
    drizzle_access,
    migrator_ready,
  } = state;
  return {
    inventory,
    schema_db_acl,
    object_acl,
    defaults,
    app,
    ledger,
    drizzle_access,
    migrator_ready,
  };
}

async function expectedForward(sql) {
  const rollback = new Error("discard expected catalog");
  let observed;
  await assert.rejects(
    sql.begin(async (tx) => {
      await tx`set local search_path = pg_catalog`;
      await tx`grant usage, create on schema drizzle to two_web_migrate`;
      for (const [name, type, parent] of inventory) {
        if (!parent) await tx`alter ${tx.unsafe(type)} ${tx(name)} owner to two_web_migrate`;
      }
      await tx
        .unsafe(`
      alter default privileges for role two_web_migrate in schema public
        revoke select, insert, update, delete on tables from two_web_app;
      alter default privileges for role two_web_migrate in schema public
        revoke select on tables from two_web_backup;
      alter default privileges for role two_web_migrate in schema public
        revoke select, usage on sequences from two_web_backup;
    `)
        .simple();
      observed = await observeRepair(tx);
      throw rollback;
    }),
    (error) => error === rollback,
  );
  const [pin] = await sql.unsafe(postPinSql, [JSON.stringify(observed.state)]);
  assert.equal(pin.digest, observed.digest);
  return { state: observed.state, digest: pin.digest };
}

const planUrl = `postgresql://fixture.${PLANETSCALE_PRODUCTION_BRANCH_ID}:synthetic@${PLANETSCALE_PRODUCTION_HOST}/postgres?sslmode=verify-full`;
const identity = (role) => hash(`postgres\0${role}`);
const runAuthority = (connect, operation) => {
  const plan = JSON.stringify({ operation, executor, identity: identity(provisioner) });
  return runExecutorAuthority(
    operation,
    {
      PRODUCTION_DB_EXECUTOR_PLAN: plan,
      PRODUCTION_DB_EXECUTOR_PLAN_SHA256: hash(plan),
      PRODUCTION_DB_EXECUTOR_DATABASE_URL: planUrl,
    },
    () => connect(provisioner),
  );
};

test("restore authority provisions both ADMIN-only edges and revokes only those edges", async (t) => {
  const directory = mkdtempSync("/tmp/two-web-restore-authority-");
  let cluster;
  t.after(() => {
    cluster?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  cluster = fixtureCluster(join(directory, "cluster"));
  const receiver = "pscale_api_123456789abc";
  const otherAdmin = "fixture_other_restore_admin";
  const password = newPassword();
  await withClient(cluster.admin(), async (sql) => {
    await sql`create role ${sql(app)} login`;
    await sql`create role ${sql(migrator)} login`;
    await sql`create role ${sql(provisioner)} login createrole`;
    await sql`create role ${sql(receiver)} login createrole`;
    await sql`create role ${sql(otherAdmin)}`;
    await setPassword(sql, provisioner, password);
    await sql`grant ${sql(app)}, ${sql(migrator)} to ${sql(provisioner)}
      with admin true, inherit false, set false`;
  });
  const snapshot = () =>
    withClient(
      cluster.admin(),
      (sql) => sql`
    select target.rolname as role, member.rolname as member, issuer.rolname as issuer,
           a.admin_option as admin, a.inherit_option as inherit, a.set_option as can_set
      from pg_auth_members a join pg_roles target on target.oid = a.roleid
      join pg_roles member on member.oid = a.member join pg_roles issuer on issuer.oid = a.grantor
     where target.rolname in (${app}, ${migrator})
     order by target.rolname, member.rolname, issuer.rolname`,
    );
  const run = (operation) => {
    const plan = JSON.stringify({ operation, executor: receiver, identity: identity(provisioner) });
    return runExecutorAuthority(
      operation,
      {
        PRODUCTION_DB_EXECUTOR_PLAN: plan,
        PRODUCTION_DB_EXECUTOR_PLAN_SHA256: hash(plan),
        PRODUCTION_DB_EXECUTOR_DATABASE_URL: planUrl,
      },
      () => cluster.connect(provisioner, password),
    );
  };
  const assertBothRefuse = async (before) => {
    await assert.rejects(run("restore-provision"), { code: "ERR_ASSERTION" });
    await assert.rejects(run("restore-revoke"), { code: "ERR_ASSERTION" });
    assert.deepEqual(await snapshot(), before);
  };
  const original = await snapshot();
  await run("restore-provision");
  const provisioned = await snapshot();
  assert.deepEqual(
    provisioned.filter(({ member }) => member === receiver),
    [
      {
        role: app,
        member: receiver,
        issuer: provisioner,
        admin: true,
        inherit: false,
        can_set: false,
      },
      {
        role: migrator,
        member: receiver,
        issuer: provisioner,
        admin: true,
        inherit: false,
        can_set: false,
      },
    ],
  );
  await run("restore-provision");
  assert.deepEqual(await snapshot(), provisioned);
  await run("restore-revoke");
  assert.deepEqual(await snapshot(), original);
  await run("restore-revoke");
  assert.deepEqual(await snapshot(), original);

  await withClient(
    cluster.admin(),
    (sql) => sql`grant ${sql(app)} to ${sql(receiver)}
    with admin true, inherit false, set false`,
  );
  await assertBothRefuse(await snapshot());
  await withClient(cluster.admin(), async (sql) => {
    await sql`revoke ${sql(app)} from ${sql(receiver)}`;
    await sql`grant ${sql(provisioner)} to ${sql(receiver)} with inherit false, set false`;
  });
  await assertBothRefuse(original);
  await withClient(cluster.admin(), async (sql) => {
    await sql`revoke ${sql(provisioner)} from ${sql(receiver)}`;
    await sql`grant ${sql(app)}, ${sql(migrator)} to ${sql(otherAdmin)}
      with admin true, inherit false, set false`;
  });
  await run("restore-provision");
  await withClient(
    cluster.admin(),
    (sql) => sql`grant ${sql(otherAdmin)} to ${sql(receiver)}
    with inherit false, set false`,
  );
  const alternate = await snapshot();
  await assert.rejects(run("restore-revoke"), /Unexpected effective restore ADMIN authority/);
  assert.deepEqual(await snapshot(), alternate);
});

async function assertExecutorLockRefused(restore, connect, operation) {
  await withClient(restore.admin(), (holder) =>
    holder.begin(async (tx) => {
      const [{ acquired }] =
        await tx`select pg_try_advisory_xact_lock(${webMigrationLockKey}) as acquired`;
      assert.equal(acquired, true, "The competing transaction must hold the Web migration lock");
      const before = await roleCatalog(tx);
      await withClient(connect(provisioner), async (client) => {
        const statements = [];
        let closed = false;
        client.options.debug = (_id, statement) => statements.push(statement.trim());
        client.options.onclose = () => {
          closed = true;
        };
        await assert.rejects(
          runAuthority(() => client, operation),
          {
            code: "ERR_ASSERTION",
            actual: false,
            expected: true,
            operator: "strictEqual",
          },
        );
        assert.ok(statements.includes("select pg_try_advisory_xact_lock($1) as acquired"));
        assert.doesNotMatch(statements.join("\n"), /\bpg_auth_members\b|^(?:grant|revoke)\b/im);
        assert.equal(closed, true, "The executor must await connection shutdown");
        await assert.rejects(client`select 1`, { code: "CONNECTION_ENDED" });
      });
      assert.deepEqual(await roleCatalog(tx), before);
    }),
  );
}

const run = (connect, direction, before, after) => {
  const plan = JSON.stringify({ before, after, owners, identity: identity(executor) });
  return runRepair(
    direction,
    {
      PRODUCTION_DB_REPAIR_PLAN: plan,
      PRODUCTION_DB_REPAIR_PLAN_SHA256: hash(plan),
      PRODUCTION_DB_REPAIR_DATABASE_URL: planUrl,
    },
    () => connect(executor),
  );
};

async function rehearseSnapshotWriterRefusal(connect, repair, pre) {
  const rollback = new Error("discard synthetic snapshot write");
  await withClient(connect(app), async (writer) => {
    // The completed INSERT holds its row-write lock until begin() rolls back.
    // Keep the checks inside the callback so the writer cannot finish early.
    await assert.rejects(
      writer.begin(async (tx) => {
        await assertLogin(tx, app, "postgres");
        const inserted = await tx`insert into public.discord_event_snapshots (id) values (1)`;
        assert.equal(inserted.count, 1);
        await assert.rejects(repair("forward"), (error) => {
          assert.equal(error.code, "55P03");
          assert.ok(
            error.message === "canceling statement due to lock timeout",
            "Expected PostgreSQL to time out waiting for the snapshot lock",
          );
          return true;
        });
        const refused = await inspect(connect);
        assert.deepEqual(refused.state.ledger, pre.state.ledger);
        assert.equal(refused.digest, pre.digest);
        throw rollback;
      }),
      (error) => error === rollback,
    );
  });
  await withClient(connect(executor), async (sql) => {
    const rows = await sql`select id from public.discord_event_snapshots`;
    assert.equal(rows.length, 0);
  });
}

test("projected repair pins match catalog ACL ordering in a non-C locale", async (t) => {
  const directory = mkdtempSync("/tmp/two-web-repair-pin-");
  let cluster;
  t.after(() => {
    cluster?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  cluster = fixtureCluster(join(directory, "cluster"), { locale: "en_US.utf8" });
  await withClient(cluster.admin(), async (sql) => {
    await sql
      .unsafe(`
      CREATE ROLE two_web_app;
      CREATE ROLE two_web_migrate;
      CREATE SCHEMA drizzle;
      CREATE TABLE drizzle.__drizzle_migrations (id serial, hash text, created_at bigint);
      CREATE TABLE public.events (id int);
      CREATE TABLE public.rsvps (id int);
      SET search_path = pg_catalog;
    `)
      .simple();
    const [snapshot] = await sql.unsafe(snapshotSql);
    const state = JSON.parse(snapshot.state);
    const databaseAcl = state.schema_db_acl.filter(([name]) => name === "postgres");
    assert.equal(databaseAcl[0][2], "PUBLIC");
    assert.ok(databaseAcl.some(([, , grantee]) => grantee === bootstrap));
    const projected = {
      ...state,
      schema_db_acl: [
        ...state.schema_db_acl,
        ["drizzle", bootstrap, migrator, "CREATE", false],
        ["drizzle", bootstrap, migrator, "USAGE", false],
      ],
      drizzle_access: [true, true],
    };
    const [pin] = await sql.unsafe(postPinSql, [JSON.stringify(projected)]);
    await sql`grant usage, create on schema drizzle to two_web_migrate`;
    const actual = await observeRepair(sql);
    assert.equal(pin.digest, actual.digest);
  });
});

test("PostgreSQL 18 branch replay preserves repair and Bot scope with alternate ADMIN authority", async (t) => {
  const directory = mkdtempSync("/tmp/two-web-replay-");
  const clusters = [];
  t.after(() => {
    for (const cluster of clusters.reverse()) cluster.stop();
    rmSync(directory, { recursive: true, force: true });
    assert.equal(existsSync(directory), false);
    t.diagnostic("Disposable source and restore clusters stopped and fixture directory removed.");
  });
  let phase = "synthetic source and restore setup";
  try {
    const source = fixtureCluster(join(directory, "source"));
    clusters.push(source);
    const restore = fixtureCluster(join(directory, "restore"));
    clusters.push(restore);
    const sourcePasswords = Object.fromEntries(webRoles.map((role) => [role, newPassword()]));
    const sourceConnect = await seed(source, sourcePasswords, true);
    const connect = await seed(restore, sourcePasswords, false);
    const readSource = () => withClient(source.admin(), roleCatalog);
    const readRestore = () => withClient(restore.admin(), roleCatalog);
    const original = await readSource();
    const originalRepairState = await inspect(sourceConnect);
    const incoming = webRoles.map((role) => [role, provisioner, bootstrap, ...MISSING_EDGE]);
    await webReads(sourceConnect, false);
    await botReads(sourceConnect);

    phase = "deny without ADMIN on retained Web roles";
    const missing = await readRestore();
    assert.deepEqual(missing.roles, original.roles);
    changes(original.edges, missing.edges, incoming, []);
    changes(
      original.authority,
      missing.authority,
      webRoles.map((role) => [provisioner, role, true, false, false, true]),
      webRoles.map((role) => [provisioner, role, false, false, false, false]),
    );
    assert.ok(!missing.edges.some(([role]) => webRoles.includes(role)));
    await botReads(connect);
    await withClient(connect(customer), (sql) => denies(grantAdmin(sql, provisioner, customer)));
    await withClient(connect(provisioner), async (sql) => {
      for (const role of webRoles) await denies(setPassword(sql, role, newPassword()));
    });
    await assert.rejects(runAuthority(connect, "provision"), /approved scope/);
    for (const role of webRoles) {
      await withClient(connect(role), (sql) => denies(sql`select current_user`, "28P01"));
    }
    assert.deepEqual(await readRestore(), missing);
    assert.deepEqual(
      namedRepairScope(await inspect(connect)),
      namedRepairScope(originalRepairState),
    );
    t.diagnostic(
      "Three incoming edges missing. Customer replay, password rotation and provisioning denied.",
    );

    phase = "alternate replay and fresh Web credentials";
    // Fixture premise: the bootstrap user seeds three ADMIN-only edges on the
    // customer in this cluster. PlanetScale documents CREATEROLE and built-in
    // role privileges but no way to acquire these edges on retained custom roles.
    await withClient(restore.admin(), (sql) => grantAdmin(sql, customer, bootstrap));
    await withClient(connect(customer), async (sql) => {
      await denies(sql`grant two_web_app to fixture_provisioner
        with admin true, inherit false, set false granted by fixture_bootstrap`);
      await grantAdmin(sql, provisioner, customer);
    });
    const webPasswords = Object.fromEntries(webRoles.map((role) => [role, newPassword()]));
    await withClient(connect(provisioner), async (sql) => {
      for (const role of webRoles) await setPassword(sql, role, webPasswords[role]);
    });
    const fresh = (role, database, debug) =>
      webPasswords[role]
        ? restore.connect(role, webPasswords[role], database, debug)
        : connect(role, database);
    for (const role of webRoles) {
      await withClient(connect(role), (sql) => denies(sql`select current_user`, "28P01"));
    }
    const replayed = await readRestore();
    assert.deepEqual(replayed.roles, original.roles);
    changes(
      original.edges,
      replayed.edges,
      incoming,
      webRoles.flatMap((role) => [
        [role, customer, bootstrap, ...MISSING_EDGE],
        [role, provisioner, customer, ...MISSING_EDGE],
      ]),
    );
    changes(
      original.authority,
      replayed.authority,
      webRoles.map((role) => [customer, role, false, false, false, false]),
      webRoles.map((role) => [customer, role, true, false, false, true]),
    );
    assert.deepEqual(await readSource(), original);
    await webReads(fresh, false);
    t.diagnostic(
      "Seeded ADMIN permits alternate replay and fresh SCRAM logins. The original grantor is still denied.",
    );

    phase = "refuse repair during a snapshot write";
    const unprovisioned = await inspect(connect);
    assert.deepEqual(namedRepairScope(unprovisioned), namedRepairScope(originalRepairState));
    await assertExecutorLockRefused(restore, connect, "provision");
    await runAuthority(connect, "provision");
    changes(
      replayed.edges,
      (await readRestore()).edges,
      [],
      [[migrator, executor, provisioner, false, true, true]],
    );
    const pre = await inspect(connect);
    const before = pre.digest;
    const expected = await withClient(connect(executor), expectedForward);
    const repair = (direction) => run(connect, direction, before, expected.digest);
    await rehearseSnapshotWriterRefusal(fresh, repair, pre);
    t.diagnostic("Snapshot writer held through the repair lock timeout. PRE and ledger matched.");

    phase = "forward, exact undo and revoke";
    const provisionedRoles = await readRestore();
    assert.deepEqual(
      provisionedRoles.edges.filter(
        ([role, member]) => role === "pg_monitor" && member === customer,
      ),
      [["pg_monitor", customer, bootstrap, true, true, true]],
    );
    assert.equal(await repair("readback"), "before");
    assert.equal(await repair("forward"), "committed");
    assert.equal(await repair("readback"), "after");
    assert.deepEqual(await readRestore(), provisionedRoles);
    await webReads(fresh, true);
    await botReads(connect);
    assert.equal(await repair("undo"), "committed");
    assert.equal(await repair("readback"), "before");
    assert.deepEqual(await readRestore(), provisionedRoles);
    await assertExecutorLockRefused(restore, connect, "revoke");
    await runAuthority(connect, "revoke");
    assert.deepEqual(await inspect(connect), unprovisioned);
    assert.deepEqual(await readRestore(), replayed);
    await webReads(fresh, false);
    await botReads(connect);
    t.diagnostic(
      "The held Web migration lock refused provision and revoke before membership access and closed both clients. Both scoped transitions passed after release.",
    );
    t.diagnostic(
      "Exact undo restored the original digest and the first revoke removed temporary authority.",
    );

    phase = "forward and revoke while retaining repaired state";
    await runAuthority(connect, "provision");
    const reprovisioned = await inspect(connect);
    assert.notEqual(reprovisioned.digest, before);
    const retained = await withClient(connect(executor), expectedForward);
    assert.equal(await run(connect, "forward", reprovisioned.digest, retained.digest), "committed");
    await runAuthority(connect, "revoke");
    const { state: repaired } = await inspect(connect);
    assert.deepEqual(repaired, { ...retained.state, memberships: unprovisioned.state.memberships });
    assert.deepEqual(await readRestore(), replayed);
    await webReads(fresh, true);
    await botReads(connect);
    assert.deepEqual(await readSource(), original);
    assert.deepEqual(await inspect(sourceConnect), originalRepairState);
    await botReads(sourceConnect);
    t.diagnostic(
      "Forward, exact undo, both revocations, scoped catalog and Bot read parity passed.",
    );
  } catch (error) {
    if (error.code === "ERR_ASSERTION") throw error;
    throw new Error(`${phase} failed${error.code ? ` (SQLSTATE ${error.code})` : ""}`);
  }
});
