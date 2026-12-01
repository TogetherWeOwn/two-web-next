import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { parse } from "parse5";
import postgres from "postgres";
import { attr, elements, submittedFields } from "../../test/helpers/kit-edit-controls.ts";
import { renewedModerator, session, visit } from "./kit-admin-serving.mjs";

export async function assertFeaturedDeleteParity({ kit, off, databaseUrl }) {
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const ip = "192.0.2.194";
  const bucket = `admin-write:${ip}`;
  const sql = postgres(databaseUrl, { max: 1 });
  const title = `Disposable featured delete fixture ${moderatorId}`;
  const witness = `Refreshed delete homepage fixture ${moderatorId}`;
  const body = "Synthetic copy for the delete receipt";
  const url = "https://example.invalid/featured";
  const imageUrl = "https://example.invalid/featured.png";
  const imageAlt = "Synthetic featured image";
  const startsAt = "2000-01-01 12:00:00.123456";
  const endsAt = "2099-01-01 12:00:00.654321";
  const position = 3;
  const list = "/admin/featured";
  const html = { accept: "text/html" };
  const homepage = () => visit(kit, "/", 200, { headers: html });

  async function snapshot(id) {
    const [row] = await sql`select * from featured_contents where id = ${id}`;
    const receipts = await sql`
      select log_name, causer_id, description, properties from activity_log
      where subject_type = 'FeaturedContent' and subject_id = ${String(id)} order by id
    `;
    return { row, receipts: [...receipts] };
  }

  async function throttleHits() {
    const [row] =
      await sql`select count(*)::int as hits from web_throttle_hits where bucket = ${bucket}`;
    return row.hits;
  }

  try {
    const moderator = await session(sql, moderatorId, true);
    const member = await session(sql, memberId, false);
    const expired = await session(sql, moderatorId, true, undefined, -1);
    const [nativeRow, directRow, honoRow] = await sql`
      insert into featured_contents
        (title, body, url, image_url, image_alt, starts_at, ends_at, position, is_published, created_by)
      select seed.title, ${body}, ${url}, ${imageUrl}, ${imageAlt}, ${`${startsAt}+00`}::timestamptz,
        ${`${endsAt}+00`}::timestamptz, ${position}, seed.published, ${moderatorId}
      from (values (${title + " native"}::text, true), (${title + " direct"}, false),
                   (${title + " fallback"}, true)) as seed(title, published)
      returning id, title
    `;
    const editorPath = `${list}/${nativeRow.id}`;
    const editor = await visit(kit, editorPath, 200, { headers: { ...html, cookie: moderator } });
    const forms = elements(parse(editor.text)).filter(
      (node) => node.tagName === "form" && attr(node, "action") === `${editorPath}/delete`,
    );
    assert.equal(forms.length, 1, "the Kit editor renders one delete form");
    const [deleteForm] = forms;
    assert.equal(attr(deleteForm, "method"), "post");
    const cookie = renewedModerator(editor.headers);

    // The direct Kit deletion retires any homepage cache left by earlier fixtures.
    for (const [target, id, native] of [
      [kit, directRow.id, false],
      [kit, nativeRow.id, true],
      [off, honoRow.id, false],
    ]) {
      const owned = target === kit;
      const editPath = `${list}/${id}`;
      const path = `${editPath}/delete`;
      const directPath = path + "?/unsupported";
      const headers = { ...html, "cf-connecting-ip": ip, "x-forwarded-for": ip };
      const form = { method: "POST", owned, body: new URLSearchParams() };
      const admitted = { ...form, headers: { ...headers, cookie } };
      const json = {
        ...admitted,
        headers: { ...admitted.headers, "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(4086) }),
      };
      const before = await snapshot(id);
      assert.equal(before.row.created_by, moderatorId);
      assert.deepEqual(before.receipts, []);

      if (native) {
        const warm = await homepage();
        assert.ok(warm.text.includes(nativeRow.title), "the homepage caches the published slot");
        assert.ok(warm.text.includes(honoRow.title), "the warm cache includes the witness row");
        assert.ok(!warm.text.includes(witness), "the warm cache predates the witness change");
        await sql`update featured_contents set body = ${witness} where id = ${honoRow.id}`;
      }

      const hits = await throttleHits();
      const guest = await visit(target, path, 303, { ...form, headers });
      assert.equal(guest.headers.get("location"), "/auth/recover?next=%2Fadmin%2Ffeatured");
      assert.equal(guest.headers.getSetCookie().length, 1);
      const referer = target.origin + editPath;
      const recovery = `/auth/recover?next=${encodeURIComponent(editPath)}`;
      const expiredForm = await visit(target, path, 303, {
        ...form,
        headers: { ...headers, cookie: expired, referer },
      });
      assert.equal(expiredForm.headers.get("location"), recovery);
      const expiredCookies = expiredForm.headers.getSetCookie();
      assert.equal(expiredCookies.length, 1);
      assert.ok(expiredCookies[0].startsWith("__Host-two_expired_write="));
      const expiredJson = await visit(target, directPath, 401, {
        ...json,
        headers: { ...json.headers, cookie: expired, referer },
      });
      assert.deepEqual(JSON.parse(expiredJson.text), {
        error: "unauthenticated",
        recovery,
        request_id: expiredJson.headers.get("x-request-id"),
      });
      assert.equal(expiredJson.headers.get("location"), null);
      assert.equal(expiredJson.headers.getSetCookie().length, 0);
      const denied = await visit(target, path, 403, {
        ...form,
        headers: { ...headers, cookie: member },
      });
      assert.match(denied.text, /You do not have access to this/);
      assert.equal(denied.headers.get("location"), null);
      assert.equal(denied.headers.getSetCookie().length, 0);
      await visit(target, path, 403, {
        ...admitted,
        headers: { ...admitted.headers, origin: "https://cross-origin.invalid" },
      });
      assert.equal(await throttleHits(), hits, "admission refusals do not spend throttle");
      await visit(target, path, 413, {
        ...admitted,
        body: new URLSearchParams({ pad: "x".repeat(4093) }),
      });
      assert.equal(await throttleHits(), hits, "an oversized form does not spend throttle");

      for (const invalidId of [`0${id}`, "2147483648"]) {
        const invalid = await visit(target, `${list}/${invalidId}/delete`, 404, admitted);
        assert.match(invalid.text, /Featured content not found/);
      }

      await sql.begin(async (tx) => {
        await tx`select id from featured_contents where id = ${id} for update`;
        const busy = await visit(target, path, 503, admitted);
        assert.equal(busy.headers.get("location"), null);
        assert.doesNotMatch(busy.text, /55P03|57014|select.+featured_contents/i);
      });
      assert.deepEqual(await snapshot(id), before, "refusals leave the row and audit untouched");
      if (native) {
        const held = await homepage();
        assert.ok(held.text.includes(nativeRow.title), "a failed delete keeps the slot visible");
        assert.ok(!held.text.includes(witness), "a failed delete keeps the warm cache");
      }

      const hitsBeforeDelete = await throttleHits();
      const submission = native
        ? { ...admitted, body: new URLSearchParams(submittedFields(deleteForm)) }
        : json;
      const deleted = await visit(target, native ? path : directPath, 303, submission);
      assert.equal(deleted.headers.get("location"), list);
      assert.equal(deleted.headers.getSetCookie().length, 0);
      assert.equal(await throttleHits(), hitsBeforeDelete + 1, "an accepted form spends throttle");
      const after = await snapshot(id);
      assert.equal(after.row, undefined);
      assert.deepEqual(after.receipts, [
        {
          log_name: "default",
          causer_id: moderatorId,
          description: `deleted featured content ${before.row.title}`,
          properties: {
            title: { before: before.row.title, after: null },
            body: { before: before.row.body, after: null },
            url: { before: url, after: null },
            imageUrl: { before: imageUrl, after: null },
            imageAlt: { before: imageAlt, after: null },
            isPublished: { before: before.row.is_published, after: null },
            position: { before: position, after: null },
            startsAt: { before: startsAt, after: null },
            endsAt: { before: endsAt, after: null },
          },
        },
      ]);
      if (native) {
        const refreshed = await homepage();
        assert.ok(!refreshed.text.includes(nativeRow.title), "commit retires the cached slot");
        assert.ok(refreshed.text.includes(witness), "commit refreshes the homepage cache");
      }

      for (const replayTarget of [kit, off]) {
        const missing = await visit(replayTarget, path, 404, {
          ...admitted,
          owned: replayTarget === kit,
        });
        assert.match(missing.text, /Featured content not found/);
        assert.equal(missing.headers.get("location"), null);
      }
      assert.deepEqual(await snapshot(id), after, "a repeat does not add a deletion receipt");
    }
  } finally {
    try {
      // Receipts are append-only. The hosted job discards the disposable database.
      await sql`delete from featured_contents where created_by = ${moderatorId}`;
      await sql`delete from web_sessions where user_id in (${moderatorId}, ${memberId})`;
      await sql`delete from web_throttle_hits where bucket = ${bucket}`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  console.log(
    "PASS installed Worker featured delete native and direct submissions, recovery, cap, bounded write, full snapshot audit, cache retirement, replay, and Hono fallback",
  );
}
