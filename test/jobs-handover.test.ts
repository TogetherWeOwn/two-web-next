import postgres from "postgres";
import { expect, it } from "vitest";
import { main } from "../ci/jobs-handover.mjs";
import { overdueAddresses } from "../ci/overdue-addresses.mjs";

const OLDER = "11111111-1111-4111-8111-111111111111";
const EXPIRES = "22222222-2222-4222-8222-222222222222";
const NEWER = "33333333-3333-4333-8333-333333333333";

type Served = [created_on: string, ...versions: string[]];

const cleanup = (text?: string, type = "plain_text") => ({
  name: "ACCOUNT_GAME_RETENTION_ENABLED",
  type,
  text,
});

async function run({
  phase = "start" as string | string[],
  at = "2026-12-15T22:00:00.000Z",
  served = [["2026-12-01T12:00:00Z", OLDER]] as Served[],
  cleared = "2026-12-15 0 23:30 2026-12-15" as string | null,
  count = (): unknown => "0\n",
  newer = [cleanup("false")] as unknown,
  later = undefined as Served[] | undefined,
  total = 100,
  answer = undefined as string | undefined,
} = {}) {
  const lines: string[] = [];
  let lists = 0;
  const fetchImpl = async (url: string) => {
    const id = /\/versions\/(.+)$/.exec(url)?.[1];
    const annotations = id === OLDER ? {} : { "workers/message": "seven-day-expiry" };
    const bindings = id === NEWER ? newer : [cleanup("false")];
    if (id === NEWER && !newer) return Response.json({ success: false }, { status: 404 });
    if (id) {
      const result = { id: answer ?? id, annotations, resources: { bindings } };
      return Response.json({ success: true, result });
    }
    const deployments = (lists++ && later ? later : served).map(([created_on, ...versions]) => ({
      created_on,
      versions: versions.map((version_id) => ({ version_id, percentage: total / versions.length })),
    }));
    return Response.json({ success: true, result: { deployments } });
  };
  const code = await main({
    argv: [phase].flat(),
    env: {
      CLOUDFLARE_ACCOUNT_ID: "a",
      CLOUDFLARE_API_TOKEN: "t",
      JOBS_HANDOVER_CLEARED: cleared ?? undefined,
    },
    fetchImpl: fetchImpl as typeof fetch,
    now: () => Date.parse(at),
    count: count as () => string,
    log: (line: string) => lines.push(line),
  });
  return { code, output: lines.join("\n") };
}

const refused = (reason: string) => ({ code: 1, output: expect.stringContaining(reason) });
const unreadable = () => {
  throw new Error("LEAK connection details");
};

it.each<[string, Parameters<typeof run>[0]]>([
  ["just after the pass", { at: "2026-12-15T00:20:00.001Z" }],
  ["just before the last merge time", { at: "2026-12-15T23:29:59.999Z" }],
  ["after the last merge time, for Jobs", { phase: "jobs", at: "2026-12-15T23:44:59.999Z" }],
  [
    "a backlog within the authority",
    { cleared: "2026-12-15 2 23:30 2026-12-15", count: () => "2" },
  ],
])("allows the handover: %s", async (_name, options) => {
  expect(await run(options)).toMatchObject({ code: 0 });
});

it.each<[string, Parameters<typeof run>[0], string]>([
  ["nothing cleared", { cleared: null }, "not set"],
  ["no last merge time", { cleared: "2026-12-15 0" }, "malformed"],
  ["no first pass", { cleared: "2026-12-15 0 23:30" }, "malformed"],
  ["a first pass that is no date", { cleared: "2026-12-15 0 23:30 today" }, "needs a UTC date"],
  ["a first pass that never was", { cleared: "2026-12-15 0 23:30 2026-02-30" }, "needs a UTC date"],
  ["a first pass to come", { cleared: "2026-12-15 0 23:30 2026-12-16" }, "needs a UTC date"],
  [
    "only an earlier midnight cleared",
    { cleared: "2026-12-14 0 23:30 2026-12-14" },
    "not accounted for",
  ],
  ["00:20 exactly", { at: "2026-12-15T00:20:00.000Z" }, "not after 00:20"],
  ["the last merge time exactly", { at: "2026-12-15T23:30:00.000Z" }, "23:30 UTC or later"],
  [
    "a stricter last merge time",
    { cleared: "2026-12-15 0 21:00 2026-12-15" },
    "21:00 UTC or later",
  ],
  [
    "a last merge time that leaves no room",
    { cleared: "2026-12-15 0 23:59 2026-12-15", at: "2026-12-15T23:45:00.000Z" },
    "23:45 UTC or later",
  ],
  ["Jobs at 23:45", { phase: "jobs", at: "2026-12-15T23:45:00.000Z" }, "23:45 UTC or later"],
  ["Jobs after midnight", { phase: "jobs", at: "2026-12-16T00:30:00.000Z" }, "not accounted for"],
  ["a backlog without authority", { count: () => "1" }, "1 addresses were overdue"],
  [
    "a larger backlog",
    { cleared: "2026-12-15 2 23:30 2026-12-15", count: () => "3" },
    "2 may be deleted",
  ],
  [
    "an unreadable count",
    { cleared: "2026-12-15 9 23:30 2026-12-15", count: unreadable },
    "cannot be counted",
  ],
  ["an empty count", { count: () => "" }, "cannot be counted"],
])("refuses the handover: %s", async (_name, options, reason) => {
  const result = await run(options);
  expect(result).toEqual(refused(reason));
  expect(result.output).not.toContain("LEAK");
});

const DAYS_AGO = "2026-12-01T12:00:00Z";
it.each<[string, Served[], number]>([
  ["only versions with the expiry served", [[DAYS_AGO, EXPIRES]], 0],
  [
    "one replaced another today",
    [
      ["2026-12-15T09:00:00Z", NEWER],
      [DAYS_AGO, EXPIRES],
    ],
    0,
  ],
  [
    "an older one served the last pass",
    [
      ["2026-12-15T09:00:00Z", NEWER],
      [DAYS_AGO, OLDER],
    ],
    1,
  ],
  [
    "it went live minutes before the pass",
    [
      ["2026-12-14T23:55:00Z", NEWER],
      [DAYS_AGO, OLDER],
    ],
    1,
  ],
  [
    "it went live well before the pass",
    [
      ["2026-12-14T23:50:00Z", NEWER],
      [DAYS_AGO, OLDER],
    ],
    0,
  ],
  [
    "an older one served in between",
    [
      ["2026-12-15T10:00:00Z", NEWER],
      ["2026-12-15T09:00:00Z", OLDER],
      [DAYS_AGO, EXPIRES],
    ],
    1,
  ],
  ["an older one has part of the traffic", [[DAYS_AGO, EXPIRES, OLDER]], 1],
  ["the pass is missing from the history", [["2026-12-15T09:00:00Z", NEWER]], 1],
  ["there is no history", [], 1],
])("without a clearance, when %s", async (_name, served, code) => {
  expect(await run({ served, cleared: null })).toMatchObject({ code });
});

// The first pass not accounted for is 14 December and NEWER has the cleanup value under test.
const ALONE: Served[] = [["2026-12-01T12:00:00Z", NEWER]];
const ON = [cleanup("true")];
it.each<[string, Parameters<typeof run>[0], string]>([
  ["a share of the traffic missing", { total: 50 }, "history is incomplete"],
  ["an answer about another version", { answer: NEWER }, "cannot be read"],
  ["cleanup on", { served: ALONE, newer: ON }, "saves may be deleted"],
  ["an empty value", { served: ALONE, newer: [cleanup("")] }, "saves may be deleted"],
  ["another spelling", { served: ALONE, newer: [cleanup("False")] }, "saves may be deleted"],
  ["no value", { served: ALONE, newer: [] }, "saves may be deleted"],
  [
    "a hidden value",
    { served: ALONE, newer: [cleanup(undefined, "secret_text")] },
    "saves may be deleted",
  ],
  [
    "two values",
    { served: ALONE, newer: [cleanup("false"), cleanup("false")] },
    "saves may be deleted",
  ],
  ["no readable version", { served: ALONE, newer: null }, "access error"],
  [
    "cleanup on in a share of the traffic",
    { served: [["2026-12-01T12:00:00Z", OLDER, NEWER]], newer: ON },
    "saves may be deleted",
  ],
  [
    "cleanup on until 23:51 before the first pass",
    {
      served: [
        ["2026-12-13T23:51:00Z", OLDER],
        ["2026-12-01T12:00:00Z", NEWER],
      ],
      newer: ON,
    },
    "saves may be deleted",
  ],
  [
    "cleanup on only after 00:20, then rolled back",
    {
      served: [
        ["2026-12-14T00:40:00Z", OLDER],
        ["2026-12-14T00:30:00Z", NEWER],
        ["2026-12-01T12:00:00Z", OLDER],
      ],
      newer: ON,
    },
    "saves may be deleted",
  ],
  [
    "a history that starts too late",
    { served: [["2026-12-13T23:51:00Z", OLDER]] },
    "does not reach back far enough",
  ],
  [
    "a change during the check",
    {
      later: [
        ["2026-12-15T21:59:59Z", NEWER],
        ["2026-12-01T12:00:00Z", OLDER],
      ],
    },
    "changed during the check",
  ],
])("never clears deleted saves with %s", async (_name, options, reason) => {
  const count = () => {
    throw new Error("the count must not start");
  };
  for (const phase of ["start", "jobs", ["saves", "2026-12-14"]]) {
    const cleared = "2026-12-15 9 23:30 2026-12-14";
    expect(await run({ ...options, phase, cleared, count })).toEqual(refused(reason));
  }
});

it("clears deleted saves only if every version since the first pass had cleanup off", async () => {
  const served: Served[] = [
    ["2026-12-15T09:00:00Z", OLDER, EXPIRES],
    ["2026-12-13T23:50:00Z", OLDER],
    ["2026-12-01T12:00:00Z", NEWER],
  ];
  const result = await run({ phase: ["saves", "2026-12-14"], served, newer: ON });
  expect(result.code).toBe(0);
  expect(result.output.split("\n")).toEqual([
    `2026-12-15T09:00:00.000000000Z 50% ${OLDER} no tag cleanup off`,
    `2026-12-15T09:00:00.000000000Z 50% ${EXPIRES} no tag cleanup off`,
    `2026-12-13T23:50:00.000000000Z 100% ${OLDER} no tag cleanup off`,
    "Cleanup was off from 23:50 UTC before 2026-12-14 until 2026-12-15T22:00:00.000Z.",
  ]);
});

it("clears a version that may serve again only with cleanup off", async () => {
  const saves = ["saves", "2026-12-15", NEWER];
  expect(await run({ phase: saves })).toMatchObject({ code: 0 });
  expect(await run({ phase: saves, newer: ON })).toEqual(refused('exactly "false"'));
  expect(await run({ phase: saves, newer: null })).toEqual(refused("access error"));
});

it("does not trust the mark of a version with cleanup on", async () => {
  expect(await run({ served: ALONE, newer: ON, cleared: null })).toEqual(refused("not set"));
});

it.skipIf(!process.env.DATABASE_URL)(
  "counts only unconfirmed addresses that expired by the last 00:00 UTC",
  async () => {
    // Another time zone, because the pass and the notice use UTC.
    const sql = postgres(process.env.DATABASE_URL!, {
      max: 1,
      connection: { TimeZone: "America/Los_Angeles" },
    });
    const rollBack = new Error("roll back");
    const added = async (confirmed: boolean, offset: string) => {
      let count = Number.NaN;
      const attempt = sql.begin(async (tx) => {
        const before = await overdueAddresses(tx);
        const id = "900000000000003588";
        await tx`insert into users (id, username) values (${id}, 'synthetic')`;
        await tx`insert into member_alert_emails (member_id, address, confirmed_at, expires_at)
          select ${id}, 'synthetic@example.invalid', case when ${confirmed} then midnight end,
            midnight + ${offset}::interval
          from (select date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' as midnight) d`;
        count = (await overdueAddresses(tx)) - before;
        throw rollBack;
      });
      await expect(attempt).rejects.toBe(rollBack);
      return count;
    };
    try {
      expect(await added(false, "-9 days")).toBe(1);
      expect(await added(false, "-1 microsecond")).toBe(1);
      expect(await added(false, "0")).toBe(1);
      expect(await added(false, "1 microsecond")).toBe(0);
      expect(await added(false, "5 days")).toBe(0);
      expect(await added(true, "-9 days")).toBe(0);
      expect(await added(true, "0")).toBe(0);
    } finally {
      await sql.end();
    }
  },
);
