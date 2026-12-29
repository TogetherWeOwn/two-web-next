import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readResponseJson } from "../../lib/response-body.mjs";
import { config } from "./config.mjs";
import { backup, connect, initialize, snapshot } from "./database.mjs";
import { interrupt, seed, seedBoundary, verify } from "./fixture.mjs";
import { target } from "./target.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const same = (a, b) => assert(isDeepStrictEqual(a, b));
const secret = () => randomBytes(32).toString("hex");

async function drill() {
  const local = process.argv[2] === "--local";
  assert(process.argv.length === 3 && (local || process.argv[2] === "--hosted"));
  const plan = target(process.env, git("rev-parse", "HEAD"), local);
  if (!local) assert(!git("status", "--porcelain"));
  assert.equal((await lookup("agent-testdb")).address, "127.0.0.2");
  const run = plan.run ?? `${randomInt(100000000, 999999999)}-1`;
  const db = `two_web_next_tog${run.replace("-", "0")}`;
  const fresh = db + "9";
  const login = `drill_${run.replace("-", "_")}`;
  const dir = await mkdtemp(join(tmpdir(), "retention-"));
  const admin = connect("postgres");
  const source = connect(db);
  let harness;
  const cleanup = [];
  const dropSource = () => admin`drop database ${admin(db)} with (force)`;
  const dropLogin = () => admin`drop role ${admin(login)}`;
  try {
    const [cluster] = await admin`select current_setting('retention.drill',true) as drill
      from pg_roles where rolname='two_web_app' and not (rolcanlogin or rolsuper or rolcreaterole
        or rolcreatedb or rolreplication or rolbypassrls) and exists
        (select from pg_extension where extname='pg_stat_statements')`;
    assert.equal(cluster?.drill, local ? "local" : run);
    let token = process.env.RETENTION_TOKEN;
    let version = plan.version;
    if (local) {
      const { createTestHarness } = await import("wrangler");
      const password = secret();
      token = secret();
      await admin`create database ${admin(db)} template template0`;
      cleanup.push(dropSource);
      await admin`create role ${admin(login)} login noinherit password ${admin.unsafe("'" + password + "'")}`;
      cleanup.push(dropLogin);
      await admin`grant two_web_app to ${admin(login)}`;
      await admin`alter role ${admin(login)} set role = two_web_app`;
      await admin`alter database ${admin(db)} set retention.run = ${admin.unsafe("'" + run + "'")}`;
      const worker = config(run, plan.head, {
        id: "0".repeat(32),
        localConnectionString: `postgres://${login}:${password}@agent-testdb:5432/${db}`,
      });
      worker.vars.TOKEN = token;
      // Miniflare supplies a different virtual version to each request.
      delete worker.version_metadata;
      version = randomUUID();
      worker.vars.CF_VERSION_METADATA = { id: version };
      harness = createTestHarness({ root: dir, workers: [{ config: worker }] });
      await harness.listen();
    }

    async function dispatch(step) {
      const options = {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: {
          authorization: `Bearer ${token}`,
          "if-match": version,
          "x-candidate": plan.head,
          "x-run": run,
        },
      };
      const response = harness
        ? await harness.fetch("/" + step, options)
        : await fetch(plan.origin + "/" + step, options);
      assert.equal(response.status, 200);
      same(await readResponseJson(response), { version, sha: plan.head, run, step });
    }
    const [instance] = await source`select datname as db, pg_get_userbyid(datdba) as owner,
      current_setting('retention.run',true) as run,
      (select count(*)::int from pg_tables where schemaname not in ('pg_catalog','information_schema')) as tables
      from pg_database where datname = current_database() and not datistemplate
      and exists (select from pg_roles where rolname=${login} and rolcanlogin
        and not (rolsuper or rolinherit or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls))`;
    same(instance, { db, owner: "agent_test", run, tables: 0 });
    await dispatch("ready");
    // Refuse a Worker reaching a different cluster, even with matching names.
    const [probe] = await admin`select sum(calls)::int as requests from pg_stat_statements
      where userid='two_web_app'::regrole and dbid=(select oid from pg_database where datname=${db})
        and query like 'select current_database() as db, current_user as role,%'`;
    assert.equal(probe.requests, 1);
    if (!local) cleanup.push(dropSource, dropLogin);
    console.log(
      `${local ? "LOCAL rehearsal" : "HOSTED drill"} ${plan.head} ${run} version ${version} role two_web_app`,
    );
    await initialize(source);
    await seed(source);
    const before = await snapshot(db);
    const original = await snapshot(db, true);
    async function check(step, lists, emails = lists) {
      await dispatch(step);
      const [stats] = await admin`select
        coalesce(sum(calls) filter(where query like '%removed_editions%'),0)::int as lists,
        coalesce(sum(calls) filter(where query like '%delete from member_alert_emails%'),0)::int as emails,
        coalesce(sum(calls) filter(where query like '%pg_try_advisory_xact_lock%'),0)::int as flights
        from pg_stat_statements where userid='two_web_app'::regrole
        and dbid=(select oid from pg_database where datname=${db})`;
      flights++;
      assert.equal(stats.flights, flights);
      assert.equal(stats.lists, lists);
      assert.equal(stats.emails, emails);
      return snapshot(db);
    }
    // A nonempty pass also issues a final empty batch. Both off checks must
    // leave the cumulative account query counts unchanged.
    let flights = 0;
    same(before, await check("off", 0));
    const restore = backup(db, join(dir, "before.dump"));
    const after = await check("on", 2);
    verify(before, after, "native");
    same(after, await check("on", 3));
    console.log(
      "PASS default off, committed removal of 1 edition, 2 wishlists and 1 alert address, protected rows and repeat",
    );
    await seedBoundary(source);
    const boundary = await snapshot(db);
    same(boundary, await check("again", 3));
    const edge = await check("boundary", 5, 4);
    verify(boundary, edge, "boundary");
    same(edge, await check("boundary", 6, 5));
    console.log("PASS disabled again, leap-day boundary and repeat");
    await admin`create database ${admin(fresh)} template template0`;
    cleanup.unshift(() => admin`drop database ${admin(fresh)} with (force)`);
    restore(fresh);
    same(original, await snapshot(fresh, true));
    same(edge, await snapshot(db));
    console.log(
      `PASS verified archive restored to a fresh database, all rows and sequence positions matched across ${Object.keys(original).length} relations`,
    );
    // Roll back in the documented order. An older issuer saves no date, so once the
    // switch is on again only the interruption keeps the dated members now overdue.
    same(edge, await check("again", 6, 5));
    await interrupt(source);
    const stopped = await snapshot(db);
    same(stopped, await check("on", 7, 6));
    console.log("PASS interruption recorded with cleanup off, overdue and undated rows kept");
  } finally {
    try {
      let failed = false;
      for (const close of [() => harness?.close(), () => source.end({ timeout: 1 }), ...cleanup]) {
        try {
          await close();
        } catch {
          failed = true;
        }
      }
      assert(!failed);
      if (cleanup.length) {
        const [left] = await admin`select exists(select from pg_roles where rolname=${login}) or
          exists(select from pg_database where datname in (${db},${fresh})) as remains`;
        assert(!left.remains);
      }
    } finally {
      await Promise.all([admin.end({ timeout: 1 }), rm(dir, { recursive: true, force: true })]);
    }
    if (cleanup.length) console.log("PASS run databases, login and scratch removed");
  }
}

drill().catch(() => {
  console.error("Retention drill refused or failed. Check admission, phase and teardown.");
  process.exitCode = 1;
});
