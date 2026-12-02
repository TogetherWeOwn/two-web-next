import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertProductionIdentity,
  migrationClient,
  migrationConnectionConfig,
  webMigrationLockKey,
} from "./db-migrate.mjs";

const digest = /^[a-f0-9]{64}$/;
const reservedRoles = ["postgres", "two_web_app", "two_web_backup", "two_web_migrate"];
const restoreRoles = ["two_web_app", "two_web_migrate"];
const restoreOperations = ["restore-provision", "restore-revoke"];

function approvedPlan(operation, env) {
  assert.ok(["provision", "revoke", ...restoreOperations].includes(operation));
  const raw = env.PRODUCTION_DB_EXECUTOR_PLAN;
  assert.ok(
    raw && Buffer.byteLength(raw) <= 1024,
    "Executor plan exceeds the allowed size or is missing",
  );
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    env.PRODUCTION_DB_EXECUTOR_PLAN_SHA256,
  );
  const plan = JSON.parse(raw);
  assert.deepEqual(Object.keys(plan).sort(), ["executor", "identity", "operation"]);
  assert.equal(plan.operation, operation, "Executor plan operation does not match the dispatch");
  assert.match(plan.identity, digest);
  assert.match(
    plan.executor,
    restoreOperations.includes(operation) ? /^pscale_api_[a-z0-9]{12}$/ : /^[a-z][a-z_0-9-]{0,62}$/,
  );
  assert.ok(!reservedRoles.includes(plan.executor));
  return plan;
}

async function membership(tx, executor) {
  const [row] = await tx`
    select p.oid::text as provisioner,
      e.rolcanlogin and not e.rolsuper and not p.rolsuper
      and not pg_has_role(p.oid, e.oid, 'MEMBER')
      and not pg_has_role(e.oid, p.oid, 'MEMBER')
      and not exists (select from pg_auth_members where roleid = e.oid)
      and exists (select from pg_auth_members
        where roleid = m.oid and member = p.oid and admin_option)
      and not pg_has_role(p.oid, m.oid, 'USAGE')
      and not pg_has_role(p.oid, m.oid, 'SET') as authorized,
      pg_has_role(e.oid, m.oid, 'MEMBER') as member,
      pg_has_role(e.oid, m.oid, 'USAGE') as inherits,
      pg_has_role(e.oid, m.oid, 'SET') as can_set,
      (select coalesce(jsonb_agg(jsonb_build_array(
          grantor::text, admin_option, inherit_option, set_option)), '[]'::jsonb)
        from pg_auth_members where roleid = m.oid and member = e.oid) as edges
    from pg_namespace n
    join pg_roles e on e.oid = n.nspowner
    join pg_roles m on m.rolname = 'two_web_migrate'
    join pg_roles p on p.rolname = current_user
    where n.nspname = 'drizzle' and e.rolname = ${executor} and e.oid <> p.oid`;
  assert.ok(row?.authorized, "Executor or provisioner does not match the approved scope");
  const present = row.edges.length !== 0;
  assert.deepEqual(row.edges, present ? [[row.provisioner, false, true, true]] : []);
  assert.deepEqual([row.member, row.inherits, row.can_set], [present, present, present]);
  return present;
}

async function restoreMembership(tx, recipient) {
  const rows = await tx`
    select target.rolname as role,
      holder.rolcanlogin and holder.rolcreaterole and not holder.rolsuper
      and issuer.rolcreaterole and not issuer.rolsuper
      and exists (select from pg_auth_members
        where roleid = target.oid and member = issuer.oid
          and admin_option and not inherit_option and not set_option)
      and not pg_has_role(holder.oid, issuer.oid, 'MEMBER')
      and not pg_has_role(holder.oid, target.oid, 'USAGE')
      and not pg_has_role(holder.oid, target.oid, 'SET')
      and not exists (select from pg_auth_members where roleid = holder.oid)
      and not exists (select from pg_auth_members
        where roleid = target.oid and grantor = holder.oid) as authorized,
      pg_has_role(holder.oid, target.oid, 'MEMBER WITH ADMIN OPTION') as effective_admin,
      coalesce((select jsonb_agg(jsonb_build_array(
        grantor = issuer.oid, admin_option, inherit_option, set_option))
        from pg_auth_members where roleid = target.oid and member = holder.oid), '[]') as edges
    from pg_roles target, pg_roles holder, pg_roles issuer
    where target.rolname in ('two_web_app', 'two_web_migrate')
      and holder.rolname = ${recipient} and issuer.rolname = current_user
      and holder.oid <> issuer.oid
    order by target.rolname`;
  assert.deepEqual(
    rows.map(({ role }) => role),
    restoreRoles,
  );
  assert.ok(
    rows.every(({ authorized }) => authorized),
    "Restore authority does not match scope",
  );
  const present = rows[0].edges.length !== 0;
  for (const { edges, effective_admin } of rows) {
    assert.deepEqual(edges, present ? [[true, true, false, false]] : []);
    assert.equal(effective_admin, present, "Unexpected effective restore ADMIN authority");
  }
  return present;
}

async function setRestoreMembership(tx, operation, recipient) {
  const wanted = operation === "restore-provision";
  if ((await restoreMembership(tx, recipient)) === wanted) return;
  if (wanted) {
    await tx`grant two_web_app, two_web_migrate to ${tx(recipient)}
      with admin true, inherit false, set false granted by current_user`;
  } else {
    await tx`revoke two_web_app, two_web_migrate from ${tx(recipient)}
      granted by current_user restrict`;
  }
  assert.equal(await restoreMembership(tx, recipient), wanted);
}

class ExecutorCloseError extends Error {}

export async function runExecutorAuthority(operation, env, connect = migrationClient) {
  const plan = approvedPlan(operation, env);
  const config = migrationConnectionConfig(
    { PRODUCTION_DATABASE_URL: env.PRODUCTION_DB_EXECUTOR_DATABASE_URL },
    "production",
    plan.identity,
  );
  assert.equal(config.url.pathname, "/postgres");
  const client = connect(config);
  let closeFailed = false;
  try {
    await client.begin("isolation level read committed", async (tx) => {
      await tx`set local search_path = pg_catalog`;
      await tx`set local lock_timeout = '2s'`;
      await tx`set local statement_timeout = '10s'`;
      await tx`set local transaction_timeout = '20s'`;
      await assertProductionIdentity(tx, config);
      const [{ acquired }] =
        await tx`select pg_try_advisory_xact_lock(${webMigrationLockKey}) as acquired`;
      assert.equal(acquired, true);
      if (restoreOperations.includes(operation)) {
        await setRestoreMembership(tx, operation, plan.executor);
        return;
      }
      const wanted = operation === "provision";
      if ((await membership(tx, plan.executor)) === wanted) return;
      if (wanted) {
        await tx`grant two_web_migrate to ${tx(plan.executor)}
          with admin false, inherit true, set true granted by current_user`;
      } else {
        await tx`revoke two_web_migrate from ${tx(plan.executor)} granted by current_user restrict`;
      }
      assert.equal(await membership(tx, plan.executor), wanted);
    });
  } finally {
    try {
      await client.end({ timeout: 5 });
    } catch {
      closeFailed = true;
    }
  }
  // Only reached when begin() acknowledged the checked transaction.
  if (closeFailed) {
    throw new ExecutorCloseError("Executor connection cleanup failed after acknowledgement.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const operation = process.argv[2];
  try {
    await runExecutorAuthority(operation, process.env);
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof ExecutorCloseError) {
      // Use statuses outside Node's runtime exit codes.
      process.exitCode = operation.endsWith("provision") ? 20 : 21;
    }
  }
}
