import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { session, visit } from "./kit-admin-serving.mjs";

export async function assertFeaturedDeleteParity({ kit, off, databaseUrl }) {
  const actor = 900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`);
  const moderatorId = String(actor);
  const memberId = String(actor + 1n);
  const ip = "192.0.2.194";
  const bucket = `admin-write:${ip}`;
  const sql = postgres(databaseUrl, { max: 1 });
  const title = `Disposable featured delete fixture ${moderatorId}`;
  const witness = `${title} fallback`;
  const body = "Synthetic copy for the delete receipt";
  const startsAt = "2000-01-01 12:00:00.123456";
  const homepage = () => visit(kit, "/", 200, { headers: { accept: "text/html" } });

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
    // A published row inserted after the homepage read appears only on cache refresh.
    assert.ok(!(await homepage()).text.includes(witness), "the warm cache predates the witness");
    const [kitRow, honoRow] = await sql`
      insert into featured_contents (title, body, starts_at, is_published, created_by)
      values (${title}, ${body}, ${`${startsAt}+00`}, false, ${moderatorId}),
             (${witness}, ${body}, ${`${startsAt}+00`}, true, ${moderatorId}) returning id
    `;
    const list = "/admin/featured";

    for (const [target, id] of [
      [kit, kitRow.id],
      [off, honoRow.id],
    ]) {
      const owned = target === kit;
      const path = `${list}/${id}/delete`;
      const headers = { accept: "text/html", "cf-connecting-ip": ip, "x-forwarded-for": ip };
      const form = { method: "POST", owned, body: new URLSearchParams() };
      const admitted = { ...form, headers: { ...headers, cookie: moderator } };
      const before = await snapshot(id);
      assert.equal(before.row.created_by, moderatorId);
      assert.deepEqual(before.receipts, []);

      const guest = await visit(target, path, 303, { ...form, headers });
      assert.equal(guest.headers.get("location"), "/auth/recover?next=%2Fadmin%2Ffeatured");
      assert.equal(guest.headers.getSetCookie().length, 1);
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
      const hits = await throttleHits();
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
      if (owned) {
        assert.ok(!(await homepage()).text.includes(witness), "a failed delete keeps the cache");
      }

      const hitsBeforeDelete = await throttleHits();
      const deleted = await visit(target, path, 303, {
        ...admitted,
        // The installed admin journey also submits the browser's default form.
        headers: { ...admitted.headers, "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(4086) }),
      });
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
            body: { before: body, after: null },
            isPublished: { before: !owned, after: null },
            position: { before: 0, after: null },
            startsAt: { before: startsAt, after: null },
          },
        },
      ]);
      if (owned) {
        assert.ok((await homepage()).text.includes(witness), "commit refreshes the homepage cache");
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
    "PASS installed Worker featured delete admission, direct submission, transaction audit, and Hono fallback",
  );
}
