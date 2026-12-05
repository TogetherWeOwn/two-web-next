import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateSignedCookie } from "hono/cookie";
import { parse } from "parse5";
import postgres from "postgres";
import { newEventKey } from "../../src/admin/validation-event-keys.ts";
import { attr, elements, submittedFields } from "../../test/helpers/kit-edit-controls.ts";
import { EMBER_CUTOVER_VARS } from "../kit-cutover-evidence.mjs";
import { STAGING_ORIGIN } from "../operator-constants.mjs";
import { FIXTURE_SECRETS, SESSION_COOKIE } from "../parity/fixture.mjs";
import {
  parseRenderedPage,
  renderedAttribute,
  renderedElements,
  renderedText,
} from "../rendered-page.mjs";
import {
  assertKitAdminAffiliatePrograms,
  prepareAffiliateProgramsFixture,
} from "./kit-admin-affiliate-programs.mjs";
import {
  assertEventCancellation,
  cancellationDirectIp,
  cancellationFormIp,
} from "./kit-admin-cancellation.mjs";
import { assertAdminDuplicateServing, duplicateIp } from "./kit-admin-duplicate.mjs";

const editor = "/admin/events/new";
const legacyCreate = "/admin/events/create";
const operator = "/admin/ops-overrides";
const html = { accept: "text/html" };
const publishFormIp = "192.0.2.198";
const publishDirectIp = "192.0.2.197";
const directActionQuery = "?/unsupported";
const lifecycleIps = {
  publish: { native: publishFormIp, direct: publishDirectIp },
  cancel: { native: cancellationFormIp, direct: cancellationDirectIp },
};

export async function prepareAdminFixture(worker, entry) {
  const bot = "https://fixture-operator-bot.invalid";
  const affiliateWorker = await prepareAffiliateProgramsFixture(worker, dirname(entry));
  const recurringProbe = fileURLToPath(
    new URL("./kit-admin-recurring-create-worker.mjs", import.meta.url),
  );
  await writeFile(
    entry,
    `
import worker from ${JSON.stringify(affiliateWorker)};
import { env, withEnv } from "cloudflare:workers";
import { withRecurringCreateProbe } from ${JSON.stringify(recurringProbe)};
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (input !== ${JSON.stringify(`${bot}/ops/config`)}) return transport(input, init);
  if (init?.method !== "GET" || init.redirect !== "manual" ||
      new Headers(init.headers).get("authorization") !== "Bearer " + env.OPS_CONTROL_TOKEN) {
    return new Response(null, { status: 403 });
  }
  return Response.json({ epoch: 42, overrides: { label: "Fixture operator value" },
    baseline: {}, enforcement: "fixture" });
};
const admin = withRecurringCreateProbe(worker);
export default {
  ...admin,
  fetch(request, bindings, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/") {
      const home = {
        ...bindings,
        DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
      };
      return withEnv(home, () => admin.fetch(request, home, ctx));
    }
    return admin.fetch(request, bindings, ctx);
  },
};

`,
  );
  return {
    KIT_ROUTE_ADMIN: "true",
    KIT_PARITY_FIXTURE_ADMIN_DASHBOARD: "true",
    KIT_PARITY_FIXTURE_EVENT_DETAIL: "true",
    BOT_ENDPOINT_URL: bot,
    OPS_CONTROL_TOKEN: FIXTURE_SECRETS.OPS_CONTROL_TOKEN,
  };
}

export async function prepareAdminLifecycleFixture(worker, entry) {
  const postgresEntry = fileURLToPath(import.meta.resolve("postgres"));
  await writeFile(
    entry,
    `import { AsyncLocalStorage } from "node:async_hooks";
import { withEnv } from "cloudflare:workers";
import postgres from ${JSON.stringify(postgresEntry)};
import inner from ${JSON.stringify(worker)};

const ips = ${JSON.stringify(lifecycleIps)};
const cancellations = new AsyncLocalStorage();
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const capture = cancellations.getStore();
  if (capture) {
    capture.unexpectedHttp = true;
    throw new Error("Unexpected outbound HTTP during fixture cancellation");
  }
  return transport(input, init);
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const match = /^\\/admin\\/events\\/([A-Za-z0-9_-]+)\\/(publish|cancel)$/.exec(url.pathname);
    if (request.method !== "POST" || !match) {
      return inner.fetch(request, env, ctx);
    }
    const [, key, action] = match;
    // Keep the real shared Postgres throttle, with a client for each action and ingress.
    const input = new Request(request);
    input.headers.set("cf-connecting-ip", url.search === ${JSON.stringify(directActionQuery)}
      ? ips[action].direct : ips[action].native);
    const attempts = [];
    const bindings = { ...env, SYNC_EVENT_QUEUE: {
      async send(message, options) {
        const receipt = { message, delay: options?.delaySeconds, committed: null };
        attempts.push(receipt);
        // A separate connection sees only committed event and audit rows.
        const sql = postgres(env.DATABASE_URL, { max: 1 });
        try {
          const [row] = await sql\`
            select status, (select jsonb_agg(jsonb_build_object(
              'description', description, 'causer_id', causer_id::text, 'properties', properties))
              from activity_log where subject_type = 'Event' and subject_id = \${key}) as audit
            from events where event_key = \${key}
          \`;
          receipt.committed = row ?? null;
        } finally {
          await sql.end({ timeout: 1 });
        }
      },
    }};
    const capture = { unexpectedHttp: false };
    const run = () => withEnv(bindings, () => inner.fetch(input, bindings, ctx));
    const response = action === "cancel" ? await cancellations.run(capture, run) : await run();
    if (capture.unexpectedHttp) throw new Error("Fixture cancellation attempted outbound HTTP");
    const headers = new Headers(response.headers);
    headers.set("x-fixture-" + action + "-queue", JSON.stringify(attempts));
    return new Response(response.body, { status: response.status, headers });
  },
};\n`,
  );
  return entry;
}

export async function assertFeaturedUnpublishParity({ kit, off, hono, databaseUrl }) {
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const ip = "192.0.2.188";
  const bucket = `admin-write:${ip}`;
  const title = `Fixture featured withdrawal ${moderatorId}`;
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const moderator = await session(sql, moderatorId, true);
    const member = await session(sql, memberId, false);
    const expired = await session(sql, moderatorId, true, undefined, -1);
    const [{ id: kitId }, { id: fallbackId }, { id: honoId }, { id: kitDirectId }] = await sql`
      insert into featured_contents (title, is_published, created_by, updated_at)
      values (${title + " Kit"}, true, ${moderatorId}, '2020-01-01'),
             (${title + " fallback"}, true, ${moderatorId}, '2020-01-01'),
             (${title + " Hono"}, true, ${moderatorId}, '2020-01-01'),
             (${title + " Direct Kit"}, true, ${moderatorId}, '2020-01-01') returning id
    `;
    const listPath = "/admin/featured";
    const recovery = "/auth/recover?next=%2Fadmin%2Ffeatured";
    const action = (id) => `${listPath}/${id}/unpublish`;
    const list = await visit(kit, `${listPath}?q=${encodeURIComponent(title)}`, 200, {
      headers: { ...html, cookie: moderator },
    });
    assert.ok(list.text.includes(`method="post" action="${action(kitId)}"`));
    assert.ok(list.text.includes(`method="post" action="${action(fallbackId)}"`));
    const cookie = renewedModerator(list.headers);
    const form = {
      method: "POST",
      headers: { ...html, cookie, "cf-connecting-ip": ip, "x-forwarded-for": ip },
      body: new URLSearchParams(),
    };
    const json = {
      ...form,
      headers: { ...form.headers, "content-type": "application/json" },
      body: "{}",
    };

    async function snapshot(id) {
      const [row] = await sql`
        select title, is_published, updated_at::text from featured_contents where id = ${id}
      `;
      const receipts = await sql`
        select id, causer_id, description, properties from activity_log
        where subject_type = 'FeaturedContent' and subject_id = ${String(id)} order by id
      `;
      return { row, receipts: [...receipts] };
    }

    async function throttleHits() {
      const [row] =
        await sql`select count(*)::int as hits from web_throttle_hits where bucket = ${bucket}`;
      return row.hits;
    }

    const homepage = () => visit(kit, "/", 200, { headers: html });
    const witness = `Refreshed homepage fixture ${moderatorId}`;

    // Run the extra direct withdrawal before the native case warms the Kit cache.
    for (const [target, id, direct] of [
      [kit, kitDirectId, true],
      [kit, kitId],
      [off, fallbackId],
      [hono, honoId],
    ]) {
      const owned = target === kit;
      const checkCache = id === kitId;
      if (checkCache) {
        const warm = await homepage();
        assert.ok(warm.text.includes(title + " Kit"), "the homepage caches the published Kit slot");
        assert.ok(warm.text.includes(title + " fallback"));
        // Change a second slot through SQL so only a cache refresh reveals its new body.
        await sql`update featured_contents set body = ${witness} where id = ${fallbackId}`;
      }
      const path = action(id);
      const before = await snapshot(id);
      assert.equal(before.row.is_published, true);
      assert.deepEqual(before.receipts, []);
      const denied = await visit(target, path, 403, {
        ...form,
        owned,
        headers: { ...html, cookie: member },
      });
      assert.match(denied.text, /You do not have access to this/);
      assert.equal(denied.headers.getSetCookie().length, 0);
      const guest = await visit(target, path, 303, {
        ...form,
        owned,
        headers: { ...html, referer: `${target.origin}${listPath}` },
      });
      assert.equal(guest.headers.get("location"), recovery);
      assert.equal(guest.headers.getSetCookie().length, 1);
      const expiredForm = await visit(target, path, 303, {
        ...form,
        owned,
        headers: { ...form.headers, cookie: expired, referer: `${target.origin}${listPath}` },
      });
      assert.equal(expiredForm.headers.get("location"), recovery);
      assert.equal(expiredForm.headers.getSetCookie().length, 1);
      assert.match(expiredForm.headers.getSetCookie()[0], /^__Host-two_expired_write=/);
      const expiredJson = await visit(target, path + directActionQuery, 401, {
        ...json,
        owned,
        headers: { ...json.headers, cookie: expired, referer: `${target.origin}${listPath}` },
      });
      assert.deepEqual(JSON.parse(expiredJson.text), {
        error: "unauthenticated",
        recovery,
        request_id: expiredJson.headers.get("x-request-id"),
      });
      assert.equal(expiredJson.headers.get("location"), null);
      assert.equal(expiredJson.headers.getSetCookie().length, 0);
      const wrongMethod = await visit(target, path, 404, {
        method: "PUT",
        owned: false,
        headers: form.headers,
      });
      assert.equal(wrongMethod.headers.get("location"), null);
      await visit(target, path, 403, {
        ...form,
        owned,
        headers: { ...form.headers, origin: "https://fixture-cross-origin.invalid" },
      });
      const hits = await throttleHits();
      await visit(target, path, 413, {
        ...form,
        owned,
        body: new URLSearchParams({ pad: "x".repeat(4093) }),
      });
      assert.equal(await throttleHits(), hits, "an oversized form does not spend throttle");

      for (const invalidId of [`0${id}`, "2147483648"]) {
        const invalid = await visit(target, action(invalidId), 404, { ...form, owned });
        assert.match(invalid.text, /Featured content not found/);
      }

      if (checkCache) {
        await sql.begin(async (tx) => {
          await tx`select id from featured_contents where id = ${id} for update`;
          const busy = await visit(target, path, 503, { ...form, owned });
          assert.equal(busy.headers.get("location"), null);
          assert.doesNotMatch(busy.text, /55P03|57014|select.+featured_contents/i);
        });
        const held = await homepage();
        assert.ok(held.text.includes(before.row.title), "a failed write leaves the slot visible");
        assert.ok(!held.text.includes(witness), "a failed write leaves the warm cache intact");
      }
      assert.deepEqual(
        await snapshot(id),
        before,
        "refused requests leave the row and audit untouched",
      );

      const hitsBeforeSave = await throttleHits();
      const submission = direct
        ? json
        : { ...form, body: new URLSearchParams({ pad: "x".repeat(4092) }) };
      const saved = await visit(target, direct ? path + directActionQuery : path, 303, {
        ...submission,
        owned,
      });
      assert.equal(saved.headers.get("location"), listPath);
      assert.equal(saved.headers.getSetCookie().length, 0);
      assert.equal(await throttleHits(), hitsBeforeSave + 1, "an accepted POST spends throttle");
      const after = await snapshot(id);
      assert.equal(after.row.title, before.row.title);
      assert.equal(after.row.is_published, false);
      assert.notEqual(after.row.updated_at, before.row.updated_at);
      assert.deepEqual(
        after.receipts.map(({ id: _id, ...receipt }) => receipt),
        [
          {
            causer_id: moderatorId,
            description: `unpublished featured content ${before.row.title}`,
            properties: { isPublished: { before: true, after: false } },
          },
        ],
      );
      if (checkCache) {
        const refreshed = await homepage();
        assert.ok(!refreshed.text.includes(before.row.title), "commit retires the cached slot");
        assert.ok(refreshed.text.includes(witness), "the cache refresh reads the other slot");
      }
      const repeated = await visit(target, path, 303, { ...(direct ? form : json), owned });
      assert.equal(repeated.headers.get("location"), listPath);
      assert.deepEqual(
        await snapshot(id),
        after,
        "stale replay leaves the saved version and audit intact",
      );
    }

    const committed = await snapshot(kitId);
    const fallback = await visit(off, action(kitId), 303, { ...form, owned: false });
    assert.equal(fallback.headers.get("location"), listPath);
    assert.deepEqual(
      await snapshot(kitId),
      committed,
      "Hono fallback preserves the Kit mutation and audit",
    );

    await sql`delete from featured_contents where id = ${honoId} and created_by = ${moderatorId}`;
    const missing = await snapshot(honoId);
    assert.equal(missing.row, undefined);
    for (const target of [kit, off, hono]) {
      const refused = await visit(target, action(honoId), 404, { ...form, owned: target === kit });
      assert.match(refused.text, /Featured content not found/);
      assert.equal(refused.headers.get("location"), null);
    }
    assert.deepEqual(await snapshot(honoId), missing, "missing target cannot add an audit row");
  } finally {
    try {
      // Audit rows are append-only. The hosted job discards the disposable database.
      await sql`delete from featured_contents where created_by = ${moderatorId}`;
      await sql`delete from web_sessions where user_id in (${moderatorId}, ${memberId})`;
      await sql`delete from web_throttle_hits where bucket = ${bucket}`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log(
    "PASS installed Worker featured unpublish native and direct withdrawals, recovery, cap, bounded write, audit, cache retirement, replay, and Hono fallback",
  );
}

export function renewedModerator(headers) {
  const cookie = headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cookie, "the response refreshes the shared moderator bearer");
  return cookie.split(";", 1)[0];
}

export async function session(
  sql,
  userId,
  moderator,
  secret = FIXTURE_SECRETS.SESSION_SECRET,
  expiresInMinutes = 60,
) {
  const token = `two_${randomBytes(32).toString("base64url")}`;
  const hash = createHash("sha256").update(token).digest("hex");
  await sql`
    insert into web_sessions
      (token_hash, status_hash, user_id, username, member, moderator, expires_at, roles_checked_at)
    values (${hash}, ${hash}, ${userId}, 'Fixture admin serving', true, ${moderator},
      now() + make_interval(mins => ${expiresInMinutes}), now())
  `;
  const cookie = await generateSignedCookie(SESSION_COOKIE, token, secret, {
    path: "/",
    secure: true,
  });
  return cookie.split(";", 1)[0];
}

export async function visit(
  worker,
  path,
  status,
  { method = "GET", headers, body, owned = true, noStore = true } = {},
) {
  const label = `${worker.name} ${method} ${path.split("?")[0]}`;
  const response = await fetch(`${worker.origin}${path}`, {
    method,
    redirect: "manual",
    headers: { origin: worker.origin, ...worker.headers, ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(response.status, status, label);
  assert.equal(response.headers.get("x-two-renderer"), owned ? "kit" : null, label);
  if (noStore) assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/, label);
  assert.ok(response.headers.get("x-request-id"), label);
  assert.match(response.headers.get("content-security-policy") ?? "", /form-action 'self'/, label);
  if (method === "HEAD") assert.equal(text.length, 0, label);
  return { headers: response.headers, text };
}

async function assertActivityLogReadParity({ kit, off, databaseUrl }) {
  const path = "/admin/activity-log";
  const pageSize = 50;
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const subject = `Fixture activity & ${moderatorId}`;
  const filters = { subject, causer: moderatorId };
  const sql = postgres(databaseUrl, { max: 1 });
  let seededIds = [];

  function row(index) {
    return {
      description: `Synthetic activity ${index}`,
      subject_type: "FixtureActivity",
      subject_id: subject,
      causer_id: moderatorId,
      created_at: new Date(Date.UTC(2000, 0, 1, 0, 0, index === 1 ? 0 : index)),
    };
  }

  async function readPage(target, href, cookie, owned, page, expectedRows) {
    const label = `${target.name} activity page ${page}`;
    const { headers, text } = await visit(target, href, 200, {
      owned,
      headers: { ...html, cookie },
    });
    const cache = headers.get("cache-control") ?? "";
    assert.deepEqual(
      cache
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .sort(),
      ["no-store", "private"],
      label,
    );
    const doc = parseRenderedPage(text);
    const table = [...renderedElements(doc, { tag: "table" })].find(
      (node) => renderedAttribute(node, "data-testid") === "activity-log-table",
    );
    assert.ok(table, `${label}: activity table`);
    const [body] = renderedElements(table, { tag: "tbody" });
    assert.ok(body, `${label}: activity rows`);
    const rows = [...renderedElements(body, { tag: "tr" })].map((entry) => {
      const cells = [...renderedElements(entry, { tag: "td" })];
      assert.equal(cells.length, 4, label);
      const [time] = renderedElements(cells[2], { tag: "time" });
      assert.ok(time, `${label}: activity instant`);
      return [
        renderedText(cells[0]).trim(),
        renderedText(cells[1]).trim(),
        renderedAttribute(time, "datetime"),
        renderedText(cells[3]).trim(),
      ];
    });
    assert.deepEqual(
      rows,
      expectedRows.map((entry) => [
        entry.causer_id,
        entry.description,
        entry.created_at.toISOString(),
        `${entry.subject_type} ${entry.subject_id}`,
      ]),
      `${label}: exactly the matching activities in newest-first order`,
    );

    const pager = [...renderedElements(doc, { tag: "nav" })].find(
      (node) => renderedAttribute(node, "aria-label") === "Activity pages",
    );
    assert.ok(pager, `${label}: activity pagination`);
    const [pageLabel] = renderedElements(pager, { tag: "span" });
    assert.ok(pageLabel, `${label}: page label`);
    assert.equal(renderedText(pageLabel).trim(), `Page ${page}`, label);
    const links = [...renderedElements(pager, { tag: "a" })];
    assert.equal(links.length, 1, `${label}: one direction is available`);
    const direction = page === 1 ? "next" : "prev";
    assert.equal(renderedAttribute(links[0], "rel"), direction, label);
    const destination = new URL(renderedAttribute(links[0], "href"), target.origin);
    assert.equal(destination.origin, target.origin, label);
    assert.equal(destination.pathname, path, label);
    assert.deepEqual(
      [...destination.searchParams].sort(),
      Object.entries({ ...filters, page: page === 1 ? "2" : "1" }).sort(),
      `${label}: ${direction} preserves both filters`,
    );
    return { href: destination.pathname + destination.search, cookie: renewedModerator(headers) };
  }

  try {
    const matching = Array.from({ length: pageSize + 1 }, (_, index) => row(index));
    // The oldest two share an instant at the page boundary. Insert the second
    // one last so its higher ID breaks the tie, and reverse the remaining insert
    // order to distinguish chronological ordering from ID ordering.
    const inserts = [
      matching[0],
      ...matching.slice(2).reverse(),
      { ...row(pageSize + 1), subject_id: `Different fixture ${moderatorId}` },
      { ...row(pageSize + 2), causer_id: String(actor + 1n) },
      matching[1],
    ];
    const inserted = await sql`
      insert into activity_log ${sql(inserts, "description", "subject_type", "subject_id", "causer_id", "created_at")}
      returning id
    `;
    seededIds = inserted.map(({ id }) => id);
    const newestFirst = matching.toReversed();
    const first = `${path}?${new URLSearchParams(filters)}`;
    for (const [target, owned] of [
      [kit, true],
      [off, false],
    ]) {
      const cookie = await session(sql, moderatorId, true);
      const next = await readPage(target, first, cookie, owned, 1, newestFirst.slice(0, pageSize));
      await readPage(target, next.href, next.cookie, owned, 2, newestFirst.slice(pageSize));
    }
  } finally {
    try {
      await sql.begin(async (tx) => {
        await tx`delete from web_session_grace where user_id = ${moderatorId}`;
        await tx`delete from web_sessions where user_id = ${moderatorId}`;
        if (seededIds.length) {
          // The historical synthetic rows qualify for ordinary retention cleanup.
          // The hosted job discards the new, append-only access receipts with its database.
          const removed =
            await tx`delete from activity_log where id in ${tx(seededIds)} returning id`;
          assert.equal(removed.length, seededIds.length, "synthetic activity rows removed");
        }
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log(
    "PASS installed Kit and Hono activity log filtering, pagination, private no-store and fixture cleanup",
  );
}

export async function assertMixedAdminAuthRollback({ worker, scratch, databaseUrl, start }) {
  // Use the isolated cutover host gate with one installed Worker and one
  // cookie jar per actor. The loopback transport never resolves this host.
  const appUrl = "https://two-web-kit-cutover-proof-174-1.fixture.workers.dev";
  const ip = "192.0.2.174";
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const stateName = "__Host-two_oauth_state";
  const intendedName = "__Host-two_login_intended";
  const statusName = "__Host-two_session_status";
  const callback = "/auth/discord/callback";
  const adminEntry = join(scratch, "kit-mixed-operator.mjs");
  const { BOT_ENDPOINT_URL, OPS_CONTROL_TOKEN } = await prepareAdminFixture(worker, adminEntry);
  const entry = join(scratch, "kit-mixed-admin-auth.mjs");
  await writeFile(
    entry,
    `import { withEnv } from "cloudflare:workers";
import inner from ${JSON.stringify(adminEntry)};
const operatorFetch = globalThis.fetch;
const profiles = {
  ember: { KIT_ROUTE_ADMIN: "false", KIT_ROUTE_AUTH: "false" },
  admin: { KIT_ROUTE_ADMIN: "true", KIT_ROUTE_AUTH: "false" },
  both: { KIT_ROUTE_ADMIN: "true", KIT_ROUTE_AUTH: "true" },
};
const memberId = ${JSON.stringify(memberId)};
let exchanges = 0;
let unexpectedHttp = false;
globalThis.fetch = async (input, init) => {
  if (input === ${JSON.stringify(`${BOT_ENDPOINT_URL}/ops/config`)}) return operatorFetch(input, init);
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? "GET";
  if (url.origin === "https://discord.com") {
    if (url.pathname === "/api/v10/oauth2/token" && method === "POST" &&
        new URLSearchParams(init.body).get("code") === "fixture-code") {
      exchanges++;
      return Response.json({ access_token: "fixture-mixed-access" });
    }
    if (url.pathname === "/api/v10/users/@me" && method === "GET") {
      return Response.json({
        id: memberId, username: "Synthetic mixed member", global_name: null, avatar: null,
      });
    }
    if (url.pathname.endsWith("/members/" + memberId) && method === "PUT") {
      return new Response(null, { status: 204 });
    }
  }
  unexpectedHttp = true;
  throw new Error("Unexpected outbound mixed cutover fixture request");
};
export default {
  async fetch(incoming, env, context) {
    const original = new URL(incoming.url);
    if (original.pathname === "/favicon.ico") return inner.fetch(incoming, env, context);
    const profile = incoming.headers.get("x-fixture-mixed-profile");
    if (!Object.hasOwn(profiles, profile)) return new Response(null, { status: 400 });
    const bindings = { ...env, ...profiles[profile], APP_URL: ${JSON.stringify(appUrl)} };
    const url = new URL(bindings.APP_URL);
    url.pathname = original.pathname;
    url.search = original.search;
    const request = new Request(url, incoming);
    request.headers.delete("x-fixture-mixed-profile");
    request.headers.set("host", url.host);
    request.headers.set("cf-connecting-ip", ${JSON.stringify(ip)});
    if (request.headers.get("origin") === original.origin) request.headers.set("origin", url.origin);
    const response = await withEnv(bindings, () => inner.fetch(request, bindings, context));
    if (unexpectedHttp) throw new Error("Mixed cutover fixture attempted unexpected outbound HTTP");
    const headers = new Headers(response.headers);
    headers.set("x-fixture-exchanges", String(exchanges));
    return new Response(response.body, { status: response.status, headers });
  },
};\n`,
  );
  const origin = await start(entry, {
    ...EMBER_CUTOVER_VARS,
    BOT_ENDPOINT_URL,
    OPS_CONTROL_TOKEN,
  });
  const adminForm = { method: "POST", body: new URLSearchParams() };
  const operatorAuth = { authorization: `Bearer ${OPS_CONTROL_TOKEN}` };
  const sql = postgres(databaseUrl, { max: 1 });
  let moderator;
  let stateHash;
  let visitPhase;

  function readCookie(headers, name, age) {
    const lines = headers.getSetCookie().filter((line) => line.startsWith(`${name}=`));
    assert.equal(lines.length, 1, `one ${name} cookie`);
    assert.ok(lines[0].endsWith(`; Max-Age=${age}; Path=/; HttpOnly; Secure; SameSite=Lax`), name);
    return lines[0].split(";", 1)[0];
  }

  async function status(headers, authenticated, owned) {
    const result = await visitPhase("/auth/status", 200, { headers, owned });
    assert.equal(result.headers.get("vary"), "Cookie");
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(JSON.parse(result.text), { authenticated });
  }

  async function enter(name, profile, admin, auth) {
    visitPhase = visit.bind(null, {
      name,
      origin,
      headers: { "x-fixture-mixed-profile": profile },
    });
    const edit = await visitPhase(editor, 200, {
      headers: { ...html, cookie: moderator },
      owned: admin,
    });
    assert.match(edit.text, /<form[^>]+method="post"[^>]+action="\/admin\/events"/);
    const renewed = renewedModerator(edit.headers);
    assert.ok(renewed !== moderator, "the editor rotates the existing moderator bearer");
    moderator = renewed;
    const probe = readCookie(edit.headers, statusName, 7200);
    await status({ cookie: probe }, true, auth);
    await status(operatorAuth, false, auth);

    const allowed = await visitPhase(operator, 200, { headers: operatorAuth, owned: admin });
    assert.match(allowed.text, /Fixture operator value/);
    assert.equal(allowed.headers.getSetCookie().length, 0);
    const refused = await visitPhase(operator, 401, {
      headers: { cookie: moderator },
      owned: admin,
    });
    assert.equal(refused.headers.get("www-authenticate"), "Bearer");
    assert.equal(refused.headers.getSetCookie().length, 0);
    for (const headers of [operatorAuth, { cookie: probe }]) {
      const denied = await visitPhase(editor, 302, { headers, owned: admin });
      assert.equal(denied.headers.get("location"), "/auth/discord");
    }
  }

  try {
    moderator = await session(sql, moderatorId, true);
    await enter("Ember baseline", "ember", false, false);
    await enter("Admin enabled", "admin", true, false);

    // Follow the intended-page cookie from the Kit Admin guest gate into Hono Auth.
    const guest = await visitPhase(editor, 302);
    const loginPath = guest.headers.get("location");
    assert.equal(loginPath, "/auth/discord");
    const intended = readCookie(guest.headers, intendedName, 600);
    const login = await visitPhase(loginPath, 302, {
      headers: { cookie: intended },
      owned: false,
    });
    const authorize = new URL(login.headers.get("location"));
    assert.equal(authorize.origin + authorize.pathname, "https://discord.com/oauth2/authorize");
    assert.equal(authorize.searchParams.get("redirect_uri"), appUrl + callback);
    const state = authorize.searchParams.get("state");
    assert.ok(state && /^[0-9a-f-]{36}$/.test(state), "the Hono sign-in issued a state");
    stateHash = createHash("sha256").update(state).digest("hex");
    readCookie(login.headers, stateName, 600);
    // Apply the sign-in response before simulating the browser's return.
    const jar = new Map([[intendedName, intended]]);
    for (const line of login.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(/;\s*/);
      const name = pair.slice(0, pair.indexOf("="));
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, pair);
    }
    assert.equal(
      jar.has("__Host-two_login_next"),
      false,
      "login did not set an explicit next page",
    );
    const oauth = [...jar.values()].join("; ");
    const returnPath = `${callback}?${new URLSearchParams({ state, code: "fixture-code" })}`;
    console.log("PASS mixed cutover Admin enabled on Kit while Auth stays on Hono");

    await enter("Auth enabled", "both", true, true);
    const signedIn = await visitPhase(returnPath, 302, { headers: { cookie: oauth } });
    assert.equal(signedIn.headers.get("location"), editor);
    assert.equal(signedIn.headers.get("x-fixture-exchanges"), "1");
    const member = readCookie(signedIn.headers, SESSION_COOKIE, 7200);
    const memberProbe = readCookie(signedIn.headers, statusName, 7200);
    await status({ cookie: member }, true, true);
    const memberDenied = await visitPhase(editor, 403, { headers: { cookie: member } });
    assert.equal(memberDenied.headers.get("location"), null);
    await visitPhase(operator, 401, { headers: { cookie: member } });
    console.log("PASS mixed cutover Kit Auth completes Hono sign-in and Kit Admin enforces roles");

    await enter("Auth undone", "admin", true, false);
    for (const cookie of [member, memberProbe]) await status({ cookie }, true, false);
    await visitPhase(editor, 403, { headers: { cookie: member } });
    await visitPhase("/admin/events", 403, { ...adminForm, headers: { cookie: member } });
    const operatorWrite = await visitPhase("/admin/events", 303, {
      ...adminForm,
      headers: { ...html, ...operatorAuth },
    });
    assert.equal(
      operatorWrite.headers.get("location"),
      "/auth/recover?next=%2Fadmin%2Fevents%2Fnew",
    );
    assert.deepEqual(
      [
        ...(await sql`select user_id, member, moderator from web_sessions where user_id = ${memberId}`),
      ],
      [{ user_id: memberId, member: true, moderator: false }],
      "the callback issued exactly one session for the synthetic member",
    );
    const replay = await visitPhase(returnPath, 302, { headers: { cookie: oauth }, owned: false });
    assert.equal(replay.headers.get("location"), "/?n=signin_failed");
    assert.equal(replay.headers.getSetCookie().length, 0);
    assert.equal(replay.headers.get("x-fixture-exchanges"), "1");
    const logout = await visitPhase("/logout", 303, {
      method: "POST",
      headers: { cookie: member },
      body: new URLSearchParams(),
      owned: false,
      noStore: false,
    });
    assert.equal(logout.headers.get("location"), "/");
    readCookie(logout.headers, SESSION_COOKIE, 0);
    readCookie(logout.headers, statusName, 0);
    for (const cookie of [member, memberProbe]) await status({ cookie }, false, false);
    const revoked = await visitPhase(editor, 302, { headers: { cookie: member } });
    assert.equal(revoked.headers.get("location"), "/auth/discord");
    console.log(
      "PASS mixed cutover Auth undo preserves Kit Admin and revokes the Kit-issued session",
    );

    await enter("Admin undone", "ember", false, false);
    const fallback = await visitPhase(editor, 302, { headers: { cookie: member }, owned: false });
    assert.equal(fallback.headers.get("location"), "/auth/discord");
    console.log("PASS mixed cutover Admin undo restores Hono with the moderator session intact");
  } finally {
    try {
      await sql.begin(async (tx) => {
        const ids = [moderatorId, memberId];
        await tx`delete from web_session_grace where user_id in ${tx(ids)}`;
        await tx`delete from web_sessions where user_id in ${tx(ids)}`;
        await tx`delete from users where id = ${memberId}`;
        if (stateHash) await tx`delete from web_oauth_journeys where state_hash = ${stateHash}`;
        await tx`delete from web_throttle_hits where bucket in ${tx(
          ["login-redirect", "login-callback", "events-read", "logout"].map(
            (name) => `${name}:${ip}`,
          ),
        )}`;
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
}

export async function assertKitAttendanceDisabled(off, databaseUrl) {
  const moderatorId = String(900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`));
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const cookie = await session(sql, moderatorId, true);
    const { text } = await visit(off, "/admin/attendance", 404, {
      headers: { ...html, cookie },
      owned: false,
    });
    assert.match(text, /We cannot find that page/);
    assert.doesNotMatch(text, /Event attendance|Sample participant/);
  } finally {
    try {
      await sql.begin(async (tx) => {
        await tx`delete from web_session_grace where user_id = ${moderatorId}`;
        await tx`delete from web_sessions where user_id = ${moderatorId}`;
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log("PASS built Kit Worker keeps attendance disabled for a moderator by default");
}

export async function assertFeaturedLegacyRedirects({ on, off, hono, databaseUrl }) {
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const legacyId = moderatorId;
  const root = "/admin/featured-contents";
  const edit = (id) => `${root}/${id}/edit`;
  const query = "?next=%2Felsewhere&filter=drop&filter=again";
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const member = await session(sql, memberId, false);
    const [{ id }] = await sql`
      insert into featured_contents (legacy_id, title, created_by)
      values (${legacyId}, 'Synthetic imported bookmark', ${moderatorId}) returning id
    `;
    const targets = [hono, off, on];
    const bearers = new Map();
    for (const target of targets) {
      let moderator = await session(sql, moderatorId, true);
      const owned = target === on;
      const destination = `/admin/featured/${id}`;
      for (const [path, location] of [
        [root, "/admin/featured"],
        [`${root}/create`, "/admin/featured/new"],
        [edit(legacyId), destination],
      ]) {
        const requested = path + query;
        for (const method of ["GET", "HEAD"]) {
          const guest = await visit(target, requested, 302, { method, owned });
          assert.equal(guest.headers.get("location"), "/auth/discord");
          assert.ok(
            guest.headers
              .getSetCookie()[0]
              ?.startsWith(`__Host-two_login_intended=${encodeURIComponent(requested)}.`),
            "guest login preserves the path and query",
          );
          const denied = await visit(target, requested, 403, {
            method,
            owned,
            headers: { ...html, cookie: member },
          });
          assert.equal(denied.headers.get("location"), null);
          assert.equal(denied.headers.getSetCookie().length, 0);
        }
        const head = await visit(target, requested, 301, {
          method: "HEAD",
          owned,
          headers: { cookie: moderator },
        });
        assert.equal(head.headers.get("location"), location);
        assert.equal(head.headers.getSetCookie().length, 0);
        const get = await visit(target, requested, 301, { owned, headers: { cookie: moderator } });
        assert.equal(get.headers.get("location"), location);
        assert.equal(get.text, "");
        assert.match(get.headers.get("content-type") ?? "", /^text\/plain\b/);
        moderator = renewedModerator(get.headers);
        for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
          const refusal = await visit(target, requested, 403, {
            method,
            owned: false,
            headers: { cookie: member },
          });
          assert.equal(refusal.headers.get("location"), null);
          assert.equal(refusal.headers.get("allow"), null);
        }
        const post = await visit(target, requested, 404, {
          method: "POST",
          owned: false,
          headers: { cookie: moderator },
        });
        assert.equal(post.headers.get("location"), null);
        assert.equal(post.headers.get("allow"), null);
      }
      for (const invalid of [id, "0", `0${legacyId}`, "create", "unmapped"]) {
        const missing = await visit(target, edit(invalid), 404, {
          owned,
          headers: { cookie: moderator },
        });
        assert.equal(missing.headers.get("location"), null);
        assert.match(missing.text, /Featured content not found/);
        assert.match(missing.text, /Back to the dashboard/);
        moderator = renewedModerator(missing.headers);
      }
      const missingHead = await visit(target, edit("0"), 404, {
        method: "HEAD",
        owned,
        headers: { cookie: moderator },
      });
      assert.match(missingHead.headers.get("content-type") ?? "", /^text\/html\b/);
      assert.equal(missingHead.headers.getSetCookie().length, 0);
      const encoded = await visit(target, edit(`%39${legacyId.slice(1)}`) + query, 301, {
        owned: false,
        headers: { cookie: moderator },
      });
      assert.equal(encoded.headers.get("location"), destination);
      moderator = renewedModerator(encoded.headers);
      for (const invalid of [`%2539${legacyId.slice(1)}`, "%2F", "%ZZ", "91.2"]) {
        const missing = await visit(target, edit(invalid), 404, {
          owned: false,
          headers: { cookie: moderator },
        });
        assert.equal(missing.headers.get("location"), null);
        moderator = renewedModerator(missing.headers);
      }
      for (const path of [`${root}/`, `${root}/create/__data.json`, `${edit(legacyId)}/extra`]) {
        const fallback = await visit(target, path, 302, { owned: false });
        assert.equal(fallback.headers.get("location"), "/auth/discord");
      }
      bearers.set(target, moderator);
    }

    // The per-request statement timeout turns a lookup blocked on the
    // disposable table lock into the classified outage response.
    await sql.begin(async (tx) => {
      await tx`lock table featured_contents in access exclusive mode`;
      // Keep the lock and defer row cleanup until every probe has settled.
      const outcomes = await Promise.allSettled(
        targets.map(async (target) => {
          const outage = await visit(target, edit(legacyId), 503, {
            owned: target === on,
            headers: { accept: "application/json", cookie: bearers.get(target) },
          });
          assert.equal(outage.headers.get("location"), null);
          assert.equal(outage.headers.get("retry-after"), "60");
          assert.match(outage.headers.get("vary") ?? "", /\bAccept\b/i);
          const body = JSON.parse(outage.text);
          assert.equal(body.error, "db_unavailable");
          assert.equal(body.request_id, outage.headers.get("x-request-id"));
          const renewed = renewedModerator(outage.headers);
          const htmlOutage = await visit(target, edit(legacyId), 503, {
            owned: target === on,
            headers: { ...html, cookie: renewed },
          });
          assert.equal(htmlOutage.headers.get("location"), null);
          assert.equal(htmlOutage.headers.get("retry-after"), "60");
          assert.match(htmlOutage.headers.get("vary") ?? "", /\bAccept\b/i);
          assert.match(htmlOutage.text, /We will be right back/);
          assert.ok(htmlOutage.text.includes(htmlOutage.headers.get("x-request-id")));
          renewedModerator(htmlOutage.headers);
        }),
      );
      const failures = outcomes.filter((outcome) => outcome.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          "Featured redirect outage probes failed",
        );
      }
    });
  } finally {
    try {
      await sql.begin(async (tx) => {
        // A timed-out fetch may leave the Worker rotating a bearer. Take
        // the lock before reading the rows so teardown sees its successor.
        await tx`set local lock_timeout = '10s'`;
        await tx`lock table web_sessions in share row exclusive mode`;
        await tx`delete from featured_contents where created_by = ${moderatorId}`;
        await tx`delete from web_session_grace where user_id in (${moderatorId}, ${memberId})`;
        await tx`delete from web_sessions where user_id in (${moderatorId}, ${memberId})`;
        const [{ present }] = await tx`
          select exists (
            select 1 from web_sessions where user_id in (${moderatorId}, ${memberId})
            union all
            select 1 from web_session_grace where user_id in (${moderatorId}, ${memberId})
          ) as present
        `;
        assert.equal(present, false, "featured redirect fixture sessions and grace rows cleared");
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log(
    "PASS installed Worker legacy featured redirects with Admin ownership on and off and direct Hono",
  );
}

export async function assertStagedAdminServing({ origin, owner, secrets, enabled }) {
  const worker = { name: "isolated admin cutover", origin };
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderator = await session(owner, String(actor), true, secrets.SESSION_SECRET);
  const dashboard = await visit(worker, "/admin", 200, {
    headers: { ...html, cookie: moderator },
    owned: enabled,
  });
  assert.ok(/<h1\b[^>]*>Moderation<\/h1>/.test(dashboard.text), "moderator dashboard heading");
  assert.ok(dashboard.text.includes('href="/admin/events"'), "moderator dashboard Events link");
  if (!enabled) {
    await visit(worker, editor, 302, { owned: false });
    await visit(worker, operator, 404, { owned: false });
    return;
  }

  const member = await session(owner, String(actor + 1n), false, secrets.SESSION_SECRET);
  const bearer = { authorization: `Bearer ${secrets.OPS_CONTROL_TOKEN}` };
  const reads = [
    "/admin",
    "/admin/activity-log",
    "/admin/events",
    editor,
    legacyCreate,
    "/admin/events/fixture-event",
    "/admin/featured",
    "/admin/featured/new",
    "/admin/featured/1",
    "/admin/join-attempts",
    "/admin/join-attempts/1",
  ];
  for (const path of reads) {
    const denied = await visit(worker, path, 302, { headers: bearer });
    assert.equal(denied.headers.get("location"), "/auth/discord");
  }
  await visit(worker, "/admin/no-such-page", 302, { owned: false, headers: bearer });
  await visit(worker, editor, 403, { headers: { cookie: member } });
  const edit = await visit(worker, editor, 200, {
    headers: { ...html, cookie: renewedModerator(dashboard.headers) },
  });
  assert.match(edit.text, /<form[^>]+method="post"[^>]+action="\/admin\/events"/);
  const renewed = renewedModerator(edit.headers);
  await visit(worker, "/admin/events", 422, {
    method: "POST",
    body: new URLSearchParams(),
    headers: { cookie: renewed, ...html },
  });
  const formDenied = await visit(worker, "/admin/events", 303, {
    method: "POST",
    body: new URLSearchParams(),
    headers: bearer,
  });
  assert.equal(formDenied.headers.get("location"), "/auth/recover?next=%2Fadmin%2Fevents%2Fnew");

  // The fixture has no bot endpoint. A valid bearer passes admission and
  // reaches the unavailable record response without any outbound call.
  for (const [method, status, headers] of [
    ["GET", 401, { cookie: renewed }],
    ["HEAD", 401, {}],
    ["GET", 503, bearer],
    ["HEAD", 503, bearer],
    ["PUT", 405, bearer],
  ]) {
    const result = await visit(worker, operator, status, { method, headers });
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal(result.headers.get("www-authenticate"), status === 401 ? "Bearer" : null);
    if (status === 405) assert.equal(result.headers.get("allow"), "GET, HEAD");
    else assert.equal(result.headers.get("referrer-policy"), "no-referrer");
  }
  const [{ events, featured }] = await owner`select
    (select count(*)::int from events where created_by = ${String(actor)}) as events,
    (select count(*)::int from featured_contents where created_by = ${String(actor)}) as featured`;
  assert.equal(events + featured, 0, "denied or invalid forms did not create records");
}

async function assertFeaturedAuditFallback({
  kit,
  off,
  sql,
  featuredPath,
  moderatorId,
  form,
  operatorAuth,
}) {
  const id = featuredPath.split("/").at(-1);
  const editor = await visit(kit, featuredPath, 200, { headers: form.headers });
  const moderator = { ...form.headers, cookie: renewedModerator(editor.headers) };
  const baseline = editor.text.match(/name="saved_baseline" value="([0-9a-f]{64})"/)?.[1];
  assert.ok(baseline, "Kit renders the current featured save baseline");
  const title = `Fixture fallback edit ${moderatorId}`;
  const description = `updated featured content ${title}`;
  const body = new URLSearchParams({ saved_baseline: baseline, title });

  async function snapshot() {
    const [featured] = await sql`
      select title, updated_at::text from featured_contents where id = ${id}
    `;
    const activity = await sql`
      select id, description, causer_id, created_at, properties from activity_log
      where subject_type = 'FeaturedContent' and subject_id = ${id} order by id
    `;
    return { featured, activity: [...activity] };
  }

  const before = await snapshot();
  // The same bearer has already been admitted by the Kit override adapter.
  // Submit the valid edit body with that bearer alone, then with the moderator cookie.
  const denied = await visit(kit, featuredPath, 303, {
    ...form,
    headers: { ...html, ...operatorAuth },
    body,
  });
  assert.equal(
    denied.headers.get("location"),
    `/auth/recover?next=${encodeURIComponent(featuredPath)}`,
  );
  assert.deepEqual(await snapshot(), before, "operator bearer cannot edit or append an audit row");

  const saved = await visit(kit, featuredPath, 303, { ...form, body, headers: moderator });
  assert.equal(saved.headers.get("location"), featuredPath);
  const committed = await snapshot();
  assert.equal(committed.featured.title, title);
  assert.equal(committed.activity.length, before.activity.length + 1, "one new featured audit row");
  assert.deepEqual(committed.activity.slice(0, -1), before.activity);
  const receipt = committed.activity.at(-1);
  assert.equal(receipt.causer_id, moderatorId);
  assert.equal(receipt.description, description);
  assert.deepEqual(receipt.properties.title, { before: before.featured.title, after: title });

  // The same installed output with Admin ownership off serves this through Hono.
  const activityPath = `/admin/activity-log?${new URLSearchParams({ subject: title })}`;
  const activity = await visit(off, activityPath, 200, { owned: false, headers: moderator });
  const rows = [...activity.text.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)]
    .map(([row]) => row)
    .filter((row) => row.includes(`<td>${description}</td>`));
  assert.equal(rows.length, 1, "Hono displays exactly one Kit edit audit row");
  assert.ok(rows[0].includes(`<td>${moderatorId}</td>`), "Hono displays the original causer");
  assert.ok(
    rows[0].includes(`<td>FeaturedContent ${id}</td>`),
    "Hono displays the original subject",
  );
  assert.ok(
    rows[0].includes(`datetime="${receipt.created_at.toISOString()}"`),
    "Hono displays the original audit instant",
  );
  const fallbackModerator = renewedModerator(activity.headers);

  await visit(off, featuredPath, 409, {
    ...form,
    body,
    owned: false,
    headers: { ...moderator, cookie: fallbackModerator },
  });
  assert.deepEqual(
    await snapshot(),
    committed,
    "Hono fallback preserves the edit and audit identity on replay",
  );
  console.log(
    "PASS installed Admin preserves the Kit edit and its audit record through Hono fallback",
  );
  return fallbackModerator;
}

async function assertAdminPublish({ kit, off, hono, sql, moderatorId, member }) {
  // The preceding GET checks rotate their own moderator session.
  const moderator = await session(sql, moderatorId, true);
  const expired = await session(sql, moderatorId, true, undefined, -1);
  const keys = [];
  const title = "Synthetic publish draft";
  const description = 'Saved notes with a <fixture-value> & "quotes"';
  const expectedAudit = [
    {
      description: `published event ${title}`,
      causer_id: moderatorId,
      properties: { status: { before: "draft", after: "published" } },
    },
  ];
  async function seed(location, key = newEventKey()) {
    keys.push(key);
    const [row] = await sql`
      insert into events (event_key, title, description, starts_at, ends_at, location, created_by)
      values (${key}, ${title}, ${description}, now() + interval '1 day', now() + interval '2 days',
        ${location}, ${moderatorId})
      returning updated_at
    `;
    return { key, updatedAt: row.updated_at.toISOString(), path: `/admin/events/${key}` };
  }

  async function snapshot(key) {
    const [event] = await sql`
      select status, updated_at, sync_revision, discord_event_id from events where event_key = ${key}
    `;
    const audit = await sql`
      select description, causer_id, properties from activity_log
      where subject_type = 'Event' and subject_id = ${key} order by id
    `;
    const ledger = await sql`
      select job_id, kind from queue_jobs where key = ${`sync-event:${key}`} order by job_id
    `;
    return { event, audit: [...audit], ledger: [...ledger] };
  }

  async function throttleHits(bucket) {
    const [row] =
      await sql`select count(*)::int as hits from web_throttle_hits where bucket = ${bucket}`;
    return row.hits;
  }

  async function renderedForm(target, record, review, disabled = false) {
    const cookie = await session(sql, moderatorId, true);
    const page = await visit(target, review ? `/e/${record.key}?review=1` : record.path, 200, {
      owned: target === kit,
      headers: { ...html, cookie },
    });
    const path = `${record.path}/publish`;
    const forms = elements(parse(page.text)).filter(
      (node) => node.tagName === "form" && attr(node, "action") === path,
    );
    assert.equal(forms.length, 1, `${target.name} renders one publish form at ${path}`);
    assert.equal(attr(forms[0], "method"), "post");
    const button = elements(forms[0]).find(
      (node) => attr(node, "data-testid") === (review ? "publish-reviewed-event" : "publish-event"),
    );
    assert.ok(button, "the publish form has the expected submitter");
    assert.equal(attr(button, "type"), "submit");
    assert.equal(attr(button, "disabled") !== undefined, disabled);
    const fields = submittedFields(forms[0]);
    if (review) {
      assert.deepEqual(fields, { review: "1", reviewed_updated_at: record.updatedAt });
    } else {
      assert.deepEqual(fields, {});
    }
    const renewed = page.headers
      .getSetCookie()
      .some((value) => value.startsWith(`${SESSION_COOKIE}=`));
    return { fields, headers: { cookie: renewed ? renewedModerator(page.headers) : cookie } };
  }

  try {
    for (const [target, query] of [kit, off, hono].flatMap((worker) => [
      [worker, ""],
      [worker, directActionQuery],
    ])) {
      const draft = await seed("Fixture meeting place");
      const blank = await seed(null);
      let reviewed = await seed("Fixture review location");
      const invalidKey = await seed("Fixture meeting place", `malformed-${newEventKey()}`);
      const owned = target === kit;
      async function post(
        path,
        status,
        fields,
        { headers, body = new URLSearchParams(fields), sends = 0 } = {},
      ) {
        const response = await visit(target, `${path}/publish${query}`, status, {
          method: "POST",
          headers: { ...html, cookie: moderator, ...headers },
          owned,
          body,
        });
        const attempts = JSON.parse(response.headers.get("x-fixture-publish-queue"));
        assert.ok(Array.isArray(attempts), `${target.name} publish queue stub ran`);
        assert.equal(attempts.length, sends, `${target.name} publish queue send count`);
        return { ...response, receipt: attempts[0] };
      }

      const before = await snapshot(draft.key);
      assert.equal(before.event.status, "draft");
      const bucket = `admin-write:${query ? publishDirectIp : publishFormIp}`;
      const hits = await throttleHits(bucket);
      const guest = await post(draft.path, 303, {}, { headers: { cookie: "" } });
      const recovery = `/auth/recover?next=${encodeURIComponent(draft.path)}`;
      assert.equal(guest.headers.get("location"), recovery);
      assert.equal(guest.headers.getSetCookie().length, 1);
      const expiredForm = await post(draft.path, 303, {}, { headers: { cookie: expired } });
      assert.equal(expiredForm.headers.get("location"), recovery);
      assert.equal(expiredForm.headers.getSetCookie().length, 1);
      assert.match(expiredForm.headers.getSetCookie()[0], /^__Host-two_expired_write=/);
      if (query) {
        const expiredJson = await post(
          draft.path,
          401,
          {},
          {
            headers: {
              accept: "application/json",
              "content-type": "application/json",
              cookie: expired,
            },
            body: "{}",
          },
        );
        assert.equal(JSON.parse(expiredJson.text).recovery, recovery);
        assert.equal(expiredJson.headers.getSetCookie().length, 0);
      }
      const denied = await post(draft.path, 403, {}, { headers: { cookie: member } });
      assert.match(denied.text, /You do not have access to this/);
      assert.doesNotMatch(denied.text, /Synthetic publish draft/);
      assert.equal(denied.headers.get("location"), null);
      assert.equal(denied.headers.getSetCookie().length, 0);
      const foreign = await post(
        draft.path,
        403,
        {},
        { headers: { origin: "https://foreign.test" } },
      );
      assert.equal(foreign.headers.get("location"), null);
      const oversized = await post(draft.path, 413, { pad: "x".repeat(4093) });
      assert.equal(oversized.headers.get("location"), null);
      assert.equal(await throttleHits(bucket), hits, "the action cap runs before throttle");
      const badForm = await post(
        draft.path,
        400,
        {},
        {
          headers: { "content-type": "multipart/form-data; boundary=broken" },
          body: "broken",
        },
      );
      assert.equal(badForm.headers.get("location"), null);
      assert.deepEqual(await snapshot(draft.key), before);

      const beforeMalformed = await snapshot(invalidKey.key);
      const malformed = await post(invalidKey.path, 404, { pad: "x".repeat(4092) });
      assert.match(malformed.text, /Event not found/);
      assert.equal(malformed.headers.get("location"), null);
      assert.equal(await throttleHits(bucket), hits + 2, "the exact 4 KiB body reaches validation");
      assert.deepEqual(await snapshot(invalidKey.key), beforeMalformed);

      const beforeBlank = await snapshot(blank.key);
      const blankEditor = query
        ? { fields: { description: "Ignore the submitted description" } }
        : await renderedForm(target, blank, false);
      const missingLocation = await post(blank.path, 422, blankEditor.fields, blankEditor);
      assert.match(missingLocation.text, /Add a location before publishing\./);
      assert.ok(missingLocation.text.includes(`action="${blank.path}"`));
      assert.equal(missingLocation.headers.get("location"), null);
      assert.equal(missingLocation.headers.getSetCookie().length, 0);
      assert.equal(missingLocation.headers.get("x-content-type-options"), "nosniff");
      assert.match(
        missingLocation.headers.get("content-type") ?? "",
        /^text\/html; charset=utf-8$/i,
      );
      assert.match(missingLocation.text, /^<!doctype html>/i);
      const document = elements(parse(missingLocation.text));
      for (const href of ["/styles.css", "/admin-rsvp-review.css"]) {
        assert.ok(document.some((node) => node.tagName === "link" && attr(node, "href") === href));
      }
      const fields = eventEditFields(missingLocation.text, blank.path);
      assert.equal(fields.title, title);
      assert.equal(fields.description, description);
      assert.equal(fields.location, "");
      assert.match(fields.saved_baseline, /^[0-9a-f]{64}$/);
      assert.equal(
        document.some((node) => node.tagName === "fixture-value"),
        false,
      );
      const location = document.find((node) => attr(node, "id") === "f-location");
      assert.ok(location, "the recovered location control is present");
      assert.equal(attr(location, "aria-invalid"), "true");
      assert.ok(attr(location, "aria-describedby")?.split(" ").includes("f-location-error"));
      assert.ok(document.some((node) => attr(node, "href") === "#f-location"));
      assert.ok(
        document
          .filter((node) => node.tagName === "script")
          .every((node) => attr(node, "src")?.startsWith("/islands/")),
      );
      if (!query) await renderedForm(target, blank, true, true);
      const blankReview = await post(blank.path, 303, {
        review: "1",
        reviewed_updated_at: blank.updatedAt,
      });
      assert.equal(
        blankReview.headers.get("location"),
        `/e/${blank.key}?review=1&publish_error=location`,
      );
      assert.deepEqual(await snapshot(blank.key), beforeBlank);

      const publicPath = `/e/${reviewed.key}`;
      const reviewForm = (record) =>
        query
          ? { fields: { review: "1", reviewed_updated_at: record.updatedAt } }
          : renderedForm(target, record, true);
      const staleForm = await reviewForm(reviewed);
      const [{ updated_at: updatedAt }] =
        await sql`update events set updated_at = updated_at + interval '1 second'
        where event_key = ${reviewed.key} returning updated_at`;
      reviewed = { ...reviewed, updatedAt: updatedAt.toISOString() };
      const beforeReview = await snapshot(reviewed.key);
      const stale = await post(reviewed.path, 303, staleForm.fields, staleForm);
      assert.equal(stale.headers.get("location"), `${publicPath}?review=1&publish_error=stale`);
      assert.deepEqual(await snapshot(reviewed.key), beforeReview);

      for (const [record, prior, form, location] of [
        [
          draft,
          before,
          query ? { fields: { pad: "x".repeat(4092) } } : await renderedForm(target, draft, false),
          draft.path,
        ],
        [reviewed, beforeReview, await reviewForm(reviewed), `${publicPath}?published=1`],
      ]) {
        const hitsBeforePublish = await throttleHits(bucket);
        const published = await post(record.path, 303, form.fields, { ...form, sends: 1 });
        assert.equal(published.headers.get("location"), location);
        assert.equal(published.headers.getSetCookie().length, 0);
        assert.equal(await throttleHits(bucket), hitsBeforePublish + 1);
        const committed = await snapshot(record.key);
        assert.equal(committed.event.status, "published");
        assert.ok(committed.event.updated_at > prior.event.updated_at);
        assert.equal(BigInt(committed.event.sync_revision), BigInt(prior.event.sync_revision) + 1n);
        assert.equal(committed.event.discord_event_id, null);
        assert.deepEqual(committed.audit, expectedAudit);
        const { message, delay, committed: visibleAtSend } = published.receipt;
        assert.deepEqual(
          visibleAtSend,
          { status: "published", audit: expectedAudit },
          "the stub sees the committed event and the moderator's audit receipt at send",
        );
        assert.equal(delay, 10);
        assert.equal(message.kind, "sync-event");
        assert.equal(message.eventKey, record.key);
        assert.equal(message.requestId, published.headers.get("x-request-id"));
        assert.match(message.idempotencyKey, /^[\da-f-]{36}$/);
        assert.deepEqual(committed.ledger, [{ kind: "sync-event", job_id: message.jobId }]);

        const refused = await post(record.path, 422);
        assert.match(refused.text, /Only a draft can be published\./);
        assert.ok(refused.text.includes(`href="${record.path}"`));
        assert.doesNotMatch(refused.text, /<form[^>]+action="[^\"]*\/publish"/);
        assert.equal(refused.headers.get("location"), null);
        assert.deepEqual(await snapshot(record.key), committed);
      }
    }
    const screenshotRoot = process.env.KIT_PUBLIC_VOICE_SCREENSHOTS;
    if (screenshotRoot) {
      const directory = join(screenshotRoot, "admin-event-publish");
      await mkdir(directory, { recursive: true });
      const blank = await seed(null);
      const before = await snapshot(blank.key);
      await assertPublishRecoveryInBrowser({
        kit,
        hono,
        directory,
        blank,
        newModerator: () => session(sql, moderatorId, true),
        description,
      });
      assert.deepEqual(await snapshot(blank.key), before);
    }
  } finally {
    if (keys.length) {
      const queueKeys = keys.map((key) => `sync-event:${key}`);
      await sql`delete from queue_jobs where key in ${sql(queueKeys)}`;
      await sql`delete from job_unique_locks where key in ${sql(queueKeys)}`;
    }
    const buckets = [publishFormIp, publishDirectIp].map((ip) => `admin-write:${ip}`);
    await sql`delete from web_throttle_hits where bucket in ${sql(buckets)}`;
    // The caller removes these actor-owned events and sessions. Append-only
    // audit rows are discarded with the hosted disposable database.
  }
  console.log(
    "PASS installed Worker admin publish forms and direct submissions, cap, admission, audit, and write-back",
  );
}

async function assertPublishRecoveryInBrowser({
  kit,
  hono,
  directory,
  blank,
  newModerator,
  description,
}) {
  const { chromium, expect } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    for (const [label, target] of [
      ["hono", hono],
      ["kit", kit],
    ]) {
      const page = await browser.newPage({ javaScriptEnabled: false });
      try {
        page.setDefaultTimeout(10_000);
        const moderator = await newModerator();
        await page.context().addCookies([
          {
            name: SESSION_COOKIE,
            value: moderator.slice(SESSION_COOKIE.length + 1),
            domain: new URL(target.origin).hostname,
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ]);
        const publishUrl = `${target.origin}${blank.path}/publish`;
        assert.equal((await page.goto(`${target.origin}${blank.path}`))?.status(), 200);
        const [response] = await Promise.all([
          page.waitForResponse(
            (response) => response.url() === publishUrl && response.request().method() === "POST",
          ),
          page.getByTestId("publish-event").click(),
        ]);
        assert.equal(response.status(), 422);
        assert.equal(await response.headerValue("x-two-renderer"), target === kit ? "kit" : null);
        await expect(page.getByTestId("error-location")).toHaveText(
          "Add a location before publishing.",
        );
        await expect(page.locator("textarea[name=description]")).toHaveValue(description);
        await expect(page.locator("form[data-event-editor]")).toHaveAttribute("action", blank.path);
        await expect(page.getByTestId("save-event")).toBeEnabled();
        for (const viewport of [
          { width: 1280, height: 800 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(viewport);
          await page.screenshot({
            path: join(directory, `${label}-${viewport.width}.png`),
            fullPage: true,
          });
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log("PASS native publish recovery without JavaScript at desktop and mobile widths");
}

function eventEditFields(html, path) {
  const forms = elements(parse(html)).filter(
    (el) => el.tagName === "form" && attr(el, "data-event-editor") !== undefined,
  );
  assert.equal(forms.length, 1, "one event editor form");
  assert.equal(attr(forms[0], "method"), "post");
  assert.equal(attr(forms[0], "action"), path);
  return submittedFields(forms[0]);
}

async function assertEventEditFallback({
  kit,
  off,
  sql,
  eventPath,
  editHtml,
  moderatorId,
  moderatorCookie,
  member,
}) {
  const key = eventPath.split("/").at(-1);
  const fields = eventEditFields(editHtml, eventPath);
  const baseline = fields.saved_baseline;
  assert.match(baseline ?? "", /^[0-9a-f]{64}$/, "the Kit editor renders a saved baseline");
  const ip = "192.0.2.187";
  const moderator = {
    ...html,
    cookie: moderatorCookie,
    "cf-connecting-ip": ip,
    "x-forwarded-for": ip,
  };

  async function snapshot() {
    const series = await sql`
      select id, event_key, title, description, status, starts_at, ends_at, timezone, updated_at,
        recurrence_frequency, recurrence_count, recurrence_ends_on, recurrence_index, parent_event_id
      from events
      where event_key = ${key} or parent_event_id = (select id from events where event_key = ${key})
      order by recurrence_index
    `;
    const event = series.find((row) => row.event_key === key);
    assert.ok(event, "the synthetic event exists");
    const occurrences = series.filter((row) => row !== event);
    const activity = await sql`
      select id, description, causer_id, properties from activity_log
      where subject_type = 'Event' and subject_id in ${sql(series.map((row) => row.event_key))}
      order by id
    `;
    return { event, occurrences, activity: [...activity] };
  }

  const before = await snapshot();
  assert.equal(fields.title, before.event.title, "the Kit editor renders the original title");
  assert.equal(before.event.recurrence_frequency, "weekly");
  assert.equal(before.event.recurrence_count, 2);
  assert.equal(before.event.recurrence_ends_on?.toISOString().slice(0, 10), "2099-10-08");
  assert.equal(before.event.recurrence_index, 1);
  assert.deepEqual(
    before.occurrences.map(({ recurrence_index, parent_event_id }) => [
      recurrence_index,
      parent_event_id,
    ]),
    [[2, before.event.id]],
    "one future occurrence belongs to the event",
  );
  let committed = before;
  for (const target of [kit, off]) {
    const owned = target === kit;
    const post = (values, headers = moderator) => ({
      method: "POST",
      body: new URLSearchParams(values),
      owned,
      headers,
    });
    const read = await visit(target, eventPath, 200, { owned, headers: moderator });
    moderator.cookie = renewedModerator(read.headers);
    let current = eventEditFields(read.text, eventPath);
    assert.equal(current.title, committed.event.title);
    if (!owned) assert.notEqual(current.saved_baseline, baseline);
    await visit(target, eventPath, 403, post(current, { ...html, cookie: member }));

    const badForm = await visit(target, eventPath, 400, {
      method: "POST",
      owned,
      body: "broken",
      headers: { ...moderator, "content-type": "multipart/form-data; boundary=broken" },
    });
    assert.equal(badForm.headers.get("location"), null);
    const description = "Keep these unsaved event notes";
    const unverified = await visit(
      target,
      eventPath,
      400,
      post({ ...current, saved_baseline: "bad", description }),
    );
    assert.match(unverified.text, /saved version could not be verified/);
    const invalid = await visit(
      target,
      eventPath,
      422,
      post({ ...current, title: "", description }),
    );
    assert.match(invalid.text, /Give the event a title\./);
    for (const refused of [unverified, invalid]) {
      assert.match(refused.text, /data-testid="roster-hidden-notice"/);
      assert.equal(eventEditFields(refused.text, eventPath).description, description);
      assert.equal(refused.headers.get("location"), null);
    }
    assert.deepEqual(await snapshot(), committed, "refusals leave the event and audit intact");

    const missing = await visit(target, legacyCreate, 404, post(current));
    assert.match(missing.text, /Event not found/);
    assert.equal(missing.headers.get("location"), null);

    for (const query of ["", "?/unsupported"]) {
      const prior = committed;
      const title = `Fixture admin draft edit ${owned ? "Kit" : "Hono"} ${query ? "direct" : "form"}`;
      const saved = await visit(target, eventPath + query, 303, post({ ...current, title }));
      assert.equal(saved.headers.get("location"), `${eventPath}?saved=1`);
      assert.equal(saved.headers.getSetCookie().length, 0);
      committed = await snapshot();
      const { updated_at: updatedAt, ...event } = committed.event;
      const { updated_at: previousUpdate, ...previousEvent } = prior.event;
      assert.ok(updatedAt > previousUpdate, "the save advances the event version");
      assert.deepEqual(
        event,
        { ...previousEvent, title },
        "the edit preserves schedule and recurrence",
      );
      assert.deepEqual(
        committed.occurrences,
        prior.occurrences,
        "the edit preserves the occurrence",
      );
      assert.equal(committed.activity.length, prior.activity.length + 1);
      assert.deepEqual(committed.activity.slice(0, -1), prior.activity);
      const receipt = committed.activity.at(-1);
      assert.equal(receipt.causer_id, moderatorId);
      assert.equal(receipt.description, `updated event ${title}`);
      assert.deepEqual(receipt.properties.title, { before: prior.event.title, after: title });

      const unsavedTitle = `Unsaved ${title}`;
      const stale = await visit(
        target,
        eventPath + query,
        409,
        post({ ...current, title: unsavedTitle, description }),
      );
      assert.equal(stale.headers.get("location"), null);
      assert.match(stale.text, /data-testid="stale-save"/);
      assert.match(stale.text, /data-event-draft=""/);
      assert.match(stale.text, /data-testid="roster-hidden-notice"/);
      const retained = eventEditFields(stale.text, eventPath);
      assert.equal(retained.title, unsavedTitle);
      assert.equal(retained.description, description);
      assert.equal(retained.saved_baseline, current.saved_baseline);
      assert.deepEqual(
        await snapshot(),
        committed,
        "a stale save leaves the event and audit intact",
      );

      const latest = await visit(target, eventPath, 200, { owned, headers: moderator });
      moderator.cookie = renewedModerator(latest.headers);
      const latestFields = eventEditFields(latest.text, eventPath);
      assert.equal(latestFields.title, title);
      assert.match(latestFields.saved_baseline ?? "", /^[0-9a-f]{64}$/);
      assert.notEqual(latestFields.saved_baseline, current.saved_baseline);
      current = latestFields;
    }
  }
  console.log(
    "PASS installed Worker event update forms, direct submissions, audit, and stale saves",
  );
}

async function assertKitEventEditRedirectServing({ on, off, hono, cookie, member, eventPath }) {
  const alias = `${eventPath}/edit?ignored=1&ignored=2&next=%2F%2Fexample.invalid`;
  for (const target of [on, off, hono]) {
    const owned = target === on;
    for (const method of ["HEAD", "GET"]) {
      const guest = await visit(target, alias, 302, { method, owned });
      assert.equal(guest.headers.get("location"), "/auth/discord");
      const intended = guest.headers.getSetCookie();
      assert.equal(intended.length, 1);
      assert.ok(intended[0].startsWith(`__Host-two_login_intended=${encodeURIComponent(alias)}.`));
      const denied = await visit(target, alias, 403, {
        method,
        owned,
        headers: { cookie: member },
      });
      assert.equal(denied.headers.get("location"), null);
      assert.equal(denied.headers.getSetCookie().length, 0);
    }
    const moderator = await cookie();
    const head = await visit(target, alias, 301, {
      method: "HEAD",
      owned,
      headers: { cookie: moderator },
    });
    assert.equal(head.headers.get("location"), eventPath);
    assert.equal(head.headers.getSetCookie().length, 0);
    const redirect = await visit(target, alias, 301, { owned, headers: { cookie: moderator } });
    assert.equal(redirect.headers.get("location"), eventPath);
    assert.match(redirect.headers.get("content-type") ?? "", /^text\/plain\b/);
    assert.equal(redirect.text, "");
    assert.notEqual(renewedModerator(redirect.headers), moderator);
    if (owned) {
      const form = await visit(target, eventPath, 200, {
        headers: { ...html, cookie: renewedModerator(redirect.headers) },
      });
      assert.match(form.text, /Edit Fixture admin draft/);
    }
  }

  const unknown = "/admin/events/01J00000000000000000000000";
  const encodedKey = eventPath.replace(
    /\/([^/])([^/]*)$/,
    (_segment, first, rest) => `/%${first.charCodeAt(0).toString(16)}${rest}`,
  );
  for (const target of [on, off, hono]) {
    const owned = target === on;
    const missing = await visit(target, `${unknown}/edit?ignored=1`, 301, {
      owned,
      headers: { cookie: await cookie() },
    });
    assert.equal(missing.headers.get("location"), unknown);
    await visit(target, unknown, 404, {
      owned,
      headers: { cookie: renewedModerator(missing.headers) },
    });
    const encoded = "/admin/events/a%2Fb%3Fc%23d%25";
    for (const [path, location] of [
      [encoded, encoded],
      [encodedKey, eventPath],
    ]) {
      const redirect = await visit(target, `${path}/edit?ignored=1`, 301, {
        owned: false,
        headers: { cookie: await cookie() },
      });
      assert.equal(redirect.headers.get("location"), location);
    }
    for (const path of [`${eventPath}/edit/`, `${eventPath}/edit/__data.json`]) {
      const fallback = await visit(target, path, 302, { owned: false });
      assert.equal(fallback.headers.get("location"), "/auth/discord");
    }
    const moderator = await cookie();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const fallback = await visit(target, alias, 404, {
        method,
        owned: false,
        headers: { cookie: moderator },
      });
      assert.equal(fallback.headers.get("location"), null);
      assert.equal(fallback.headers.getSetCookie().length, 0);
    }
  }
  console.log("PASS installed Worker legacy event edit redirect with Kit ownership off and on");
}

export async function assertKitAdminServing({ kit, bookmarks, off, hono, databaseUrl }) {
  await assertActivityLogReadParity({ kit, off, databaseUrl });
  await assertKitAdminAffiliatePrograms({ kit, fallback: off, hono, databaseUrl });
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const { assertRecurringCreateParity } = await import("./kit-admin-recurring-create.mjs");
    await assertRecurringCreateParity({
      kit,
      sql,
      visit,
      session,
      actors: { kit: String(actor + 2n), hono: String(actor + 3n) },
    });
    let moderator = await session(sql, moderatorId, true);
    const member = await session(sql, memberId, false);
    const operatorAuth = { authorization: `Bearer ${FIXTURE_SECRETS.OPS_CONTROL_TOKEN}` };

    for (const target of [kit, hono]) {
      for (const [method, path] of [
        ["POST", "/admin/events/fixture-event/unregistered-action"],
        ["PUT", "/admin/events"],
      ]) {
        const missing = await visit(target, path, 404, {
          method,
          owned: false,
          headers: { ...html, cookie: moderator },
        });
        assert.match(missing.text, /We cannot find that page/);
        assert.equal(missing.headers.get("location"), null);
        assert.equal(missing.headers.getSetCookie().length, 0);
      }
    }
    console.log(
      "PASS installed Worker preserves Hono fallback for unowned Admin actions and methods",
    );

    await visit(off, editor, 302, { owned: false });
    await visit(off, operator, 404, { owned: false });
    const evidencePath = "/admin/queue/source-evidence/1";
    // The evidence handler answers before either mounted guard. The preview
    // must instead stop at the queue guard, before the guest login redirect.
    for (const target of [hono, kit]) {
      const evidence = await visit(target, evidencePath, 404, {
        owned: false,
        headers: operatorAuth,
      });
      assert.deepEqual(JSON.parse(evidence.text), {
        error: "evidence_disabled",
        request_id: evidence.headers.get("x-request-id"),
      });
      const preview = await visit(target, "/admin/queue/failed/1/preview", 404, { owned: false });
      assert.deepEqual(JSON.parse(preview.text), {
        error: "preview_disabled",
        request_id: preview.headers.get("x-request-id"),
      });
      for (const { headers } of [evidence, preview]) {
        assert.match(headers.get("content-type") ?? "", /^application\/json\b/);
        assert.equal(headers.get("location"), null);
        assert.equal(headers.getSetCookie().length, 0);
      }
    }
    console.log("PASS installed Worker preserves Hono queue guard and evidence-handler order");
    const evidenceWrite = await visit(kit, evidencePath, 405, {
      method: "POST",
      owned: false,
      headers: { cookie: moderator },
    });
    assert.equal(evidenceWrite.headers.get("allow"), "GET");
    for (const path of ["/admin", editor, "/admin/no-such-page", legacyCreate]) {
      const owned = path !== "/admin/no-such-page";
      const guest = await visit(kit, path, 302, { owned });
      assert.equal(guest.headers.get("location"), "/auth/discord");
      assert.equal(guest.headers.getSetCookie().length, 1, "one intended-page cookie");
    }
    const reconciliation = await visit(kit, "/admin/reconciliation", 302);
    assert.equal(
      reconciliation.headers.get("location"),
      "/auth/discord?next=%2Fadmin%2Freconciliation",
    );
    await visit(kit, editor, 403, { headers: { ...html, cookie: member } });
    await visit(kit, editor, 200, { method: "HEAD", headers: { cookie: moderator } });

    const refused = await visit(kit, operator, 401, { headers: { cookie: moderator } });
    assert.equal(refused.headers.get("www-authenticate"), "Bearer");
    assert.equal(refused.headers.getSetCookie().length, 0);
    assert.equal(refused.headers.get("referrer-policy"), "no-referrer");
    const head = await visit(kit, operator, 401, { method: "HEAD" });
    assert.equal(head.headers.get("www-authenticate"), "Bearer");
    const admitted = await visit(kit, operator, 200, { headers: operatorAuth });
    assert.match(admitted.text, /Fixture operator value/);
    assert.equal(admitted.headers.getSetCookie().length, 0);
    const allowed = await visit(kit, operator, 200, { method: "HEAD", headers: operatorAuth });
    assert.equal(allowed.headers.get("referrer-policy"), "no-referrer");
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const rejected = await visit(kit, operator, 405, { method, headers: operatorAuth });
      assert.equal(rejected.headers.get("allow"), "GET, HEAD");
      assert.deepEqual(JSON.parse(rejected.text), {
        error: "method_not_allowed",
        request_id: rejected.headers.get("x-request-id"),
      });
      assert.equal(rejected.headers.getSetCookie().length, 0);
    }
    await visit(kit, operator, 413, { method: "POST", body: "x".repeat(4097) });

    const form = { method: "POST", headers: { ...html, cookie: moderator } };
    const guest = await visit(kit, "/admin/events", 303, {
      method: "POST",
      headers: { ...html, ...operatorAuth },
      body: new URLSearchParams(),
    });
    assert.equal(guest.headers.get("location"), "/auth/recover?next=%2Fadmin%2Fevents%2Fnew");
    assert.equal(guest.headers.getSetCookie().length, 1, "one signed expired-write cookie");
    await visit(kit, "/admin/events", 403, {
      ...form,
      headers: { ...form.headers, origin: "https://other.example" },
      body: "x".repeat(65537),
    });
    await visit(kit, "/admin/events", 403, {
      ...form,
      headers: { ...form.headers, cookie: member },
      body: new URLSearchParams(),
    });
    await visit(kit, "/admin/events", 413, { ...form, body: "x".repeat(65537) });

    const invalid = await visit(kit, "/admin/events", 422, {
      ...form,
      body: new URLSearchParams({ description: "Keep this fixture draft" }),
    });
    assert.match(invalid.text, /Give the event a title\./);
    assert.match(invalid.text, /Keep this fixture draft/);
    const direct = await visit(hono, "/admin/events", 422, {
      ...form,
      owned: false,
      body: new URLSearchParams({ description: "Keep this fixture draft" }),
    });
    assert.match(direct.text, /Give the event a title\./);
    assert.equal(invalid.headers.get("content-type"), direct.headers.get("content-type"));

    // Keep these probes on one fixture client so they don't spend the later edit's budget.
    const createProbe = {
      ...form,
      headers: { ...form.headers, "cf-connecting-ip": "192.0.2.186" },
    };
    const directKit = await visit(kit, "/admin/events?/unsupported", 422, {
      ...createProbe,
      body: new URLSearchParams({ description: "Keep this direct fixture draft" }),
    });
    assert.match(directKit.text, /Give the event a title\./);
    assert.match(directKit.text, /Keep this direct fixture draft/);
    assert.equal(directKit.headers.get("content-type"), direct.headers.get("content-type"));
    assert.equal(directKit.headers.getSetCookie().length, 0);

    for (const target of [kit, hono]) {
      const malformed = await visit(target, "/admin/events", 400, {
        ...createProbe,
        owned: target === kit,
        headers: { ...createProbe.headers, "content-type": "multipart/form-data; boundary=broken" },
        body: '--broken\r\nContent-Disposition: form-data; name="title"\r\n\r\nunfinished',
      });
      assert.equal(malformed.headers.get("location"), null);
      assert.equal(malformed.headers.getSetCookie().length, 0);
    }

    const draft = await visit(kit, "/admin/events", 303, {
      ...form,
      body: new URLSearchParams({
        title: "Fixture admin draft",
        description: "Fixture draft notes\nSecond line & example",
        starts_at: "2099-10-01T12:00",
        ends_at: "2099-10-01T13:00",
        timezone: "UTC",
        recurrence_frequency: "weekly",
        recurrence_count: "2",
        recurrence_ends_on: "2099-10-08",
      }),
    });
    const eventPath = draft.headers.get("location")?.split("?")[0];
    assert.match(eventPath ?? "", /^\/admin\/events\/[0-9A-Z]{26}$/);
    assert.equal(draft.headers.get("location"), `${eventPath}?saved=1`);
    // Check the original draft before another fixture edits its title.
    // The missing-route probes can cache public suggestions, so they also
    // need to run before the duplication and publish fixtures seed public events.
    await assertKitEventEditRedirectServing({
      on: bookmarks,
      off,
      hono,
      cookie: () => session(sql, moderatorId, true),
      member,
      eventPath,
    });

    const repeated = await visit(kit, `${eventPath}/duplicate`, 303, {
      ...form,
      body: new URLSearchParams(),
    });
    assert.match(repeated.headers.get("location") ?? "", /^\/admin\/events\/[0-9A-Z]{26}$/);
    assert.notEqual(repeated.headers.get("location"), eventPath);

    const featuredTitle = "Fixture admin feature";
    const featuredBody = new URLSearchParams({ title: featuredTitle });
    const memberDenied = await visit(kit, "/admin/featured", 403, {
      ...form,
      headers: { ...form.headers, cookie: member },
      body: featuredBody,
    });
    assert.equal(memberDenied.headers.getSetCookie().length, 0);
    const saved = await visit(kit, "/admin/featured", 303, {
      ...form,
      body: featuredBody,
    });
    const featuredPath = saved.headers.get("location");
    assert.match(featuredPath ?? "", /^\/admin\/featured\/\d+$/);
    const edit = await visit(kit, featuredPath, 200, { headers: { cookie: moderator } });
    assert.ok(
      edit.text.includes('href="/featured-editor.css"'),
      "Kit serves the Featured editor sheet",
    );
    const create = await visit(kit, "/admin/featured/new", 200, {
      headers: { cookie: renewedModerator(edit.headers) },
    });
    assert.ok(create.text.includes('href="/featured-editor.css"'), "the create page links it");
    const sheet = await fetch(`${kit.origin}/featured-editor.css`, {
      headers: kit.headers,
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(sheet.status, 200, "the Kit Worker serves /featured-editor.css");
    assert.match(sheet.headers.get("content-type") ?? "", /^text\/css/);
    assert.match(await sheet.text(), /\.featured-editor/);
    assert.match(edit.text, /Saved window \(UTC\)/);
    assert.match(edit.text, /aria-describedby="featured-delete-hint"/);
    moderator = renewedModerator(create.headers);
    form.headers.cookie = moderator;
    const baseline = edit.text.match(/name="saved_baseline" value="([0-9a-f]{64})"/)?.[1];
    assert.ok(baseline, "Kit renders the saved version in the native form");
    const probeHeaders = { ...form.headers, "cf-connecting-ip": "192.0.2.185" };
    const directCreate = await visit(kit, "/admin/featured", 422, {
      ...form,
      headers: { ...probeHeaders, "content-type": "application/json" },
      body: "{}",
    });
    assert.match(directCreate.text, /Give it a headline\./);
    assert.equal(directCreate.headers.getSetCookie().length, 0);
    const unverified = await visit(kit, `${featuredPath}?/unsupported`, 400, {
      ...form,
      headers: probeHeaders,
      body: new URLSearchParams({ saved_baseline: "invalid", title: "Keep an unverified draft" }),
    });
    assert.match(unverified.text, /saved version could not be verified/);
    assert.match(unverified.text, /Keep an unverified draft/);
    assert.ok(unverified.text.includes('href="/featured-editor.css"'));
    for (const target of [kit, off]) {
      for (const path of ["/admin/featured", featuredPath]) {
        await visit(target, path, 400, {
          ...form,
          headers: { ...probeHeaders, "content-type": "multipart/form-data; boundary=broken" },
          body: "--broken\r\n",
          owned: target === kit,
        });
        const body = new URLSearchParams({ body: "Keep this featured draft" });
        if (path === featuredPath) body.set("saved_baseline", baseline);
        const rejected = await visit(target, path, 422, { ...form, body, owned: target === kit });
        assert.match(rejected.headers.get("content-type") ?? "", /^text\/html\b/);
        assert.equal(
          rejected.text.includes('href="/featured-editor.css"'),
          target === kit,
          "the Kit validation redisplay loads the same stylesheet as the editor",
        );
        assert.equal(rejected.headers.get("location"), null);
        assert.equal(rejected.headers.getSetCookie().length, 0);
        assert.match(rejected.text, /<div\b[^>]*role="alert"[^>]*data-testid="form-errors"/);
        assert.match(rejected.text, /<a href="#f-title">Headline: Give it a headline\.<\/a>/);
        assert.match(rejected.text, /<p\b[^>]*id="f-title-error"[^>]*>Give it a headline\.<\/p>/);
        const draft = rejected.text.match(
          /<form\b([^>]*\bdata-event-editor=""[^>]*)>([\s\S]*?)<\/form>/,
        );
        assert.ok(draft, "validation returns the featured editor form");
        assert.equal(draft[1].match(/\smethod="([^"]*)"/)?.[1], "post");
        assert.equal(draft[1].match(/\saction="([^"]*)"/)?.[1], path);
        const formBody = draft[2];
        const titleInput = formBody.match(/<input\b[^>]*name="title"[^>]*>/)?.[0] ?? "";
        assert.match(titleInput, /\baria-invalid="true"/);
        assert.match(titleInput, /\baria-describedby="f-title-error"/);
        assert.match(
          formBody,
          /<textarea\b[^>]*name="body"[^>]*>\s*Keep this featured draft\s*<\/textarea>/,
        );
        if (path === featuredPath) {
          assert.ok(formBody.includes(`name="saved_baseline" value="${baseline}"`));
        }
      }
    }
    const featuredRows = await sql`
      select created_by as actor, title from featured_contents
      where created_by in (${moderatorId}, ${memberId})
    `;
    assert.deepEqual(
      [...featuredRows],
      [{ actor: moderatorId, title: featuredTitle }],
      "only the accepted moderator creation persists",
    );
    const featuredAudit = await sql`
      select causer_id as actor, subject_id::text as id, description from activity_log
      where causer_id in (${moderatorId}, ${memberId}) and subject_type = 'FeaturedContent'
    `;
    assert.deepEqual(
      [...featuredAudit],
      [
        {
          actor: moderatorId,
          id: featuredPath.split("/").at(-1),
          description: `created featured content ${featuredTitle}`,
        },
      ],
      "only the accepted creation adds a featured audit row",
    );
    console.log(
      "PASS installed featured create and edit preserve native and direct form responses",
    );
    await visit(hono, featuredPath, 303, {
      ...form,
      owned: false,
      body: new URLSearchParams({ saved_baseline: baseline, title: "Competing fixture edit" }),
    });
    const stale = await visit(kit, featuredPath, 409, {
      ...form,
      body: new URLSearchParams({ saved_baseline: baseline, title: "Keep this unsaved headline" }),
    });
    assert.match(stale.text, /Keep this unsaved headline/);
    assert.ok(stale.text.includes('href="/featured-editor.css"'));
    assert.equal(stale.headers.getSetCookie().length, 0);
    const [{ title }] =
      await sql`select title from featured_contents where created_by = ${moderatorId}`;
    assert.equal(title, "Competing fixture edit");
    moderator = await assertFeaturedAuditFallback({
      kit,
      off,
      sql,
      featuredPath,
      moderatorId,
      form,
      operatorAuth,
    });
    form.headers.cookie = moderator;
    await visit(kit, `${featuredPath}/delete`, 303, {
      ...form,
      body: new URLSearchParams(),
    });
    const [{ count: events }] =
      await sql`select count(*)::int from events where created_by = ${moderatorId}`;
    const [{ count: writes }] =
      await sql`select count(*)::int from activity_log where causer_id = ${moderatorId}`;
    assert.equal(events, 3, "the series has two occurrences and duplicate adds one draft");
    assert.equal(writes, 7, "accepted mutations audit each affected row once");

    await assertAdminDuplicateServing({
      kit,
      off,
      hono,
      sql,
      moderatorId,
      moderator,
      newModerator: () => session(sql, moderatorId, true),
      expiredModerator: () => session(sql, moderatorId, true, undefined, -1),
      renewedModerator,
      member,
      visit,
    });

    // Compare the seeded parameter route with the static form and exact alias.
    let kitEdit;
    for (const target of [bookmarks, off, hono]) {
      const owned = target === bookmarks;
      const cookie = owned ? moderator : await session(sql, moderatorId, true);
      const denied = await visit(target, eventPath, 403, {
        owned,
        headers: { ...html, cookie: member },
      });
      assert.match(denied.text, /You do not have access to this/);
      assert.doesNotMatch(denied.text, /Fixture admin draft|data-event-editor/);
      assert.equal(denied.headers.getSetCookie().length, 0);

      const doc = await visit(target, editor, 200, { owned, headers: { ...html, cookie } });
      assert.match(doc.text, /<form[^>]+method="post"[^>]+action="\/admin\/events"/);
      const existing = await visit(target, eventPath, 200, {
        owned,
        headers: { ...html, cookie: renewedModerator(doc.headers) },
      });
      assert.match(existing.text, /<h1[^>]*>Edit Fixture admin draft<\/h1>/);
      assert.ok(existing.text.includes(`action="${eventPath}"`));
      assert.ok(existing.text.includes(`action="${eventPath}/duplicate"`));
      const current = renewedModerator(existing.headers);
      const alias = `${legacyCreate}?ignored=1&ignored=2&next=%2F%2Fexample.invalid`;
      for (const method of ["HEAD", "GET"]) {
        const login = await visit(target, alias, 302, { method, owned });
        assert.equal(login.headers.get("location"), "/auth/discord");
        const intended = login.headers.getSetCookie();
        assert.equal(intended.length, 1);
        assert.ok(
          intended[0].startsWith(`__Host-two_login_intended=${encodeURIComponent(alias)}.`),
          "the login cookie preserves the requested path and query",
        );
        const refusal = await visit(target, alias, 403, {
          method,
          owned,
          headers: { ...html, cookie: member },
        });
        assert.equal(refusal.headers.get("location"), null);
        assert.equal(refusal.headers.getSetCookie().length, 0);
      }
      const head = await visit(target, alias, 301, {
        method: "HEAD",
        owned,
        headers: { ...html, cookie: current },
      });
      assert.equal(head.headers.get("location"), editor);
      assert.equal(head.headers.getSetCookie().length, 0);
      const legacy = await visit(target, alias, 301, {
        owned,
        headers: { ...html, cookie: current },
      });
      assert.equal(legacy.text, "");
      assert.equal(legacy.headers.get("location"), editor);
      assert.match(legacy.headers.get("content-type") ?? "", /^text\/plain\b/);
      const renewed = renewedModerator(legacy.headers);
      assert.notEqual(renewed, current);
      const legacyEdit = await visit(target, `${eventPath}/edit?ignored=1`, 301, {
        owned,
        headers: { cookie: renewed },
      });
      assert.equal(legacyEdit.headers.get("location"), eventPath);
      const latest = renewedModerator(legacyEdit.headers);
      await visit(target, legacyCreate, 403, {
        ...form,
        owned,
        body: "x".repeat(65537),
        headers: { ...form.headers, cookie: member },
      });
      await visit(target, legacyCreate, 413, {
        ...form,
        owned,
        body: "x".repeat(65537),
        headers: { ...form.headers, cookie: latest },
      });
      if (owned) {
        kitEdit = existing.text;
        moderator = latest;
      }
    }
    console.log("PASS installed Worker admin event route precedence and moderator admission");

    for (const target of [bookmarks, off, hono]) {
      for (const path of [
        `${legacyCreate}/`,
        `${legacyCreate}/__data.json`,
        "/admin/events/%63reate",
        "/admin/events/cre%ZZate",
      ]) {
        const boundary = await visit(target, path, 302, { owned: false });
        assert.equal(boundary.headers.get("location"), "/auth/discord");
      }
      const parameter = await visit(target, "/admin/events/Create", 302, {
        owned: target === bookmarks,
      });
      assert.equal(parameter.headers.get("location"), "/auth/discord");
      const cookie = await session(sql, moderatorId, true);
      for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const fallback = await visit(target, legacyCreate, 404, {
          method,
          owned: false,
          headers: { cookie },
        });
        assert.equal(fallback.headers.get("location"), null);
        assert.equal(fallback.headers.getSetCookie().length, 0);
      }
    }
    console.log("PASS installed Worker legacy event-create redirect with Kit ownership off and on");
    // Draft edits have no Discord mirror.
    assert.ok(kitEdit, "the installed Kit editor was reached");
    await assertEventEditFallback({
      kit,
      off,
      sql,
      eventPath,
      editHtml: kitEdit,
      moderatorId,
      moderatorCookie: moderator,
      member,
    });

    await assertEventCancellation({
      kit,
      off,
      hono,
      visit,
      sql,
      newModerator: () => session(sql, moderatorId, true),
      expiredModerator: () => session(sql, moderatorId, true, undefined, -1),
      renewedModerator,
      member,
      moderatorId,
      directActionQuery,
    });
    await assertAdminPublish({ kit, off, hono, sql, moderatorId, member });
  } finally {
    try {
      // Audit rows are append-only and are isolated by the synthetic actor.
      // The hosted job discards the disposable database at teardown.
      await sql.begin(async (tx) => {
        await tx`delete from featured_contents where created_by in (${moderatorId}, ${memberId})`;
        await tx`delete from events where created_by = ${moderatorId}`;
        await tx`delete from web_throttle_hits
          where bucket in ('admin-write:192.0.2.185', ${`admin-write:${duplicateIp}`})`;
        await tx`delete from web_session_grace where user_id in (${moderatorId}, ${memberId})`;
        await tx`delete from web_sessions where user_id in (${moderatorId}, ${memberId})`;
        const [remaining] = await tx`select
          exists(select 1 from events where created_by = ${moderatorId}) as events,
          exists(select 1 from web_sessions where user_id in (${moderatorId}, ${memberId})) as sessions,
          exists(select 1 from web_session_grace where user_id in (${moderatorId}, ${memberId})) as grace`;
        assert.deepEqual(remaining, { events: false, sessions: false, grace: false });
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log(
    "PASS installed event edit and Hono stale retry preserve one audit row; fixtures cleaned up",
  );
  console.log("PASS Kit admin ownership, isolated bearers, and native form parity");
}

export async function assertInstalledJoinAttemptDetail({ worker, scratch, databaseUrl, start }) {
  const { assertJoinAttemptDetailParity, startJoinAttemptDetailFixture } = await import(
    "./kit-admin-join-attempt-detail.mjs"
  );
  const target = await startJoinAttemptDetailFixture({ worker, scratch, start });
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    await assertJoinAttemptDetailParity({ worker: target, sql, visit, session, renewedModerator });
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function prepareQueuePreviewFixture(worker, entry, operatorId) {
  // The TCP connection stays on loopback. Both Workers see the canonical URL
  // and explicit Origin required by the real queue gate, with synthetic bindings.
  await writeFile(
    entry,
    `
import { withEnv } from "cloudflare:workers";
import worker from ${JSON.stringify(worker)};
const profiles = {
  unset: { KIT_ROUTE_ADMIN: "true" },
  off: { KIT_ROUTE_ADMIN: "true", KIT_ROUTE_ADMIN_QUEUE_PREVIEW: "false" },
  on: { KIT_ROUTE_ADMIN_QUEUE_PREVIEW: "true" },
  disabled: { KIT_ROUTE_ADMIN_QUEUE_PREVIEW: "true", QUEUE_RECONCILE_PREVIEW_ENABLED: "false" },
};
let unexpectedHttp = false;
globalThis.fetch = async () => {
  unexpectedHttp = true;
  throw new Error("Unexpected outbound queue preview fixture request");
};
export default {
  async fetch(incoming, env, context) {
    const local = new URL(incoming.url);
    if (local.pathname === "/favicon.ico") return worker.fetch(incoming, env, context);
    const profile = incoming.headers.get("x-fixture-preview-profile");
    if (!Object.hasOwn(profiles, profile)) return new Response(null, { status: 400 });
    const bindings = {
      ...env, APP_URL: ${JSON.stringify(STAGING_ORIGIN)}, KIT_ROUTE_ADMIN: "false",
      QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
      QUEUE_RECONCILE_OPERATOR_ID: ${JSON.stringify(operatorId)}, ...profiles[profile],
    };
    const url = new URL(bindings.APP_URL);
    url.pathname = local.pathname;
    url.search = local.search;
    const request = new Request(url, incoming);
    request.headers.delete("x-fixture-preview-profile");
    request.headers.set("host", url.host);
    const origin = request.headers.get("origin");
    if (origin === local.origin) request.headers.set("origin", url.origin);
    else if (origin === "") request.headers.delete("origin");
    const response = await withEnv(bindings, () => worker.fetch(request, bindings, context));
    if (unexpectedHttp) throw new Error("Queue preview fixture attempted outbound HTTP");
    return response;
  },
};\n`,
  );
}

export async function assertKitQueuePreviewServing({
  worker,
  honoWorker,
  scratch,
  databaseUrl,
  start,
}) {
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const operatorId = String(actor);
  const otherModerator = String(actor + 1n);
  const member = String(actor + 2n);
  const jobId = randomUUID();
  const sourceKey = `sync-event:01${randomBytes(12).toString("hex").toUpperCase()}`;
  const sql = postgres(databaseUrl, { max: 1 });
  const requestId = "0123456789abcdef";
  function contract(result) {
    const headers = new Headers(result.headers);
    headers.delete("date");
    headers.delete("x-two-renderer");
    // Keep cookie presence in the header contract. Check rotation and attributes separately.
    if (headers.has("set-cookie")) headers.set("set-cookie", "");
    return Object.fromEntries(headers);
  }

  try {
    const [failure] = await sql`insert into queue_failed_jobs (job_id, kind, key, reason)
      values (${jobId}, 'sync-event', ${sourceKey}, 'synthetic private diagnostics')
      returning id::text, failed_at`;
    const failureId = failure.id;
    const path = `/admin/queue/failed/${failureId}/preview`;
    const targets = {};
    for (const [name, entrypoint] of [
      ["hono", honoWorker],
      ["kit", worker],
    ]) {
      const entry = join(scratch, `queue-preview-${name}.mjs`);
      await prepareQueuePreviewFixture(entrypoint, entry, operatorId);
      targets[name] = await start(name, entry);
    }
    async function read(
      target,
      profile,
      status,
      {
        url = path,
        actor,
        method,
        origin,
        accept = "application/json",
        encoding = "identity",
        owned = false,
      } = {},
    ) {
      const cookie = actor ? await session(sql, actor, actor !== member) : undefined;
      const response = await visit(target, url, status, {
        method,
        owned,
        headers: {
          accept,
          "accept-encoding": encoding,
          "cf-ray": requestId,
          "if-none-match": "*",
          "x-fixture-preview-profile": profile,
          ...(cookie ? { cookie } : {}),
          ...(origin === undefined ? {} : { origin }),
        },
      });
      assert.equal(response.headers.get("x-request-id"), requestId);
      assert.equal(response.headers.get("etag"), null);
      return { ...response, cookie };
    }
    async function compareRefusal(profile, status, options, error, cookies = "none") {
      for (const encoding of ["identity", "gzip"]) {
        const baseline = await read(targets.hono, profile, status, { ...options, encoding });
        const candidate = await read(targets.kit, profile, status, {
          ...options,
          encoding,
          owned: true,
        });
        assert.deepEqual(contract(candidate), contract(baseline), `${status} ${encoding} headers`);
        assert.equal(candidate.text, baseline.text);
        if (error) assert.deepEqual(JSON.parse(candidate.text), { error, request_id: requestId });
        for (const result of [baseline, candidate]) {
          assert.equal(result.headers.getSetCookie().length, cookies === "none" ? 0 : 1);
          if (cookies === "renewed") assertRenewed(result);
        }
        if (cookies === "intended") {
          assert.equal(candidate.headers.get("location"), "/auth/discord");
          assert.ok(candidate.headers.getSetCookie()[0].startsWith("__Host-two_login_intended="));
          assert.ok(candidate.headers.getSetCookie()[0] === baseline.headers.getSetCookie()[0]);
        }
      }
    }
    function assertRenewed(result) {
      assert.ok(renewedModerator(result.headers) !== result.cookie);
      const attributes = result.headers.getSetCookie()[0].split(";").slice(1);
      assert.deepEqual(attributes, [
        " Max-Age=7200",
        " Path=/",
        " HttpOnly",
        " Secure",
        " SameSite=Lax",
      ]);
    }
    const receipts =
      () => sql`select log_name, description, subject_type, subject_id, causer_type, causer_id, event, properties
      from activity_log where description = 'queue.failed.preview'
        or causer_id in (${operatorId}, ${otherModerator}, ${member})
        or (subject_type = 'queue_failed_jobs' and subject_id = ${failureId}) order by id`;

    await compareRefusal("disabled", 404, { actor: operatorId }, "preview_disabled");
    await compareRefusal("on", 403, { actor: operatorId, origin: "" }, "cross_origin");
    await compareRefusal("on", 302, {}, undefined, "intended");
    await compareRefusal("on", 403, { actor: member });
    await compareRefusal("on", 403, { actor: member, accept: "text/html" });
    await compareRefusal("on", 403, { actor: otherModerator }, "operator_required", "renewed");
    await compareRefusal(
      "on",
      422,
      { actor: operatorId, url: `${path}?extra=1` },
      "invalid_failure_id",
      "renewed",
    );
    await compareRefusal(
      "on",
      422,
      { actor: operatorId, url: path.replace(`/${failureId}/`, `/0${failureId}/`) },
      "invalid_failure_id",
      "renewed",
    );
    await compareRefusal(
      "on",
      404,
      { actor: operatorId, url: path.replace(`/${failureId}/`, "/9007199254740991/") },
      "failure_not_found",
      "renewed",
    );
    assert.equal((await receipts()).length, 0, "refusals leave no operational receipt");
    console.log("PASS installed Kit queue preview admission, refusal and cache match direct Hono");

    const encodedId = `%${failureId.charCodeAt(0).toString(16)}${failureId.slice(1)}`;
    const encodedPath = path.replace(`/${failureId}/`, `/${encodedId}/`);
    for (const [method, url] of [
      ["HEAD", path],
      ["POST", path],
      ["OPTIONS", path],
      ["GET", `${path}/`],
      ["GET", `${path}/__data.json`],
      ["GET", path.replace("/failed/", "/%66ailed/")],
      ["GET", encodedPath],
      ["GET", path.replace(`/${failureId}/`, `/${failureId}%2F1/`)],
      ["GET", path.replace(`/${failureId}/`, `/${failureId}/1/`)],
    ]) {
      const options = { url, method };
      const baseline = await read(targets.hono, "disabled", 404, options);
      const fallback = await read(targets.kit, "disabled", 404, options);
      assert.deepEqual(contract(fallback), contract(baseline));
      assert.equal(fallback.text, baseline.text);
    }

    let expectedReceipts = 0;
    async function readSuccess(name, profile, options = {}) {
      const result = await read(targets[name], profile, 200, { actor: operatorId, ...options });
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.equal(result.headers.getSetCookie().length, 1);
      assertRenewed(result);
      const body = JSON.parse(result.text);
      assert.equal(new Date(body.observedAt).toISOString(), body.observedAt);
      assert.deepEqual(body, {
        previewOnly: true,
        failure: {
          id: Number(failureId),
          kind: "sync-event",
          failedAt: failure.failed_at.toISOString(),
        },
        observedAt: body.observedAt,
        disposition: {
          action: "keep",
          reason: "source is missing; preserve dead row for operator review",
        },
      });
      const logged = await receipts();
      assert.equal(
        logged.length,
        ++expectedReceipts,
        "exactly one operational receipt per success",
      );
      assert.deepEqual(logged.at(-1), {
        log_name: "operations",
        description: "queue.failed.preview",
        subject_type: "queue_failed_jobs",
        subject_id: failureId,
        causer_type: "User",
        causer_id: operatorId,
        event: "view",
        properties: {
          disposition: { before: null, after: "keep" },
          observedAt: { before: null, after: body.observedAt },
        },
      });
      return contract(result);
    }
    const baselineHeaders = await readSuccess("hono", "on");
    for (const [name, profile, owned, url = path] of [
      ["kit", "unset", false],
      ["kit", "off", false],
      ["kit", "on", true],
      ["hono", "on", false, encodedPath],
      ["kit", "on", false, encodedPath],
    ]) {
      assert.deepEqual(await readSuccess(name, profile, { owned, url }), baselineHeaders);
    }
    const gzipHeaders = await readSuccess("hono", "on", { encoding: "gzip" });
    assert.deepEqual(
      await readSuccess("kit", "on", { encoding: "gzip", owned: true }),
      gzipHeaders,
    );

    // This job owns the disposable DB. Reject only new operational preview
    // receipts during the refusal comparison, then restore the fixture schema.
    await sql`alter table activity_log add constraint fixture_queue_preview_audit_failure
      check (description is distinct from 'queue.failed.preview') not valid`;
    try {
      await compareRefusal("on", 503, { actor: operatorId }, "preview_unavailable", "renewed");
    } finally {
      await sql`alter table activity_log drop constraint fixture_queue_preview_audit_failure`;
    }
    assert.equal((await receipts()).length, expectedReceipts);
    const [retained] = await sql`select id::text, kind, key, reason, failed_at
      from queue_failed_jobs where job_id = ${jobId}`;
    assert.deepEqual(retained, {
      ...failure,
      kind: "sync-event",
      key: sourceKey,
      reason: "synthetic private diagnostics",
    });
    console.log(
      "PASS installed Kit queue preview owns only the exact GET, preserves Hono fallback, and refuses on audit failure",
    );
  } finally {
    try {
      // The audit table is append-only. Its synthetic receipts leave with the
      // job's disposable database, as do the other installed admin receipts.
      await sql`delete from queue_failed_jobs where job_id = ${jobId}`;
      await sql`delete from web_sessions where user_id in (${operatorId}, ${otherModerator}, ${member})`;
    } finally {
      await sql.end();
    }
  }
}
