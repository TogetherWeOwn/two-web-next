import assert from "node:assert/strict";
import { newEventKey } from "../../src/admin/validation-event-keys.ts";
import { parseRenderedPage, renderedAttribute, renderedElements } from "../rendered-page.mjs";

export const cancellationFormIp = "192.0.2.199";
export const cancellationDirectIp = "192.0.2.196";

export async function assertEventCancellation({
  kit,
  off,
  hono,
  visit,
  sql,
  newModerator,
  renewedModerator,
  member,
  moderatorId,
  directActionQuery,
}) {
  const html = { accept: "text/html" };
  const moderator = await newModerator();
  const keys = [];
  const eventPath = (row) => `/admin/events/${row.event_key}`;
  const queueKey = (row) => `sync-event:${row.event_key}`;

  async function seed(status, key = newEventKey()) {
    const row = {
      event_key: key,
      title: `Fixture cancellation ${status}`,
      status,
      starts_at: status === "past" ? "2000-10-01T12:00Z" : "2099-10-01T12:00Z",
      ends_at: status === "past" ? "2000-10-01T13:00Z" : "2099-10-01T13:00Z",
      created_by: moderatorId,
    };
    await sql`insert into events ${sql(row)}`;
    keys.push(queueKey(row));
    return row;
  }

  async function snapshot(row) {
    const [event] = await sql`
      select status, updated_at::text from events where event_key = ${row.event_key}
    `;
    const activity = await sql`
      select id, description, causer_id, properties from activity_log
      where subject_type = 'Event' and subject_id = ${row.event_key} order by id
    `;
    const jobs = await sql`
      select job_id, kind from queue_jobs where key = ${queueKey(row)} order by job_id
    `;
    const [lease] = await sql`
      select owner_token from job_unique_locks where key = ${queueKey(row)}
    `;
    return { event, activity: [...activity], jobs: [...jobs], lease };
  }

  async function throttleHits(bucket) {
    const [{ count }] = await sql`
      select count(*)::int from web_throttle_hits where bucket = ${bucket}
    `;
    return count;
  }

  try {
    for (const [target, query] of [kit, off, hono].flatMap((worker) => [
      [worker, ""],
      [worker, directActionQuery],
    ])) {
      const owned = target === kit;
      const bucket = `admin-write:${query ? cancellationDirectIp : cancellationFormIp}`;
      const draft = await seed("draft");
      const published = await seed("published");
      const past = await seed("past");
      const invalid = await seed("draft", `malformed-${newEventKey()}`);
      const missing = { event_key: newEventKey() };
      async function post(
        row,
        status,
        {
          worker = target,
          action = `${eventPath(row)}/cancel`,
          headers,
          body = new URLSearchParams(),
          expectedHits = 1,
          sends = 0,
        } = {},
      ) {
        const label = `${worker.name} ${query ? "direct" : "native"} cancellation (${status})`;
        const hitsBefore = await throttleHits(bucket);
        const result = await visit(worker, action + query, status, {
          method: "POST",
          owned: worker === kit,
          body,
          headers: { ...html, cookie: moderator, ...headers },
        });
        assert.equal((await throttleHits(bucket)) - hitsBefore, expectedHits, `${label} spend`);
        const attempts = JSON.parse(result.headers.get("x-fixture-cancel-queue"));
        assert.ok(Array.isArray(attempts), `${label} used the queue trap`);
        assert.equal(attempts.length, sends, `${label} queue sends`);
        return { ...result, receipt: attempts[0] };
      }

      const untouched = await snapshot(draft);
      assert.equal(untouched.event.status, "draft");
      const guest = await post(draft, 303, { headers: { cookie: "" }, expectedHits: 0 });
      assert.equal(
        guest.headers.get("location"),
        `/auth/recover?next=${encodeURIComponent(eventPath(draft))}`,
      );
      assert.equal(guest.headers.getSetCookie().length, 1);
      const overCap = new URLSearchParams({ pad: "x".repeat(4093) });
      for (const [status, options] of [
        [403, { headers: { cookie: member }, body: overCap }],
        [403, { headers: { origin: "https://other.example" }, body: overCap }],
        [413, { body: overCap }],
      ]) {
        const denied = await post(draft, status, { ...options, expectedHits: 0 });
        assert.equal(denied.headers.get("location"), null);
        assert.equal(denied.headers.getSetCookie().length, 0);
        assert.doesNotMatch(denied.text, /Fixture cancellation/);
      }
      assert.deepEqual(await snapshot(draft), untouched);

      for (const row of [invalid, missing]) {
        const before = await snapshot(row);
        const refused = await post(row, 404);
        assert.match(refused.text, /Event not found/);
        assert.equal(refused.headers.get("location"), null);
        assert.equal(refused.headers.getSetCookie().length, 0);
        assert.deepEqual(await snapshot(row), before);
      }

      for (const row of [draft, published]) {
        const before = await snapshot(row);
        assert.equal(before.event.status, row.status);
        assert.deepEqual(before.activity, []);
        assert.deepEqual(before.jobs, []);

        const options = { sends: 1 };
        if (query) {
          options.body = new URLSearchParams({ pad: "x".repeat(4092) });
        } else {
          const editor = await visit(target, eventPath(row), 200, {
            owned,
            headers: { ...html, cookie: await newModerator() },
          });
          const forms = [...renderedElements(parseRenderedPage(editor.text), { tag: "form" })];
          const matching = forms.filter(
            (form) => renderedAttribute(form, "action") === `${eventPath(row)}/cancel`,
          );
          assert.equal(matching.length, 1, "the editor renders one native cancellation form");
          assert.equal(renderedAttribute(matching[0], "method"), "post");
          options.action = renderedAttribute(matching[0], "action");
          options.headers = { cookie: renewedModerator(editor.headers) };
        }
        const saved = await post(row, 303, options);
        assert.equal(saved.headers.get("location"), eventPath(row));
        assert.equal(saved.headers.getSetCookie().length, 0);
        const { message, delay, committed: visibleAtSend } = saved.receipt;
        assert.equal(message.kind, "sync-event");
        assert.equal(message.eventKey, row.event_key);
        assert.match(message.idempotencyKey, /^[a-f0-9-]{36}$/);
        assert.equal(message.requestId, saved.headers.get("x-request-id"));
        assert.equal(delay, 10);
        const committed = await snapshot(row);
        assert.equal(committed.event.status, "cancelled");
        assert.notEqual(committed.event.updated_at, before.event.updated_at);
        assert.deepEqual(committed.jobs, [{ job_id: message.jobId, kind: "sync-event" }]);
        assert.equal(committed.activity.length, 1, "one committed audit row");
        const [{ description, causer_id, properties }] = committed.activity;
        assert.equal(causer_id, moderatorId);
        assert.equal(description, `cancelled event ${row.title}`);
        assert.deepEqual(properties, { status: { before: row.status, after: "cancelled" } });
        assert.deepEqual(
          visibleAtSend,
          { status: "cancelled", audit: [{ description, causer_id, properties }] },
          "the queue sees the committed event and moderator audit when it receives the job",
        );

        // Settle the trapped job so its lease cannot mask a dispatch on replay.
        assert.ok(committed.lease?.owner_token, "the dispatch owns a sync lease");
        assert.equal(message.leaseToken, committed.lease.owner_token);
        await sql.begin(async (tx) => {
          const removed = await tx`
            delete from queue_jobs where job_id = ${message.jobId} and key = ${queueKey(row)}
          `;
          const released = await tx`
            delete from job_unique_locks where key = ${queueKey(row)}
            and owner_token = ${message.leaseToken}
          `;
          assert.equal(removed.count, 1, "the trapped job was settled");
          assert.equal(released.count, 1, "the trapped job's lease was released");
        });
        const settled = { ...committed, jobs: [], lease: undefined };
        assert.deepEqual(await snapshot(row), settled);
        // Replay through the owning route and across the default Hono handoff.
        for (const worker of new Set([target, owned ? off : kit])) {
          const stale = await post(row, 422, { worker });
          assert.equal(stale.headers.get("location"), null);
          assert.equal(stale.headers.getSetCookie().length, 0);
          assert.match(stale.text, /A cancelled event stays cancelled/);
          assert.ok(stale.text.includes(`href="${eventPath(row)}"`));
          assert.doesNotMatch(stale.text, /<form[^>]+action="[^"]*\/cancel"/);
          assert.deepEqual(
            await snapshot(row),
            settled,
            "stale POST preserves the audit and state without reacquiring a sync lease",
          );
        }
      }

      const pastState = await snapshot(past);
      assert.equal(pastState.event.status, "past");
      const refused = await post(past, 422);
      assert.equal(refused.headers.get("location"), null);
      assert.match(refused.text, /Only a draft or a published event can be cancelled\./);
      assert.ok(refused.text.includes(`href="${eventPath(past)}"`));
      assert.deepEqual(await snapshot(past), pastState);
    }
  } finally {
    const buckets = [cancellationFormIp, cancellationDirectIp].map((ip) => `admin-write:${ip}`);
    await sql.begin(async (tx) => {
      if (keys.length) {
        await tx`delete from queue_jobs where key in ${tx(keys)}`;
        await tx`delete from job_unique_locks where key in ${tx(keys)}`;
      }
      await tx`delete from web_throttle_hits where bucket in ${tx(buckets)}`;
    });
  }
  console.log(
    "PASS installed Worker Admin cancellation forms and direct submissions, cap, admission, refusals, audit and write-back",
  );
}
