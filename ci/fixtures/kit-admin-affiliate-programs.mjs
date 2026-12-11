import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import postgres from "postgres";
import { FIXTURE_SECRETS, SESSION_COOKIE } from "../parity/fixture.mjs";

const index = "/admin/affiliate-programs";
const store = "2game";
const update = `${index}/${store}`;
const originalTag = "synthetic-old-tag";
const nextTag = "synthetic-new-tag";
const template = { utm_source: "two", utm_medium: "deals" };
const patch = JSON.stringify({ enabled: true, affiliate_tag: nextTag, utm_template: template });
const readRoute = "admin.affiliate-programs.index";
const writeRoute = "admin.affiliate-programs.update";
const fixtureOrigin = "x-fixture-affiliate-origin";
const fixtureEmber = "x-fixture-affiliate-ember";

export async function prepareAffiliateProgramsFixture(worker, scratch) {
  const entry = join(scratch, "kit-affiliates.mjs");
  // Reach the Admin/Ember host checks through the installed Worker while the
  // actual transport and database remain on loopback.
  await writeFile(
    entry,
    `import { withEnv } from "cloudflare:workers";
import worker from ${JSON.stringify(worker)};
export default {
  fetch(request, env, context) {
    const appUrl = request.headers.get(${JSON.stringify(fixtureOrigin)});
    if (!appUrl) return worker.fetch(request, env, context);
    const incoming = new URL(request.url);
    const url = new URL(incoming.pathname + incoming.search, appUrl);
    const forwarded = new Request(url, request);
    const bindings = {
      ...env, APP_URL: appUrl,
      KIT_ROUTE_EMBER_PAGES: forwarded.headers.get(${JSON.stringify(fixtureEmber)}),
    };
    forwarded.headers.delete(${JSON.stringify(fixtureOrigin)});
    forwarded.headers.delete(${JSON.stringify(fixtureEmber)});
    forwarded.headers.set("host", url.host);
    return withEnv(bindings, () => worker.fetch(forwarded, bindings, context));
  },
};\n`,
  );
  return entry;
}

async function assertAffiliateOriginRules(kit) {
  const apex = "https://togetherweown.com";
  const isolated = "https://two-web-kit-cutover-proof-1-1.affiliates.workers.dev";
  for (const [origin, ember, method, path, owned] of [
    ["https://next.togetherweown.com", "false", "HEAD", index, true],
    [apex, "false", "GET", index, false],
    [apex, "true", "GET", index, true],
    [isolated, "false", "PATCH", update, false],
    [isolated, "true", "PATCH", update, true],
    ["https://other.invalid", "true", "GET", index, false],
    [isolated, "true", "PATCH", `${update}/`, false],
    [isolated, "true", "POST", update, false],
  ]) {
    const response = await fetch(kit.origin + path, {
      method,
      headers: {
        [fixtureOrigin]: origin,
        [fixtureEmber]: ember,
        origin,
        "content-type": "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const label = `${origin} Ember=${ember} ${method} ${path}`;
    assert.equal(response.headers.get("x-two-renderer"), owned ? "kit" : null, label);
    if (path === index || (method === "PATCH" && path === update))
      assert.equal(response.status, method === "PATCH" ? 401 : 302, label);
    await response.body?.cancel();
  }
}

export async function assertKitAdminAffiliatePrograms({ kit, fallback, hono, databaseUrl }) {
  // The caller has already checked that this is the disposable loopback database.
  const sql = postgres(databaseUrl, { max: 1 });
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const [moderator, member] = [String(actor), String(actor + 1n)];
  const workers = [kit, fallback, hono];
  const addresses = ["198.51.100.91", "198.51.100.92", "198.51.100.93"];
  const buckets = addresses.map((ip) => `admin-write:${ip}`);
  const extraStores = Array.from({ length: 100 }, (_, i) => `zz-affiliate-fixture-${actor}-${i}`);
  let original;

  async function session(id, isModerator, expired = false) {
    const token = `two_${randomBytes(32).toString("base64url")}`;
    const hash = createHash("sha256").update(token).digest("hex");
    await sql`insert into web_sessions
      (token_hash, status_hash, user_id, username, member, moderator, expires_at, roles_checked_at)
      values (${hash}, ${hash}, ${id}, 'Synthetic affiliate settings', true, ${isModerator},
        now() + make_interval(mins => ${expired ? -1 : 60}), now())`;
    const cookie = await generateSignedCookie(
      SESSION_COOKIE,
      token,
      FIXTURE_SECRETS.SESSION_SECRET,
      { path: "/", secure: true },
    );
    return cookie.split(";", 1)[0];
  }

  async function listFromDb() {
    return [
      ...(await sql`select store_key as "storeKey", name, network,
      affiliate_tag as "affiliateTag", utm_template as "utmTemplate", enabled,
      updated_at as "updatedAt", link_method as "linkMethod", param_name as "paramName",
      link_template as "linkTemplate", product_hosts as "productHosts"
      from store_affiliate_configs order by store_key limit 100`),
    ];
  }

  async function readAudits() {
    return [
      ...(await sql`select viewer_discord_id, viewer_user_id, resource, action,
      subject_user_ids, subject_count from member_data_access_logs
      where route = ${readRoute} and viewer_discord_id in ${sql([moderator, member])} order by id`),
    ];
  }

  async function writeAudits() {
    return [
      ...(await sql`select subject_type, subject_id, properties from activity_log
      where causer_id = ${moderator} and description = ${writeRoute} order by id`),
    ];
  }

  async function rejectAudits(run) {
    // Refuse only new receipts for these two routes and restore both tables
    // even if a request or assertion fails.
    await sql.begin(async (tx) => {
      await tx`alter table member_data_access_logs add constraint fixture_affiliate_read_audit_failure
        check (route <> 'admin.affiliate-programs.index') not valid`;
      await tx`alter table activity_log add constraint fixture_affiliate_write_audit_failure
        check (description <> 'admin.affiliate-programs.update') not valid`;
    });
    try {
      await run();
    } finally {
      await sql.begin(async (tx) => {
        await tx`alter table member_data_access_logs drop constraint fixture_affiliate_read_audit_failure`;
        await tx`alter table activity_log drop constraint fixture_affiliate_write_audit_failure`;
      });
    }
  }

  try {
    await assertAffiliateOriginRules(kit);
    [original] = await sql`select affiliate_tag, utm_template, enabled, updated_at::text
      from store_affiliate_configs where store_key = ${store}`;
    assert.ok(original, "2game is seeded by the disposable DB migrations");
    await sql`insert into store_affiliate_configs (store_key, name, network)
      select key, 'Synthetic store', 'direct' from unnest(${extraStores}::text[]) as fixture(key)`;
    const signedMember = await session(member, false);
    const expired = await session(moderator, true, true);
    for (const [i, worker] of workers.entries()) {
      const owned = worker === kit;
      const bucket = buckets[i];
      let signedModerator = await session(moderator, true);
      const hits = async () => {
        const [{ count }] =
          await sql`select count(*)::int from web_throttle_hits where bucket = ${bucket}`;
        return count;
      };
      async function send(path, status, options = {}, expectedOwner = owned) {
        const response = await fetch(worker.origin + path, {
          ...options,
          headers: {
            accept: "application/json",
            cookie: signedModerator,
            "cf-connecting-ip": addresses[i],
            ...options.headers,
          },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        const label = `${worker.name} ${options.method ?? "GET"} ${path}`;
        assert.equal(response.status, status, label);
        assert.equal(response.headers.get("x-two-renderer"), expectedOwner ? "kit" : null, label);
        assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/, label);
        assert.equal(response.headers.get("etag"), null, label);
        assert.ok(response.headers.get("x-request-id"), label);
        const renewed = response.headers
          .getSetCookie()
          .find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));
        if (renewed) signedModerator = renewed.split(";", 1)[0];
        const text = await response.text();
        if (status !== 200) assert.doesNotMatch(text, /synthetic-(?:old|new)-tag/, label);
        return { headers: response.headers, text };
      }
      async function save(
        status,
        {
          path = update,
          body = patch,
          origin = worker.origin,
          headers = {},
          expectedOwner = owned,
        } = {},
      ) {
        return send(
          path,
          status,
          {
            method: "PATCH",
            body,
            headers: { ...(origin && { origin }), "content-type": "application/json", ...headers },
          },
          expectedOwner,
        );
      }
      async function refuse(status, code, options) {
        const { headers, text } = await save(status, options);
        const { error, request_id } = JSON.parse(text);
        assert.equal(error, code);
        assert.equal(request_id, headers.get("x-request-id"));
      }

      await sql`update store_affiliate_configs set affiliate_tag = ${originalTag}, utm_template = null,
        enabled = false where store_key = ${store}`;
      const before = await listFromDb();
      const readsBefore = await readAudits();
      const writesBefore = await writeAudits();
      for (const cookie of ["", expired]) {
        const guest = await send(index, 302, { headers: { cookie } });
        assert.equal(guest.headers.get("location"), "/auth/discord");
        const response = await save(401, { headers: { cookie } });
        assert.equal(JSON.parse(response.text).recovery, "/auth/recover?next=%2Fadmin");
      }
      const denied = await send(index, 403, {
        headers: { cookie: signedMember, accept: "text/html" },
      });
      assert.match(denied.headers.get("content-type") ?? "", /^text\/html\b/);
      await refuse(403, "cross_origin", {
        headers: { origin: "https://foreign.invalid", "sec-fetch-site": "same-origin", cookie: "" },
      });
      await refuse(403, "cross_origin", { origin: "" });
      await save(403, { headers: { cookie: signedMember } });
      await refuse(404, "not_found", { path: `${index}/2GAME` });
      await refuse(415, "unsupported_media_type", { headers: { "content-type": "text/plain" } });
      for (const body of [
        "{",
        "[]",
        "{}",
        '{"enabled":"true"}',
        '{"utm_template":{"other":"x"}}',
      ]) {
        await refuse(400, "invalid", { body });
      }
      const padded = patch.padEnd(4096);
      const overCap = await save(413, { body: `${padded} ` });
      assert.equal(JSON.parse(overCap.text).reason, "payload_too_large");
      assert.equal(await hits(), 0, "refusal, cap and validation precede quota");
      assert.deepEqual(await listFromDb(), before);
      assert.deepEqual(await readAudits(), readsBefore);
      assert.deepEqual(await writeAudits(), writesBefore);

      const read = await send(`${index}?sort=ignored`, 200, { headers: { accept: "text/html" } });
      assert.match(read.headers.get("content-type") ?? "", /^application\/json\b/);
      assert.equal(before.length, 100, "the fixture has enough stores to exercise the list cap");
      assert.ok(
        read.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)),
      );
      assert.deepEqual(JSON.parse(read.text), { programs: JSON.parse(JSON.stringify(before)) });
      const head = await send(index, 200, { method: "HEAD" });
      assert.equal(head.text, "");
      const receipt = {
        viewer_discord_id: moderator,
        viewer_user_id: moderator,
        resource: "store_affiliate_configs",
        action: "list",
        subject_user_ids: [],
        subject_count: 0,
      };
      assert.deepEqual(await readAudits(), [...readsBefore, receipt, receipt]);

      await rejectAudits(async () => {
        const { headers, text } = await send(index, 503);
        assert.ok(headers.get("retry-after"));
        assert.equal(JSON.parse(text).error, "db_unavailable");
        await save(500);
      });
      assert.deepEqual(await readAudits(), [...readsBefore, receipt, receipt]);
      assert.deepEqual(await listFromDb(), before, "a failed append rolls back the locked update");
      assert.deepEqual(await writeAudits(), writesBefore);
      assert.equal(await hits(), 1);

      const saved = await save(200, {
        body: padded,
        origin: "",
        headers: { "sec-fetch-site": "same-origin" },
      });
      const after = await listFromDb();
      const program = after.find(({ storeKey }) => storeKey === store);
      assert.deepEqual(program, {
        ...before.find(({ storeKey }) => storeKey === store),
        enabled: true,
        affiliateTag: nextTag,
        utmTemplate: template,
        updatedAt: program.updatedAt,
      });
      assert.deepEqual(JSON.parse(saved.text), { program: JSON.parse(JSON.stringify(program)) });
      const audit = {
        subject_type: "StoreAffiliateConfig",
        subject_id: store,
        properties: {
          affiliateTag: { before: true, after: true },
          enabled: { before: false, after: true },
          utmTemplate: { before: null, after: template },
        },
      };
      assert.deepEqual(await writeAudits(), [...writesBefore, audit]);
      const replay = await save(200, {
        body: JSON.stringify({
          enabled: true,
          affiliate_tag: nextTag,
          utm_template: { utm_medium: "deals", utm_source: "two" },
        }),
      });
      assert.equal(replay.text, saved.text);
      assert.deepEqual(await listFromDb(), after);
      assert.deepEqual(await writeAudits(), [...writesBefore, audit]);
      assert.equal(await hits(), 3);

      await sql`insert into web_throttle_hits (bucket) select ${bucket} from generate_series(1, 27)`;
      // The encoded selector stays in Hono and sees the same exhausted bucket.
      await save(429);
      await save(429, { path: `${index}/%32game`, expectedOwner: false });
      await refuse(400, "invalid", { body: "{" });
      assert.equal(await hits(), 30);
      assert.deepEqual(await listFromDb(), after);
      assert.deepEqual(await writeAudits(), [...writesBefore, audit]);
    }
    console.log("PASS installed Admin affiliate list audit, update, rollback, quota and replay");
  } finally {
    try {
      if (original) {
        await sql`delete from store_affiliate_configs where store_key in ${sql(extraStores)}`;
        await sql`update store_affiliate_configs
          set affiliate_tag = ${original.affiliate_tag}, utm_template = ${original.utm_template},
            enabled = ${original.enabled}, updated_at = ${original.updated_at}::timestamptz
          where store_key = ${store}`;
      }
      await sql`delete from web_session_grace where user_id in ${sql([moderator, member])}`;
      await sql`delete from web_sessions where user_id in ${sql([moderator, member])}`;
      await sql`delete from web_throttle_hits where bucket in ${sql(buckets)}`;
      // Access and activity receipts are append-only in the disposable DB.
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
}
