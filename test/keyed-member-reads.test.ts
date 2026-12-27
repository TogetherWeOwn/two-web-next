import { eq, sql } from "drizzle-orm";
import { requestContext, type Context } from "../src/http/context";
import { requestReference } from "../src/http/request-observation";
import { withErrorReference } from "../src/http/error-reference";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessEntry, AccessSink } from "../src/access-log";
import { recordAccess } from "../src/admin/store";
import { memberDataAccessLogs, rsvps } from "../src/db/admin-schema";
import { joinAttempts as attempts, profiles, users } from "../src/db/schema";
import {
  bufferedMemberText,
  declareMemberResult,
  keyedMemberRead,
  MemberReadRefused,
  memberReadBoundary,
} from "../src/member-reads";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { memberReadDb, observeMemberReads } from "../src/db/member-reads";
import { alias } from "drizzle-orm/pg-core";
import { events } from "../src/db/admin-schema";
import { nonSensitiveRead } from "../src/member-reads";
import { env, MEMBER, MODERATOR, PERSONAL_STRINGS, seed, SUBJECT } from "./helpers/member-data";
import { assertDenialThrows } from "./helpers/assert-denial";
import { clearAuditRows } from "./helpers/audit-rows";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

const declaration = { resource: "member", action: "list" as const, route: "test.existing-handler" };
type Handler = (context: Context) => Response | Promise<Response>;

async function memberResponse(
  render: Handler,
  write: AccessSink,
  viewer: string | null = MEMBER.userId,
  route?: string,
) {
  const request = new Request(
    new URL(route?.replace(":key", "private-key") ?? "/existing", env.APP_URL),
  );
  const c = requestContext(request, { env });
  const requestId = requestReference(request);
  c.set("requestId", requestId);
  await memberReadBoundary(
    c,
    { ...declaration, viewer },
    write,
    async () => {
      c.res = await render(c);
    },
    undefined,
    route ?? "/existing",
  );
  return route ? withErrorReference(request, c.res, requestId) : c.res;
}

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!process.env.DATABASE_URL)("keyed member read boundary (real Postgres)", () => {
  let fixture: MemberDataFixture;
  const logs = () => fixture.db.select().from(memberDataAccessLogs);
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
  });
  beforeEach(async () => {
    await fixture.reset();
    await seed(fixture.db);
    __resetAlertRateLimitForTests();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => fixture?.reset());
  afterAll(() => fixture?.dispose());

  const read = (render: Handler, viewer = MEMBER.userId) =>
    memberResponse(render, (entry) => recordAccess(fixture.db, entry), viewer);
  const db = () => observeMemberReads(fixture.db);
  const deny = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.text();
    for (const value of [...PERSONAL_STRINGS, SUBJECT.userId, "select", "subject_count"])
      expect(body).not.toContain(value);
    expect(await logs()).toHaveLength(0);
  };

  it("uses actual user keys, deduplicates/excludes self and writes one row", async () => {
    const res = await read(async (c) => {
      const rows = await keyedMemberRead(() =>
        db().select({ id: users.id, name: users.username }).from(users),
      );
      await keyedMemberRead(() =>
        db()
          .select({ id: users.id, name: users.username })
          .from(users)
          .where(eq(users.id, SUBJECT.userId)),
      );
      return bufferedMemberText(c, rows.map((row) => row.name).join(" "));
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SUBJECT.username);
    expect(await logs()).toMatchObject([
      {
        viewerDiscordId: MEMBER.userId,
        viewerUserId: MEMBER.userId,
        subjectUserIds: [MODERATOR.userId, SUBJECT.userId, "100000000000000104"].sort(),
        subjectCount: 3,
        resource: "member",
        action: "list",
        route: declaration.route,
      },
    ]);
  });

  it.each(["unwrapped", "caught", "extra-in-helper"])(
    "refuses a new %s sensitive query inside an existing handler",
    async (variant) => {
      let sabotage: unknown;
      const res = await read(async (c) => {
        const query = () => db().select({ id: users.id, name: users.username }).from(users);
        if (variant === "extra-in-helper") {
          try {
            await keyedMemberRead(async () => {
              await query();
              return query();
            });
          } catch (error) {
            sabotage = error;
          }
        } else {
          await keyedMemberRead(query);
          if (variant === "caught") {
            try {
              await query();
            } catch (error) {
              sabotage = error;
            }
          } else await query();
        }
        return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
      });
      await deny(res);
      if (variant !== "unwrapped") await assertDenialThrows(Promise.reject(sabotage));
    },
  );

  it.each(["missing", "wrong-table", "raw"])(
    "refuses %s owner attribution without another identity lookup",
    async (variant) => {
      const res = await read(async (c) => {
        await keyedMemberRead<unknown>(() =>
          variant === "missing"
            ? db().select({ name: users.username }).from(users)
            : variant === "wrong-table"
              ? db().select({ id: rsvps.id, status: rsvps.status }).from(rsvps)
              : db().execute(sql`select username from users`),
        );
        return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
      });
      await deny(res);
    },
  );

  it.each(["", "not-a-member-key", "123"])(
    "invalid non-null key %s refuses contents before audit",
    async (key) => {
      const connection = db();
      const { joinAttempts } = await import("../src/db/schema");
      await fixture.db.insert(joinAttempts).values([
        { requestId: "keyed-valid", discordId: SUBJECT.userId, outcome: "joined" },
        { requestId: "keyed-invalid", discordId: key, outcome: "joined" },
      ]);
      const res = await read(async (c) => {
        await keyedMemberRead(() => connection.select().from(joinAttempts));
        return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
      });
      await deny(res);
    },
  );

  it.each(["direct", "derived"])(
    "a %s union cannot launder another table's rows through the nullable join owner",
    async (shape) => {
      const marker = "synthetic-private-timezone-marker";
      await fixture.db.update(profiles).set({ bio: null, timezone: marker });
      await fixture.db
        .insert(attempts)
        .values({ discordId: null, requestId: "pre-identity", outcome: "denied" });
      const connection = db();
      const res = await read(async (c) => {
        const combined = connection
          .select({ owner: attempts.discordId, trace: attempts.requestId })
          .from(attempts)
          .where(eq(attempts.outcome, "denied"))
          .unionAll(
            connection.select({ owner: profiles.bio, trace: profiles.timezone }).from(profiles),
          );
        const mixed = combined.as("mixed");
        const query =
          shape === "derived"
            ? connection.select({ owner: mixed.owner, trace: mixed.trace }).from(mixed)
            : combined;
        const rows = await keyedMemberRead(() => query);
        return bufferedMemberText(c, JSON.stringify(rows));
      });
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain(marker);
      expect(await logs()).toHaveLength(0);
    },
  );

  it.each(["self", "empty"])(
    "explicit %s keyed result serves buffered contents with no row",
    async (variant) => {
      const res = await read(async (c) => {
        await keyedMemberRead(() =>
          db()
            .select({ id: users.id, name: users.username })
            .from(users)
            .where(eq(users.id, variant === "self" ? MEMBER.userId : "999999999999999999")),
        );
        return bufferedMemberText(c, "empty/self result");
      });
      expect(res.status).toBe(200);
      expect(await logs()).toHaveLength(0);
    },
  );

  it.each([true, false])(
    "refuses %s-declared streams before any producer starts",
    async (declared) => {
      let produced = 0;
      const res = await read(async (c) => {
        if (declared)
          await keyedMemberRead(() =>
            db().select({ id: users.id, name: users.username }).from(users),
          );
        if (declared) bufferedMemberText(c, "benign buffer");
        c.res = new Response(
          new ReadableStream(
            {
              pull(controller) {
                produced++;
                controller.enqueue(new TextEncoder().encode(PERSONAL_STRINGS[1]));
              },
            },
            { highWaterMark: 0 },
          ),
        );
        return c.res;
      });
      await deny(res);
      expect(produced).toBe(0);
    },
  );

  it("a REAL failed audit INSERT refuses contents and emits no bindings", async () => {
    const rollback = new Error("rollback failed INSERT fixture");
    await fixture.db
      .transaction(async (tx) => {
        await tx.execute(sql`alter table member_data_access_logs drop column subject_count`);
        const connection = observeMemberReads(tx as unknown as typeof fixture.db);
        const res = await memberResponse(
          async (c) => {
            const rows = await keyedMemberRead(() =>
              connection.select({ id: users.id, name: users.username }).from(users),
            );
            return bufferedMemberText(c, rows.map((row) => row.name).join(" "));
          },
          (entry) => recordAccess(tx as unknown as typeof fixture.db, entry),
        );
        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain(SUBJECT.username);
        const diagnostics = JSON.stringify(vi.mocked(console.error).mock.calls);
        for (const value of [
          ...PERSONAL_STRINGS,
          SUBJECT.userId,
          MEMBER.userId,
          "insert into",
          "subject_count",
        ])
          expect(diagnostics).not.toContain(value);
        throw rollback;
      })
      .catch((err: unknown) => {
        if (err !== rollback) throw err;
      });
    expect(await logs()).toHaveLength(0);
  });

  it("forced-overlap reads rendezvous after distinct sensitive reads, never sharing receipts", async () => {
    const connection = db();
    const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    type Gate = { arrived: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };
    const gates = new Map<string, Gate>();
    const request = (viewer: string, subject: string) =>
      read(async (c) => {
        const rows = await keyedMemberRead(() =>
          connection
            .select({ id: users.id, name: users.username })
            .from(users)
            .where(eq(users.id, subject)),
        );
        const gate = gates.get(`${viewer}/${subject}`);
        if (gate) {
          gate.arrived.resolve();
          await withTimeout(gate.release.promise, 5000, `release ${viewer}`);
        }
        return bufferedMemberText(c, rows.map((row) => row.name).join(" "));
      }, viewer);
    const keyA = `${MEMBER.userId}/${SUBJECT.userId}`;
    const keyB = `${MODERATOR.userId}/${MEMBER.userId}`;

    for (const first of ["b", "a"] as const) {
      await fixture.reset();
      await seed(fixture.db);
      const gateA = { arrived: deferred(), release: deferred() };
      const gateB = { arrived: deferred(), release: deferred() };
      gates.set(keyA, gateA);
      gates.set(keyB, gateB);
      let settledA = false;
      let settledB = false;
      const promiseA = request(MEMBER.userId, SUBJECT.userId);
      const promiseB = request(MODERATOR.userId, MEMBER.userId);
      promiseA.then(
        () => {
          settledA = true;
        },
        () => {
          settledA = true;
        },
      );
      promiseB.then(
        () => {
          settledB = true;
        },
        () => {
          settledB = true;
        },
      );
      try {
        await withTimeout(
          Promise.all([gateA.arrived.promise, gateB.arrived.promise]),
          5000,
          `rendezvous (first=${first})`,
        );
        expect(settledA, `A must stay parked until release (first=${first})`).toBe(false);
        expect(settledB, `B must stay parked until release (first=${first})`).toBe(false);
        if (first === "b") {
          gateB.release.resolve();
          const resB = await withTimeout(promiseB, 5000, `B response (first=${first})`);
          expect(resB.status).toBe(200);
          expect(await resB.text()).toBe(MEMBER.username);
          expect(settledA, `A must stay parked while B completes (first=${first})`).toBe(false);
          gateA.release.resolve();
          const resA = await withTimeout(promiseA, 5000, `A response (first=${first})`);
          expect(resA.status).toBe(200);
          expect(await resA.text()).toBe(SUBJECT.username);
        } else {
          gateA.release.resolve();
          const resA = await withTimeout(promiseA, 5000, `A response (first=${first})`);
          expect(resA.status).toBe(200);
          expect(await resA.text()).toBe(SUBJECT.username);
          expect(settledB, `B must stay parked while A completes (first=${first})`).toBe(false);
          gateB.release.resolve();
          const resB = await withTimeout(promiseB, 5000, `B response (first=${first})`);
          expect(resB.status).toBe(200);
          expect(await resB.text()).toBe(MEMBER.username);
        }
        expect(
          (await logs()).map((row) => [row.viewerDiscordId, row.subjectUserIds]).sort(),
        ).toEqual(
          [
            [MEMBER.userId, [SUBJECT.userId]],
            [MODERATOR.userId, [MEMBER.userId]],
          ].sort(),
        );
        expect((await request(MEMBER.userId, MEMBER.userId)).status).toBe(200);
        expect(await logs()).toHaveLength(2);
        expect((await request(MEMBER.userId, "999999999999999999")).status).toBe(200);
        expect(await logs()).toHaveLength(2);
      } finally {
        gateA.release.resolve();
        gateB.release.resolve();
        await Promise.allSettled([promiseA, promiseB]);
        gates.clear();
      }
    }
  }, 15000);

  it("prepared statements consume a fresh permit on each execution", async () => {
    const prepared = db()
      .select({ id: users.id, name: users.username })
      .from(users)
      .prepare("keyed_member_prepared");
    const res = await read(async (c) => {
      await keyedMemberRead(() => prepared.execute());
      try {
        await prepared.execute();
      } catch {}
      return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
    });
    await deny(res);
  });

  it.each([
    ["prepared", true],
    ["prepared", false],
    ["lazy", true],
    ["lazy", false],
  ] as const)(
    "public borrowed seam observes prebuilt %s queries at execution (keyed=%s)",
    async (mode, keyed) => {
      const connection = memberReadDb(fixture.db);
      const query = connection
        .select({ id: users.id, name: users.username })
        .from(users)
        .where(eq(users.id, SUBJECT.userId));
      const prepared = query.prepare("public_seam_prebuilt");
      const execute = () => (mode === "prepared" ? prepared.execute() : query);
      expect((await execute())[0]!.name).toBe(SUBJECT.username);
      const response = await read(async (c) => {
        const rows = await (keyed ? keyedMemberRead(execute) : execute());
        return bufferedMemberText(c, rows[0]!.name!);
      });
      if (!keyed) return deny(response);
      expect(response.status).toBe(200);
      expect(await logs()).toMatchObject([{ subjectUserIds: [SUBJECT.userId] }]);
      await clearAuditRows(fixture.db, ["member_data_access_logs"]);
      const unwrapped = await read(async (c) => {
        const rows = await execute();
        return bufferedMemberText(c, rows[0]!.name!);
      });
      await deny(unwrapped);
    },
  );

  it.each([false, true])(
    "an aliased relation requires its own owner (projected=%s)",
    async (projectOwner) => {
      const other = alias(users, "other");
      const res = await read(async (c) => {
        const rows = await keyedMemberRead(() =>
          db()
            .select({
              viewerId: users.id,
              name: other.username,
              ...(projectOwner ? { otherId: other.id } : {}),
            })
            .from(users)
            .innerJoin(other, eq(other.id, SUBJECT.userId))
            .where(eq(users.id, MEMBER.userId)),
        );
        return bufferedMemberText(c, rows[0]!.name!);
      });
      if (!projectOwner) return deny(res);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(SUBJECT.username);
      expect(await logs()).toMatchObject([{ subjectUserIds: [SUBJECT.userId], subjectCount: 1 }]);
    },
  );

  it("refuses modifying CTEs before execution and preserves stored event data", async () => {
    const original = (await fixture.db.select().from(events))[0]!;
    const res = await read(async (c) => {
      const connection = db();
      const change = connection
        .$with("change")
        .as(
          connection
            .update(events)
            .set({ title: "mutated-private-name" })
            .returning({ id: events.id }),
        );
      try {
        await nonSensitiveRead("events", () => connection.with(change).select().from(events));
      } catch {}
      return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
    });
    await deny(res);
    expect((await fixture.db.select().from(events))[0]!.title).toBe(original.title);
  });

  it.each([false, true])("native $count cannot bypass observation (keyed=%s)", async (keyed) => {
    const connection = memberReadDb(fixture.db);
    const count = connection.$count(users, eq(users.id, SUBJECT.userId));
    const res = await read(async (c) => {
      try {
        await (keyed ? keyedMemberRead(() => count) : count);
      } catch {}
      return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
    });
    await deny(res);
  });

  it("transaction descendants cannot bypass classification", async () => {
    const res = await read(async (c) => {
      try {
        await db().transaction((tx) => tx.select().from(users));
      } catch {}
      return bufferedMemberText(c, PERSONAL_STRINGS[1]!);
    });
    await deny(res);
  });
});

describe("caught member-read boundary failures", () => {
  beforeEach(() => __resetAlertRateLimitForTests());
  afterEach(() => vi.restoreAllMocks());

  it("alerts once for a directly caught MemberReadRefused and preserves the plain 503", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await memberResponse(
      () => {
        throw new MemberReadRefused();
      },
      async () => true,
      null,
      "/direct/:key",
    );
    const requestId = response.headers.get("x-request-id");
    expect(requestId).toBeTruthy();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Member data is temporarily unavailable.");
    const alerts = error.mock.calls
      .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
      .filter((line) => line?.event === "error.alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      event: "error.alert",
      exception: "MemberReadRefused",
      method: "GET",
      request_id: requestId,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain("private-key");
  });

  it("alerts once when the member-read audit write throws and preserves the plain 503", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await memberResponse(
      (c) => {
        declareMemberResult([SUBJECT.userId]);
        return bufferedMemberText(c, "private member data");
      },
      async () => {
        throw new TypeError("private audit failure");
      },
      MEMBER.userId,
      "/audit/:key",
    );
    const requestId = response.headers.get("x-request-id");
    expect(requestId).toBeTruthy();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Member data is temporarily unavailable.");
    const alerts = error.mock.calls
      .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
      .filter((line) => line?.event === "error.alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      event: "error.alert",
      exception: "TypeError",
      method: "GET",
      route: "/audit/:key",
      request_id: requestId,
    });
    expect(error).toHaveBeenCalledWith("Member read audit failed; refusing contents.", {
      exception: "TypeError",
      request_id: requestId,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain("private");
  });
});

describe("buffered member responses", () => {
  it("will not treat an undeclared ordinary Response as classified", async () => {
    const entries: AccessEntry[] = [];
    const res = await memberResponse(
      () => new Response("sensitive contents"),
      async (entry) => {
        entries.push(entry);
        return true;
      },
    );
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("sensitive contents");
    expect(entries).toHaveLength(0);
  });
});
