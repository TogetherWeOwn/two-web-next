// route-inventory: POST /api/agent-events
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { transitionEvent, updateEvent } from "../src/admin/store";
import { parseEventForm, ValidationError } from "../src/admin/validation";
import { dispatchWriteBack } from "../src/admin/writeback";
import {
  DEFAULT_CONFIG,
  handleAgentEvent,
  type IngressConfig,
  type IngressEffects,
} from "../src/agent-events/service";
import { signedEventReader } from "../src/bot/event-read";
import { sha256Hex } from "../src/bot/signer";
import type { Env } from "../src/env";
import { ICS_SEQUENCE_BASE } from "../src/events/feeds";
import type { QueueMessage } from "../src/jobs/types";
import { createMemorySessionStore } from "../src/sessions";
import app from "./app";
import {
  agentCfg,
  barrier,
  BASE_FIELDS,
  insertGrant,
  resetAgentTables,
} from "./helpers/agent-events-harness";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

type TrackedSync = Extract<QueueMessage, { kind: "sync-event" }>;
vi.mock("../src/jobs/worker", () => ({
  enqueueSyncEvent: async (env: Env, message: TrackedSync) => {
    await env.SYNC_EVENT_QUEUE!.send(
      { ...message, jobId: crypto.randomUUID() },
      { delaySeconds: 10 },
    );
    return true;
  },
}));

const CALLER = "shared-ingress-fixture";
const STAGING = DEFAULT_CONFIG.stagingGuildId;
const cfg: IngressConfig = agentCfg({
  callerAgentId: CALLER,
  lockWaitMs: 1500,
  mutatingPerMinute: 40,
});
const FIELDS = {
  ...BASE_FIELDS,
  title: "Agent shared proof",
  game: "Chess",
  description: "Shared public event",
  starts_at: "2099-07-01 20:00",
  ends_at: "2099-07-01 22:00",
  location: "Voice",
  capacity: 2,
};
const ENDED_MSG = "An event that has already ended cannot be published. Update its dates first.";
const unavail = (reason: string) => ({ unavailable: "verification_unavailable", reason });

describe.skipIf(!process.env.DATABASE_URL)(
  "agent-events lifecycle, shared surface, fold round-trip, and ended drafts (Postgres)",
  () => {
    let fixture: MemberDataFixture;
    let sql: postgres.Sql;
    let cred: string;
    let env: Env;
    let effects: IngressEffects;
    const sent: TrackedSync[] = [];
    const sentStatuses: string[] = [];
    const wbCalls: { eventKey: string; status: string }[] = [];

    const call = (
      op: string,
      rest: Record<string, unknown> = {},
      opts: { cred?: string | null; config?: IngressConfig; deps?: IngressEffects } = {},
    ) =>
      handleAgentEvent(
        sql,
        opts.config ?? cfg,
        { op, idempotency_key: randomUUID(), ...rest },
        opts.cred === undefined ? cred : opts.cred,
        null,
        opts.deps ?? effects,
      );
    const create = async (fields: Record<string, unknown> = FIELDS) => {
      const r = await call("create", { fields });
      expect(r.status).toBe(201);
      return r.body.event_key as string;
    };
    const iso = (d: Date | string) => new Date(d).toISOString();
    const rowOf = async (ek: string) => {
      const [r] =
        await sql`SELECT title, location, starts_at, ends_at, status, agent_version, updated_at, ics_sequence::text AS rev FROM events WHERE event_key = ${ek}`;
      return {
        title: r!.title as string,
        location: r!.location as string,
        startsAt: iso(r!.starts_at),
        endsAt: iso(r!.ends_at),
        status: r!.status as string,
        agentVersion: r!.agent_version as number,
        updatedAt: iso(r!.updated_at),
        rev: BigInt(r!.rev),
      };
    };
    const okUpdateAudits = async (ek: string) =>
      (
        await sql`SELECT count(*)::int AS n FROM agent_event_audits WHERE event_key = ${ek} AND operation = 'update' AND result = 'ok'`
      )[0]!.n as number;

    async function holdEventRow<T>(
      ek: string,
      run: (waitBlock: (skipPid?: number) => Promise<number>) => Promise<T>,
    ) {
      const gate = barrier();
      let ready!: (pid: number) => void;
      const acq = new Promise<number>((r) => {
        ready = r;
      });
      const holder = sql.begin(async (tx) => {
        await tx`SELECT id FROM events WHERE event_key = ${ek} FOR UPDATE`;
        ready(Number((await tx`SELECT pg_backend_pid() AS pid`)[0]!.pid));
        await gate.promise;
      });
      const hPid = await acq;
      const waitBlock = async (skipPid = -1): Promise<number> => {
        for (const dl = performance.now() + 3000; performance.now() < dl; ) {
          const w = await sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND pid <> ${skipPid}
            AND (${hPid} = ANY(pg_blocking_pids(pid)) OR ${skipPid} = ANY(pg_blocking_pids(pid)))`;
          if (w.length) return Number(w[0]!.pid);
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Contender never reached event lock");
      };
      try {
        return await run(waitBlock);
      } finally {
        gate.release();
        await holder;
      }
    }

    beforeAll(async () => {
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 8 });
      sql = fixture.client;
    });
    afterAll(async () => fixture?.dispose());
    beforeEach(async () => {
      await fixture.reset();
      await resetAgentTables(sql);
      sent.length = 0;
      sentStatuses.length = 0;
      wbCalls.length = 0;
      cred = `fixture-${randomUUID()}`;
      await insertGrant(sql, cred, { agentId: CALLER, guildId: STAGING });
      env = {
        APP_URL: "https://next.example.test",
        SESSION_SECRET: "fixture-session-secret-long-enough-for-tests",
        DISCORD_CLIENT_ID: "fixture",
        DISCORD_GUILD_ID: STAGING,
        DISCORD_INVITE_URL: "https://discord.gg/fixture",
        DISCORD_CLIENT_SECRET: "fixture",
        DISCORD_BOT_TOKEN: "fixture",
        AGENT_EVENTS_ENABLED: "true",
        AGENT_EVENTS_CALLER_AGENT_ID: CALLER,
        AGENT_EVENT_SQL: sql,
        ADMIN_DB: fixture.db,
        SESSION_STORE: createMemorySessionStore(),
        DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
        SYNC_EVENT_QUEUE: {
          send: async (m: TrackedSync) => {
            const [r] = await sql`SELECT status FROM events WHERE event_key = ${m.eventKey}`;
            expect(["published", "cancelled"]).toContain(r!.status);
            const [saved] =
              await sql`SELECT count(*)::int AS n FROM agent_event_idempotency_keys WHERE event_key = ${m.eventKey}`;
            expect(saved!.n).toBeGreaterThanOrEqual(2);
            sentStatuses.push(r!.status as string);
            sent.push(m);
          },
        },
      } as unknown as Env;
      effects = {
        writeBack: async (wb) => {
          wbCalls.push(wb);
          await dispatchWriteBack(env, wb);
        },
      };
    });

    it("refusal matrix, secret-free audits, lifecycle, 50-receipt window, race, and rate limits", async () => {
      const [other, prod, exp, dis] = ["o", "p", "e", "d"].map((p) => `${p}-${randomUUID()}`);
      await insertGrant(sql, other!, { agentId: "other" });
      await insertGrant(sql, prod!, { agentId: CALLER, guildId: DEFAULT_CONFIG.productionGuildId });
      await insertGrant(sql, exp!, { agentId: CALLER, expiresAtSql: "now() - interval '1 hour'" });
      await insertGrant(sql, dis!, { agentId: CALLER, disabledAtSql: "now()" });

      for (const [op, rest, opts, status, reason] of [
        ["create", {}, { cred: null }, 401, "unauthenticated"],
        ["create", {}, { cred: "nope" }, 401, "unauthenticated"],
        ["explode", {}, {}, 403, "forbidden_action"],
        ["create", {}, { cred: other }, 403, "wrong_caller"],
        ["create", {}, { cred: prod }, 403, "production_guild"],
        ["create", {}, { cred: exp }, 403, "grant_expired"],
        ["create", {}, { cred: dis }, 403, "grant_disabled"],
        ["create", { guild_id: DEFAULT_CONFIG.productionGuildId }, {}, 403, "wrong_guild"],
        ["create", {}, { config: { ...cfg, callerAgentId: "" } }, 403, "wrong_caller"],
        ["create", {}, { config: { ...cfg, enabled: false } }, 404, "ingress_disabled"],
      ] as const) {
        const r = await call(op, rest, opts);
        expect([r.status, r.body.reason]).toEqual([status, reason]);
      }
      const noIdem = await handleAgentEvent(sql, cfg, { op: "create", fields: FIELDS }, cred);
      expect([noIdem.status, noIdem.body.reason]).toEqual([422, "validation_failed"]);
      const noOwned = await call("read");
      expect([noOwned.status, noOwned.body.reason, noOwned.body.message]).toEqual([
        404,
        "event_not_found",
        "This grant owns no such event.",
      ]);
      expect(
        (
          await sql`SELECT count(*)::int AS n FROM agent_event_audits WHERE reason_code = 'unauthenticated'`
        )[0]!.n,
      ).toBe(0);
      const dump = JSON.stringify(await sql`SELECT * FROM agent_event_audits`);
      for (const t of [cred, other!, prod!, exp!, dis!]) {
        expect(dump).not.toContain(t);
        expect(dump).not.toContain(await sha256Hex(t));
      }
      expect((await sql`SELECT count(*)::int AS n FROM events`)[0]!.n).toBe(0);

      const k = randomUUID();
      const raw = (b: unknown, tok = cred, c = cfg) => handleAgentEvent(sql, c, b, tok);
      const first = await raw({ op: "create", idempotency_key: k, fields: FIELDS });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ status: "draft", agent_version: 1 });
      const ek = first.body.event_key as string;
      const dup = await raw({ fields: { ...FIELDS }, idempotency_key: k, op: "create" });
      expect(dup.body).toMatchObject({
        event_key: ek,
        proof_marker: first.body.proof_marker,
        replayed: true,
      });
      expect(dup.body.request_id).not.toBe(first.body.request_id);
      const conf = await raw({
        op: "create",
        idempotency_key: k,
        fields: { ...FIELDS, title: "X" },
      });
      expect([conf.status, conf.body.reason]).toEqual([409, "idempotency_conflict"]);
      const quota = await call("create", { fields: FIELDS });
      expect(quota.status).toBe(409);
      expect(quota.body).toMatchObject({ reason: "quota_exceeded", event_key: ek });

      const uk = randomUUID();
      expect(
        (await call("update", { idempotency_key: uk, event_key: ek, fields: FIELDS })).status,
      ).toBe(422);
      const u1 = await call("update", {
        idempotency_key: uk,
        event_key: ek,
        version: 1,
        fields: { ...FIELDS, title: "v2" },
      });
      expect([u1.status, u1.body.agent_version]).toEqual([200, 2]);
      expect(wbCalls).toEqual([]);
      const rd = await call("read");
      expect(rd.status).toBe(200);
      expect(rd.body).toMatchObject({
        owned_event_count: 1,
        proof_marker_matches: 1,
        local: { status: "draft" },
        discord: { unavailable: "verification_unavailable" },
        event: { title: "v2" },
      });
      expect((rd.body.receipts as unknown[]).length).toBeGreaterThan(0);
      const stale = await call("update", { version: 1, fields: FIELDS });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ reason: "stale_version", agent_version: 2 });
      const pub1 = await call("publish");
      expect([pub1.status, pub1.body.status]).toEqual([200, "published"]);
      const pub2 = await call("publish");
      expect([pub2.status, pub2.body.reason]).toEqual([409, "event_not_open"]);
      const can1 = await call("cancel");
      expect([can1.status, can1.body.status]).toEqual([200, "cancelled"]);
      const pub3 = await call("publish");
      expect([pub3.status, pub3.body.reason]).toEqual([409, "event_not_open"]);
      const updCan = await call("update", { version: 2, fields: FIELDS });
      expect([updCan.status, updCan.body.reason]).toEqual([409, "event_not_open"]);
      const miss = await call("read", { event_key: "01NOSUCHEVENT000000000000" });
      expect([miss.status, miss.body.reason, miss.body.message]).toEqual([
        404,
        "event_not_found",
        "This grant owns no such event.",
      ]);

      const fTok = `f-${randomUUID()}`;
      const fGrant = await insertGrant(sql, fTok, { agentId: CALLER });
      const foreign = await call("cancel", { event_key: ek }, { cred: fTok });
      expect([foreign.status, foreign.body.reason, foreign.body.message]).toEqual([
        403,
        "foreign_event",
        "That event is not owned by this grant.",
      ]);

      const wTok = `w-${randomUUID()}`;
      const wGrant = await insertGrant(sql, wTok, { agentId: CALLER });
      const wEk = (await call("create", { fields: FIELDS }, { cred: wTok })).body
        .event_key as string;
      const nowIso = new Date().toISOString();
      await sql`INSERT INTO agent_event_audits (grant_id, event_key, operation, request_id, result, created_at)
        SELECT ${wGrant.id}, ${wEk}, 'update', '01WIN' || lpad(i::text, 4, '0') || '000000000000000', 'ok', ${nowIso}::timestamptz + i * interval '1 second'
        FROM generate_series(0, 54) AS seed(i) ORDER BY i`;
      await sql`INSERT INTO agent_event_audits (grant_id, event_key, operation, request_id, result, reason_code)
        VALUES (${fGrant.id}, ${wEk}, 'cancel', 'foreign-grant-row', 'denied', 'foreign_event'),
               (${wGrant.id}, '01FOREIGNEVENT000000000000', 'cancel', 'foreign-event-row', 'denied', 'foreign_event')`;
      const recs = (await call("read", { event_key: wEk }, { cred: wTok })).body.receipts as {
        request_id: string;
        at: string;
      }[];
      expect([recs.length, recs[0]!.request_id, recs[49]!.request_id]).toEqual([
        50,
        "01WIN0005000000000000000",
        "01WIN0054000000000000000",
      ]);
      expect(recs.map((r) => r.at)).toEqual([...recs.map((r) => r.at)].sort());

      const rTok = `r-${randomUUID()}`;
      const rGrant = await insertGrant(sql, rTok, { agentId: CALLER });
      const rBody = { op: "create", idempotency_key: randomUUID(), fields: FIELDS };
      const race = await Promise.all([0, 1, 2, 3, 4, 5].map(() => raw(rBody, rTok)));
      expect(race.every((r) => r.status === 201)).toBe(true);
      expect(race.filter((r) => r.body.replayed !== true)).toHaveLength(1);
      expect(
        (await sql`SELECT count(*)::int AS n FROM events WHERE agent_grant_id = ${rGrant.id}`)[0]!
          .n,
      ).toBe(1);

      const limTok = `l-${randomUUID()}`;
      await insertGrant(sql, limTok, { agentId: CALLER });
      const small = { ...cfg, mutatingPerMinute: 3 };
      const cLim = { op: "create", idempotency_key: "rk", fields: FIELDS };
      expect((await raw(cLim, limTok, small)).status).toBe(201);
      const sts = [];
      for (let i = 0; i < 3; i++)
        sts.push((await raw({ op: "publish", idempotency_key: `rp${i}` }, limTok, small)).status);
      expect(sts).toEqual([200, 409, 429]);
      expect(
        (await raw({ op: "publish", idempotency_key: "rp-x" }, limTok, small)).headers?.[
          "Retry-After"
        ],
      ).toBeTruthy();
      expect((await raw(cLim, limTok, small)).body.replayed).toBe(true);
    });

    it("shared public/sitemap/ics surface, review stamps, write-back race, observation, waitlist, and DST gap", async () => {
      const gap = await call("create", {
        fields: { ...FIELDS, starts_at: "2030-03-31 01:30", ends_at: "2030-03-31 03:30" },
      });
      expect([gap.status, "starts_at" in (gap.body.errors as Record<string, unknown>)]).toEqual([
        422,
        true,
      ]);
      expect((await sql`SELECT count(*)::int AS n FROM events`)[0]!.n).toBe(0);

      const req = (path: string, init?: RequestInit) => app.request(path, init ?? {}, env);
      const created = await req("/api/agent-events", {
        method: "POST",
        headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" },
        body: JSON.stringify({ op: "create", idempotency_key: randomUUID(), fields: FIELDS }),
      });
      expect(created.status).toBe(201);
      const { event_key: ek, proof_marker } = (await created.json()) as {
        event_key: string;
        proof_marker: string;
      };
      expect((await req(`/e/${ek}`)).status).toBe(403);
      expect(await (await req("/events")).text()).not.toContain(FIELDS.title);

      const actor = { id: "fixture-mod", username: "Moderator" };
      await updateEvent(fixture.db, actor, ek, parseEventForm({ ...FIELDS, location: "" }));
      const blankPub = await call("publish", { event_key: ek });
      expect(blankPub.status).toBe(422);
      expect(blankPub.body).toMatchObject({
        reason: "validation_failed",
        errors: { location: ["Add a location before publishing."] },
      });
      await updateEvent(fixture.db, actor, ek, parseEventForm(FIELDS));
      const reviewed = "2035-01-01T00:00:00.123Z";
      await sql`UPDATE events SET updated_at = ${reviewed} WHERE event_key = ${ek}`;
      expect((await call("update", { event_key: ek, version: 3, fields: FIELDS })).status).toBe(
        200,
      );
      expect((await rowOf(ek)).updatedAt).toBe("2035-01-01T00:00:00.124Z");
      await expect(
        transitionEvent(fixture.db, actor, ek, "published", reviewed),
      ).rejects.toMatchObject({ fields: { reviewed_updated_at: expect.any(String) } });
      expect(wbCalls).toEqual([]);
      expect(sent).toHaveLength(0);

      await sql`UPDATE events SET updated_at = ${reviewed} WHERE event_key = ${ek}`;
      const rev0 = (await rowOf(ek)).rev;
      expect(await (await req("/events")).text()).not.toContain(FIELDS.title);
      const pk = randomUUID();
      const pubs = await Promise.all(
        Array.from({ length: 5 }, () => call("publish", { event_key: ek, idempotency_key: pk })),
      );
      expect([pubs.filter((p) => p.body.replayed).length, sent.length]).toEqual([4, 1]);
      const afterPub = await rowOf(ek);
      expect(afterPub.updatedAt).toBe("2035-01-01T00:00:00.124Z");
      expect(afterPub.rev).toBeGreaterThan(rev0);
      expect(await (await req(`/e/${ek}`)).text()).toContain(FIELDS.title);
      expect(await (await req("/events")).text()).toContain(FIELDS.title);
      expect(await (await req("/sitemap_index.xml")).text()).toContain(`/e/${ek}`);
      expect(await (await req("/events.ics")).text()).toContain(
        `SEQUENCE:${afterPub.rev - ICS_SEQUENCE_BASE}\r\n`,
      );
      expect((await call("read", { event_key: ek })).status).toBe(200);
      expect((await rowOf(ek)).rev).toBe(afterPub.rev);

      const fetcher = vi.fn<typeof fetch>();
      const readEvent = signedEventReader(
        { baseUrl: "https://bot.fixture.test", keyId: "k", secret: "s" },
        fetcher,
      );
      const rd = (rest: Record<string, unknown> = {}) =>
        call("read", { event_key: ek, ...rest }, { deps: { ...effects, readEvent } });
      expect((await rd()).body).toMatchObject({
        event: { proof_marker, starts_at: FIELDS.starts_at, ends_at: FIELDS.ends_at },
        local: { synced_to_discord: false },
        discord: unavail("never_mirrored"),
      });
      await sql`UPDATE events SET discord_event_id = 'mapped-id' WHERE event_key = ${ek}`;
      const mkRes = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      const obs = {
        event_id: "diff",
        name: "Bot",
        starts_at: "2030-01-01T01:00:00Z",
        location: "Bot",
        status: "active",
        observed_at: "2030-01-01T02:00:00Z",
      };
      fetcher.mockRejectedValueOnce(new Error("down"));
      expect((await rd()).body).toMatchObject({
        local: { synced_to_discord: true },
        discord: unavail("bot_unreachable"),
      });
      fetcher.mockResolvedValueOnce(mkRes({ ok: false, error: { code: "event_not_found" } }, 404));
      expect((await rd()).body.discord).toEqual(unavail("event_not_found"));
      fetcher.mockResolvedValueOnce(mkRes({ ok: true, result: obs }));
      expect((await rd()).body.discord).toEqual(unavail("mirror_mismatch"));
      const matched = { ...obs, event_id: "mapped-id" };
      fetcher.mockResolvedValueOnce(mkRes({ ok: true, result: matched }));
      const rk = randomUUID();
      expect((await rd({ idempotency_key: rk })).body.discord).toEqual(matched);
      expect((await rd({ idempotency_key: rk })).body).toMatchObject({
        replayed: true,
        discord: matched,
      });
      expect(fetcher).toHaveBeenCalledTimes(4);
      for (const [, r] of fetcher.mock.calls)
        expect(JSON.parse(r!.body as string)).toEqual({ action: "event.read", event_key: ek });
      await sql`INSERT INTO events (event_key, title, starts_at, ends_at) VALUES ('human-event', 'H', now(), now())`;
      expect((await rd({ event_key: "human-event" })).body.reason).toBe("foreign_event");
      expect(fetcher).toHaveBeenCalledTimes(4);

      const [ev] = await sql`SELECT id FROM events WHERE event_key = ${ek}`;
      await sql`INSERT INTO rsvps (event_id, user_id, status, created_at) VALUES (${ev!.id}, 'g1', 'going', now()), (${ev!.id}, 'g2', 'going', now()),
        (${ev!.id}, 'w1', 'waitlisted', now() - interval '2 seconds'), (${ev!.id}, 'w2', 'waitlisted', now() - interval '1 second')`;
      const shrink = await call("update", {
        event_key: ek,
        version: 4,
        fields: { ...FIELDS, capacity: 1 },
      });
      expect(shrink.status).toBe(422);
      expect(shrink.body.errors).toEqual({ capacity: [expect.stringMatching(/Going|capacity/i)] });
      const updKey = randomUUID();
      const updArgs = {
        event_key: ek,
        version: 4,
        idempotency_key: updKey,
        fields: { ...FIELDS, capacity: 3 },
      };
      expect((await call("update", updArgs)).status).toBe(200);
      expect((await call("update", updArgs)).body.replayed).toBe(true);
      const revUpd = (await rowOf(ek)).rev;
      expect(revUpd).toBeGreaterThan(afterPub.rev);
      expect(
        await sql`SELECT user_id, status FROM rsvps WHERE event_id = ${ev!.id} AND user_id IN ('w1','w2') ORDER BY user_id`,
      ).toEqual([
        { user_id: "w1", status: "going" },
        { user_id: "w2", status: "waitlisted" },
      ]);
      expect(
        (
          await updateEvent(
            fixture.db,
            actor,
            ek,
            parseEventForm({ ...FIELDS, title: "Mod", capacity: 3 }),
          )
        ).row.agentVersion,
      ).toBe(6);
      expect(
        (await call("update", { event_key: ek, version: 5, fields: { ...FIELDS, capacity: 3 } }))
          .body.reason,
      ).toBe("stale_version");
      await sql`UPDATE events SET updated_at = ${reviewed} WHERE event_key = ${ek}`;
      const cancelKey = randomUUID();
      expect((await call("cancel", { event_key: ek, idempotency_key: cancelKey })).status).toBe(
        200,
      );
      expect(
        (await call("cancel", { event_key: ek, idempotency_key: cancelKey })).body.replayed,
      ).toBe(true);
      const afterCan = await rowOf(ek);
      expect(afterCan.updatedAt).toBe("2035-01-01T00:00:00.124Z");
      expect(afterCan.rev).toBeGreaterThan(revUpd);
      expect((await req(`/e/${ek}`)).status).toBe(410);
      expect(sentStatuses).toEqual(["published", "published", "cancelled"]);
      expect(new Set(sent.map((m) => m.idempotencyKey)).size).toBe(3);
    });

    it("serializes a queued human publish behind an actual agent cancellation without resurrection", async () => {
      const ek = await create();
      let cancel!: ReturnType<typeof call>;
      let publish!: Promise<unknown>;
      await holdEventRow(ek, async (waitBlock) => {
        cancel = call("cancel", { event_key: ek }, { config: { ...cfg, lockWaitMs: 5000 } });
        const cPid = await waitBlock();
        publish = transitionEvent(
          fixture.db,
          { id: "mod", username: "Mod" },
          ek,
          "published",
        ).catch((e: unknown) => e);
        expect(await waitBlock(cPid)).not.toBe(cPid);
      });
      expect((await cancel).status).toBe(200);
      expect(await publish).toBeInstanceOf(ValidationError);
      expect((await rowOf(ek)).status).toBe("cancelled");
      expect(
        (await sql`SELECT count(*)::int AS n FROM activity_log WHERE subject_id = ${ek}`)[0]!.n,
      ).toBe(0);
      expect(sentStatuses).toEqual(["cancelled"]);
    }, 15_000);

    it("fold round-trip, equal-minute & sub-minute preservation, zero-duration refusal, and ended-draft publish clock", async () => {
      const [FS, FE] = ["2099-10-25T00:45:17.125Z", "2099-10-25T01:15:43.875Z"];
      const [ES, EE] = ["2099-07-01T19:00:10.123Z", "2099-07-01T19:00:50.456Z"];
      const [PS, PE] = ["2099-07-01T19:00:27.125Z", "2099-07-01T21:00:44.875Z"];
      for (const bad of [
        { starts_at: "2099-07-01 20:00", ends_at: "2099-07-01 20:00" },
        { starts_at: "2099-07-01 22:00", ends_at: "2099-07-01 20:00" },
        { starts_at: "2099-10-25 01:45", ends_at: "2099-10-25 01:15" },
      ]) {
        const r = await call("create", { fields: { ...FIELDS, ...bad } });
        expect([r.status, "ends_at" in (r.body.errors as Record<string, unknown>)]).toEqual([
          422,
          true,
        ]);
      }
      expect(wbCalls).toEqual([]);
      expect((await sql`SELECT count(*)::int AS n FROM events`)[0]!.n).toBe(0);

      const ek = await create();
      const upd = (version: number, fields: Record<string, unknown>, c?: string) =>
        call("update", { event_key: ek, version, fields }, c ? { cred: c } : {});

      await sql`UPDATE events SET starts_at = ${FS}::timestamptz, ends_at = ${FE}::timestamptz WHERE event_key = ${ek}`;
      const ev = (await call("read", { event_key: ek })).body.event as Record<string, unknown>;
      expect(ev).toMatchObject({ starts_at: "2099-10-25 01:45", ends_at: "2099-10-25 01:15" });
      const draftUpd = await upd(1, { ...ev, title: "Draft Fold" });
      expect([draftUpd.status, draftUpd.body.agent_version]).toEqual([200, 2]);
      expect(wbCalls).toEqual([]);
      expect(sent).toHaveLength(0);
      expect(await rowOf(ek)).toMatchObject({
        title: "Draft Fold",
        startsAt: FS,
        endsAt: FE,
        status: "draft",
        agentVersion: 2,
      });
      expect(await okUpdateAudits(ek)).toBe(1);
      expect((await call("publish", { event_key: ek })).status).toBe(200);
      expect(wbCalls).toEqual([{ eventKey: ek, status: "published" }]);
      const pubUpd = await upd(2, { ...ev, title: "Pub Fold" });
      expect([pubUpd.status, pubUpd.body.agent_version]).toEqual([200, 3]);
      expect(wbCalls).toHaveLength(2);
      expect(await rowOf(ek)).toMatchObject({
        title: "Pub Fold",
        status: "published",
        startsAt: FS,
        endsAt: FE,
        agentVersion: 3,
      });
      expect(await okUpdateAudits(ek)).toBe(2);
      expect((await upd(3, { ...ev, ends_at: "2099-10-25 02:15" })).status).toBe(200);
      expect(await rowOf(ek)).toMatchObject({ startsAt: FS, endsAt: "2099-10-25T02:15:00.000Z" });

      await sql`UPDATE events SET starts_at = ${ES}::timestamptz, ends_at = ${EE}::timestamptz WHERE event_key = ${ek}`;
      const eqEv = (await call("read", { event_key: ek })).body.event as Record<string, unknown>;
      expect((await upd(4, { ...eqEv, location: "Stage" })).status).toBe(200);
      expect(await rowOf(ek)).toMatchObject({ startsAt: ES, endsAt: EE, location: "Stage" });

      await sql`UPDATE events SET starts_at = ${PS}::timestamptz, ends_at = ${PE}::timestamptz WHERE event_key = ${ek}`;
      const prEv = (await call("read", { event_key: ek })).body.event as Record<string, unknown>;
      expect((await upd(5, { ...prEv, title: "Precise" })).status).toBe(200);
      expect(await rowOf(ek)).toMatchObject({ startsAt: PS, endsAt: PE });

      await sql`UPDATE events SET starts_at = '2099-07-01T19:00:00.000Z', ends_at = '2099-07-01T21:00:00.000Z' WHERE event_key = ${ek}`;
      const alEv = (await call("read", { event_key: ek })).body.event as Record<string, unknown>;
      const beforeBad = await rowOf(ek);
      const sentBefore = sent.length;
      const wbBefore = wbCalls.length;
      const okAuditsBefore = await okUpdateAudits(ek);
      for (const ends_at of [alEv.starts_at, "2099-07-01 19:30"]) {
        const r = await upd(6, { ...alEv, title: "No", ends_at });
        expect([r.status, r.body.reason]).toEqual([422, "validation_failed"]);
        expect(r.body.errors).toHaveProperty("ends_at");
      }
      const gapUpd = await upd(6, {
        ...alEv,
        starts_at: "2030-03-31 01:30",
        ends_at: "2030-03-31 03:30",
      });
      expect(gapUpd.status).toBe(422);
      expect(gapUpd.body.errors).toHaveProperty("starts_at");
      const staleUpd = await upd(11, { ...alEv, title: "Stale" });
      expect([staleUpd.status, staleUpd.body.reason, staleUpd.body.agent_version]).toEqual([
        409,
        "stale_version",
        6,
      ]);
      const fTok = `ff-${randomUUID()}`;
      await insertGrant(sql, fTok, { agentId: CALLER });
      const foreignUpd = await upd(6, { ...alEv, title: "Foreign" }, fTok);
      expect([foreignUpd.status, foreignUpd.body.reason]).toEqual([403, "foreign_event"]);
      expect(await rowOf(ek)).toEqual(beforeBad);
      expect([sent.length, wbCalls.length, await okUpdateAudits(ek)]).toEqual([
        sentBefore,
        wbBefore,
        okAuditsBefore,
      ]);

      await sql`UPDATE events SET starts_at = ${FS}::timestamptz, ends_at = ${FE}::timestamptz WHERE event_key = ${ek}`;
      expect((await call("cancel", { event_key: ek })).status).toBe(200);
      expect(await rowOf(ek)).toMatchObject({ status: "cancelled", startsAt: FS, endsAt: FE });

      const ends = Date.UTC(2099, 6, 1, 22);
      const utcFields = { ...FIELDS, timezone: "UTC" };
      const wb = vi.fn(async () => {});
      const callEnd = (op: string, rest: Record<string, unknown> = {}, config = cfg) =>
        call(op, rest, { config, deps: { writeBack: wb } });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(ends - 3600_000));
        await fixture.reset();
        const ekEnd = await create(utcFields);
        wb.mockClear();
        for (const pastMs of [1, 3600_000]) {
          vi.setSystemTime(new Date(ends + pastMs));
          const pk = randomUUID();
          const p1 = await callEnd("publish", { event_key: ekEnd, idempotency_key: pk });
          const p2 = await callEnd("publish", { event_key: ekEnd, idempotency_key: pk });
          expect(p1.body).toMatchObject({
            reason: "validation_failed",
            errors: { ends_at: [ENDED_MSG] },
          });
          expect([p1.status, p2.status, p2.body.replayed]).toEqual([422, 422, undefined]);
          expect(wb).not.toHaveBeenCalled();
        }
        vi.setSystemTime(new Date(ends));
        expect((await callEnd("publish", { event_key: ekEnd })).status).toBe(200);
        expect(wb).toHaveBeenCalledExactlyOnceWith({ eventKey: ekEnd, status: "published" });

        await fixture.reset();
        wb.mockClear();
        const ekBlank = await create(utcFields);
        await sql`UPDATE events SET location = '   ' WHERE event_key = ${ekBlank}`;
        vi.setSystemTime(new Date(ends - 3600_000));
        const blankEnd = await callEnd("publish", { event_key: ekBlank });
        expect(blankEnd.status).toBe(422);
        expect(blankEnd.body).toMatchObject({
          reason: "validation_failed",
          errors: { location: ["Add a location before publishing."] },
        });
        expect(wb).not.toHaveBeenCalled();

        await fixture.reset();
        wb.mockClear();
        const ekLock = await create(utcFields);
        let pend!: ReturnType<typeof callEnd>;
        await holdEventRow(ekLock, async (waitBlock) => {
          vi.setSystemTime(new Date(ends - 1));
          pend = callEnd("publish", { event_key: ekLock }, { ...cfg, lockWaitMs: 5000 });
          await waitBlock();
          vi.setSystemTime(new Date(ends + 1));
        });
        const lockRes = await pend;
        expect(lockRes.status).toBe(422);
        expect(lockRes.body).toMatchObject({
          reason: "validation_failed",
          errors: { ends_at: [ENDED_MSG] },
        });
        expect(wb).not.toHaveBeenCalled();
        expect((await callEnd("cancel", { event_key: ekLock })).status).toBe(200);
        expect(wb).toHaveBeenCalledExactlyOnceWith({ eventKey: ekLock, status: "cancelled" });
        for (const op of ["publish", "cancel"])
          expect((await callEnd(op, { event_key: ekLock })).body.reason).toBe("event_not_open");
        await sql`INSERT INTO events (event_key, title, starts_at, ends_at, location) VALUES ('foreign-ended', 'F', '2099-07-01T20:00:00Z', '2099-07-01T22:00:00Z', 'V')`;
        expect((await callEnd("publish", { event_key: "foreign-ended" })).body.reason).toBe(
          "foreign_event",
        );
      } finally {
        vi.useRealTimers();
      }
    });
  },
);
