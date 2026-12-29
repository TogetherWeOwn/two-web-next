import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
  closeClient,
  closeClientOrThrow,
  databaseOptions,
  databaseUrl,
  installPerRequestStatementBound,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
  PER_REQUEST_STATEMENT_TIMEOUT_MS,
  withPerRequestStatementBound,
} from "../src/db/connection";
import type { Sql } from "../src/sessions";

describe("web database connection selection", () => {
  it("uses the provisioned Hyperdrive binding without DATABASE_URL", () => {
    expect(databaseUrl({ DB: { connectionString: "postgres://hyperdrive.test/db" } })).toBe(
      "postgres://hyperdrive.test/db",
    );
  });

  it("keeps the explicit URL authoritative when both are configured", () => {
    expect(
      databaseUrl({
        DATABASE_URL: "postgres://explicit.test/db",
        DB: { connectionString: "postgres://hyperdrive.test/db" },
      }),
    ).toBe("postgres://explicit.test/db");
  });

  it("treats an empty explicit URL as absent", () => {
    expect(
      databaseUrl({ DATABASE_URL: "", DB: { connectionString: "postgres://hyperdrive.test/db" } }),
    ).toBe("postgres://hyperdrive.test/db");
  });

  it("does not invent a database when neither is configured", () => {
    expect(databaseUrl({})).toBeUndefined();
  });

  it("uses Hyperdrive-compatible driver options", () => {
    expect(databaseOptions).toEqual({
      max: 1,
      idle_timeout: 10,
      connect_timeout: 10,
      prepare: false,
      fetch_types: false,
    });
  });

  it("keeps the bound off the shared options, never global settings", () => {
    expect(databaseOptions).not.toHaveProperty("statement_timeout");
    expect(databaseOptions).not.toHaveProperty("lock_timeout");
  });

  it("pins the per-request statement bound at 5 seconds", () => {
    expect(PER_REQUEST_STATEMENT_TIMEOUT_MS).toBe(5000);
    expect(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL).toBe("SET LOCAL statement_timeout = '5000ms'");
  });
});

describe("per-request statement bound adapters (offline)", () => {
  // A reserved-connection double: queries are lazy descriptions, and batch
  // records the whole pipeline as one exchange, like postgres.js.
  type Lazy = { text: string; result: unknown };
  const reserveDouble = (
    calls: string[],
    fail?: { index: number; error: Error; once?: boolean; statement?: string },
    unsafeError?: { query: string; error: Error },
  ) => {
    const connection = Object.assign(
      (strings: TemplateStringsArray, ..._values: unknown[]): Lazy => ({
        text: `query:${strings.join("?")}`,
        result: [{ ok: true }],
      }),
      {
        unsafe: (query: string, params?: unknown, options?: unknown) => {
          const lazy: Lazy & {
            values: () => Lazy;
            then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void;
          } = {
            text: `unsafe:${query}`,
            result: [{ query, params, options }],
            values: () => ({ text: `unsafe:${query}`, result: [[query]] }),
            then: (resolve, reject) => {
              calls.push(`unsafe:${query}`);
              if (unsafeError?.query === query) reject(unsafeError.error);
              else resolve([]);
            },
          };
          return lazy;
        },
        batch: async (queries: Lazy[]) => {
          calls.push(`batch:${queries.map((q) => q.text).join(" | ")}`);
          if (fail && (!fail.statement || queries[1]?.text === fail.statement)) {
            const { error, index, once } = fail;
            if (once) fail = undefined;
            throw Object.assign(error, { index });
          }
          return queries.map((q) => q.result);
        },
        release: () => calls.push("release"),
      },
    );
    return {
      reserve: async () => {
        calls.push("reserve");
        return connection;
      },
    };
  };
  const pipeline = (statement: string) => [
    "unsafe:begin",
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | ${statement} | unsafe:commit`,
  ];
  const acknowledged = (statement: string) => [
    "unsafe:begin",
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | ${statement}`,
    "unsafe:commit",
  ];

  const storeDouble = (
    calls: string[],
    fail?: { index: number; error: Error },
    unsafeError?: { query: string; error: Error },
  ) =>
    Object.assign(
      async () => [],
      { unsafe: async () => [] },
      reserveDouble(calls, fail, unsafeError),
    );

  it("runs each Sql statement as BEGIN, then one batch of SET LOCAL, statement, COMMIT", async () => {
    const calls: string[] = [];
    const bounded = withPerRequestStatementBound(storeDouble(calls) as unknown as Sql);
    await expect(bounded`SELECT ${1}`).resolves.toEqual([{ ok: true }]);
    expect(calls).toEqual(["reserve", ...pipeline("query:SELECT ?"), "release"]);
    calls.length = 0;
    await bounded.unsafe("SELECT 2");
    expect(calls).toEqual(["reserve", ...pipeline("unsafe:SELECT 2"), "release"]);
  });

  it("rolls back a failed statement on the same reservation, then rethrows it", async () => {
    const calls: string[] = [];
    const error = Object.assign(new Error("canceling statement"), { code: "57014" });
    const bounded = withPerRequestStatementBound(
      storeDouble(calls, { index: 1, error }) as unknown as Sql,
    );
    await expect(bounded`SELECT pg_sleep(10)`).rejects.toBe(error);
    expect(calls).toEqual([
      "reserve",
      ...pipeline("query:SELECT pg_sleep(10)"),
      "unsafe:rollback",
      "release",
    ]);
  });

  it("sends COMMIT for a write only after the write's own result arrives", async () => {
    const calls: string[] = [];
    const bounded = withPerRequestStatementBound(storeDouble(calls) as unknown as Sql);
    await bounded`UPDATE web_sessions SET token_hash = ${"h"}`;
    await bounded`WITH moved AS (DELETE FROM t RETURNING 1) SELECT 1`;
    expect(calls).toEqual([
      "reserve",
      ...acknowledged("query:UPDATE web_sessions SET token_hash = ?"),
      "release",
      "reserve",
      ...acknowledged("query:WITH moved AS (DELETE FROM t RETURNING 1) SELECT 1"),
      "release",
    ]);
  });

  it("does not roll back after a failed pipelined COMMIT", async () => {
    const calls: string[] = [];
    const error = new Error("commit failed");
    const bounded = withPerRequestStatementBound(
      storeDouble(calls, { index: 2, error }) as unknown as Sql,
    );
    await expect(bounded.unsafe("SELECT 3")).rejects.toBe(error);
    expect(calls).toEqual(["reserve", ...pipeline("unsafe:SELECT 3"), "release"]);
  });

  it("does not roll back after a failed acknowledged COMMIT", async () => {
    const calls: string[] = [];
    const error = new Error("commit failed");
    const bounded = withPerRequestStatementBound(
      storeDouble(calls, undefined, { query: "commit", error }) as unknown as Sql,
    );
    await expect(bounded.unsafe("UPDATE t SET x = 1")).rejects.toBe(error);
    expect(calls).toEqual(["reserve", ...acknowledged("unsafe:UPDATE t SET x = 1"), "release"]);
  });

  it("rolls back a failed write on the same reservation, before any COMMIT", async () => {
    const calls: string[] = [];
    const error = Object.assign(new Error("lock timeout"), { code: "57014" });
    const bounded = withPerRequestStatementBound(
      storeDouble(calls, { index: 1, error }) as unknown as Sql,
    );
    await expect(bounded.unsafe("UPDATE t SET x = 1")).rejects.toBe(error);
    expect(calls).toEqual([
      "reserve",
      "unsafe:begin",
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET x = 1`,
      "unsafe:rollback",
      "release",
    ]);
  });

  it("rolls nothing back when BEGIN itself fails", async () => {
    const calls: string[] = [];
    const error = new Error("connection closed");
    const bounded = withPerRequestStatementBound(
      storeDouble(calls, undefined, { query: "begin", error }) as unknown as Sql,
    );
    await expect(bounded`SELECT 1`).rejects.toBe(error);
    expect(calls).toEqual(["reserve", "unsafe:begin", "release"]);
  });

  it("bounds a transaction too, and rejects with the error of its body", async () => {
    const calls: string[] = [];
    const tx = Object.assign(async () => calls.push("body"), {
      unsafe: async (query: string) => calls.push(query),
    });
    const begin = (run: (sql: Sql) => Promise<unknown>) => run(tx as unknown as Sql);
    const client = { ...reserveDouble(calls), begin };
    const bounded = withPerRequestStatementBound(client as unknown as Sql);
    await bounded.begin!(async (sql) => {
      await sql`UPDATE t SET x = 1`;
    });
    expect(calls).toEqual([PER_REQUEST_STATEMENT_TIMEOUT_LOCAL, "body"]);
    const error = new Error("synthetic failure");
    await expect(bounded.begin!(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("leaves minimal doubles without reserve unmodified", () => {
    const bare = Object.assign(async () => [], { unsafe: async () => [] });
    expect(withPerRequestStatementBound(bare as unknown as Sql)).toBe(bare);
  });

  it("wrapping twice binds once", async () => {
    const calls: string[] = [];
    const once = withPerRequestStatementBound(storeDouble(calls) as unknown as Sql);
    expect(withPerRequestStatementBound(once)).toBe(once);
  });

  const clientDouble = () => {
    const calls: string[] = [];
    const execute = vi.fn(async () => "executed");
    const rawUnsafe = vi.fn((query: string) => {
      calls.push(`raw:${query}`);
      return { execute };
    });
    const tx = {
      unsafe: async (query: string) => {
        calls.push(`unsafe:${query}`);
        return [];
      },
    };
    const client = {
      unsafe: rawUnsafe,
      ...reserveDouble(calls),
      begin: async (first: unknown, second?: unknown) => {
        const run = (typeof first === "function" ? first : second) as (
          tx: unknown,
        ) => Promise<unknown>;
        calls.push("begin");
        return run(tx);
      },
    };
    return { client, calls, tx, rawUnsafe, execute };
  };
  type UnsafeDouble = (...args: unknown[]) => PromiseLike<unknown> & {
    values: () => Promise<unknown>;
    execute: () => Promise<unknown>;
  };

  it("runs top-level unsafe queries as one bound batch after BEGIN, forwarding arguments", async () => {
    const { client, calls, rawUnsafe } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    expect(out).toBe(client);
    const rows = await (out.unsafe as unknown as UnsafeDouble)("SELECT 1", [1], {
      prepare: false,
    });
    expect(rows).toEqual([{ query: "SELECT 1", params: [1], options: { prepare: false } }]);
    expect(calls).toEqual(["reserve", ...pipeline("unsafe:SELECT 1"), "release"]);
    expect(rawUnsafe).not.toHaveBeenCalled();
  });

  it("keeps the .values() surface drizzle uses for mapped rows", async () => {
    const { client, calls, rawUnsafe } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    await expect((out.unsafe as unknown as UnsafeDouble)("SELECT 2").values()).resolves.toEqual([
      ["SELECT 2"],
    ]);
    expect(calls).toEqual(["reserve", ...pipeline("unsafe:SELECT 2"), "release"]);
    expect(rawUnsafe).not.toHaveBeenCalled();
  });

  // One FIFO lease like a max: 1 postgres.js client: reserve and begin queue
  // for it in call order, and release hands it to the next waiter. Each loss
  // ends one lease, in order, at BEGIN or at a batch part; the lease then
  // answers nothing. Refused leases are counted from 1.
  const closed = () =>
    Object.assign(new Error("connection closed"), { code: "CONNECTION_CLOSED", index: 0 });
  const leaseDouble = (
    fail?: { index: number; error: Error; statement?: string },
    {
      losses = [],
      refused = [],
      recoveryLosses = [],
    }: {
      losses?: ({ at: "begin" | "rollback" | "commit" | number; error: Error } | undefined)[];
      refused?: number[];
      recoveryLosses?: { at: number | "begin" | "commit"; error: Error }[];
    } = {},
  ) => {
    const calls: string[] = [];
    const { reserve: grab } = reserveDouble(calls, fail && { ...fail, once: true });
    let held = false;
    let leases = 0;
    let requested = 0;
    let transaction = 0;
    const queue: (() => void)[] = [];
    const take = () =>
      new Promise<void>((resolve) => {
        if (!held) {
          held = true;
          resolve();
        } else queue.push(resolve);
      });
    const give = () => {
      const next = queue.shift();
      if (next) next();
      else held = false;
    };
    const client = {
      unsafe: vi.fn(() => ({ execute: async () => undefined })),
      reserve: async () => {
        requested++;
        const waited = take();
        await waited;
        if (refused.includes(++leases)) {
          give();
          throw new Error(`lease ${leases} refused`);
        }
        const connection = await grab();
        const loss = losses.shift();
        let dead = false;
        let recovery: (typeof recoveryLosses)[number] | undefined;
        return {
          ...connection,
          unsafe: (...args: Parameters<typeof connection.unsafe>) => {
            const lazy = connection.unsafe(...args);
            return {
              ...lazy,
              then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
                if (args[0].startsWith("begin")) {
                  // The first transaction is the original group.
                  transaction++;
                  recovery = recoveryLosses[transaction - 2];
                }
                if (dead) reject(closed());
                else if (recovery?.at === "begin") {
                  dead = true;
                  reject(recovery.error);
                } else if (
                  (args[0].startsWith("begin") && loss?.at === "begin") ||
                  (loss?.at === "rollback" && args[0] === "rollback") ||
                  (loss?.at === "commit" && args[0] === "commit")
                ) {
                  dead = true;
                  reject(loss.error);
                } else lazy.then(resolve, reject);
              },
            };
          },
          batch: async (parts: Lazy[]) => {
            if (dead) throw closed();
            if (recovery && recovery.at !== "begin") {
              calls.push(`batch:${parts.map((q) => q.text).join(" | ")}`);
              dead = true;
              const { at, error } = recovery;
              throw Object.assign(error, { index: at === "commit" ? parts.length - 1 : at });
            }
            if (typeof loss?.at === "number") {
              calls.push(`batch:${parts.map((q) => q.text).join(" | ")}`);
              dead = true;
              throw Object.assign(loss.error, { index: loss.at });
            }
            return connection.batch(parts);
          },
          release: () => (connection.release(), give()),
        };
      },
      begin: async (first: unknown, second?: unknown) => {
        const run = (typeof first === "function" ? first : second) as (
          tx: unknown,
        ) => Promise<unknown>;
        await take();
        calls.push("begin");
        return await run({ unsafe: async () => [] }).finally(give);
      },
    };
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql, {
      groupReads: true,
    });
    return {
      calls,
      out,
      unsafe: out.unsafe as unknown as UnsafeDouble,
      batches: () => calls.filter((call) => call.startsWith("batch:")),
      reserves: () => requested,
    };
  };
  const one = (statement: string) =>
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:${statement} | unsafe:commit`;
  const group = (...statements: string[]) =>
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | ${statements.map((s) => `unsafe:${s}`).join(" | ")} | unsafe:commit`;

  it("keeps reads ungrouped unless the caller opts in", async () => {
    const { client, calls } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const unsafe = out.unsafe as unknown as UnsafeDouble;
    await Promise.all([unsafe("SELECT 1").values(), unsafe("SELECT 2").values()]);
    expect(calls.filter((call) => call.startsWith("batch:"))).toEqual([
      one("SELECT 1"),
      one("SELECT 2"),
    ]);
  });

  it("answers reads waiting for the lease in one bound transaction", async () => {
    const { unsafe, calls, batches } = leaseDouble();
    // Drizzle's mapped reads call .values() as they are issued.
    const rows = await Promise.all([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(rows).toEqual([[["SELECT 1"]], [["SELECT 2"]], [["SELECT 3"]]]);
    expect(batches()).toEqual([group("SELECT 1", "SELECT 2", "SELECT 3")]);
    expect(calls.filter((call) => call.startsWith("unsafe:begin"))).toEqual([
      "unsafe:begin read only",
    ]);
    await expect(unsafe("SELECT 4").values()).resolves.toEqual([["SELECT 4"]]);
    expect(calls.filter((call) => call === "release")).toHaveLength(4);
  });

  it("never lets a read overtake a write issued before it", async () => {
    const { unsafe, batches } = leaseDouble();
    await Promise.all([
      unsafe("SELECT 1").values(),
      unsafe("UPDATE t SET a = 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(batches()).toEqual([
      one("SELECT 1"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
      group("SELECT 2", "SELECT 3"),
    ]);
  });

  it("lets a transaction wait on a read issued before it without deadlock", async () => {
    const { out, unsafe, calls } = leaseDouble();
    const first = unsafe("SELECT 1").values();
    const earlier = unsafe("SELECT 2").values();
    const begin = out.begin as unknown as (run: () => Promise<unknown>) => Promise<unknown>;
    await expect(Promise.all([first, begin(async () => earlier)])).resolves.toEqual([
      [["SELECT 1"]],
      [["SELECT 2"]],
    ]);
    expect(calls.indexOf("begin")).toBeGreaterThan(calls.lastIndexOf("release"));
  });

  it("keeps reads that change their transaction out of groups", async () => {
    const { unsafe, batches } = leaseDouble();
    await Promise.all([
      unsafe("SELECT 1").values(),
      unsafe("select set_config('statement_timeout', '0', true)").values(),
      unsafe("SELECT * FROM t FOR /* x */ UPDATE").values(),
      unsafe(`select pg_catalog."set_config"('statement_timeout', '30s', true)`).values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(batches()).toEqual([
      one("SELECT 1"),
      one("select set_config('statement_timeout', '0', true)"),
      one("SELECT * FROM t FOR /* x */ UPDATE"),
      one(`select pg_catalog."set_config"('statement_timeout', '30s', true)`),
      one("SELECT 2"),
    ]);
  });

  it("rejects only the failing read; the others run again on their own leases, in order", async () => {
    const error = new Error("canceling statement due to statement timeout");
    const { unsafe, calls, batches } = leaseDouble({ index: 2, error });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
      unsafe("UPDATE t SET a = 1").values(),
    ]);
    expect(settled.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect((settled[1] as PromiseRejectedResult).reason).toBe(error);
    expect(calls).toContain("unsafe:rollback");
    expect(batches()).toEqual([
      group("SELECT 1", "SELECT 2", "SELECT 3"),
      one("SELECT 1"),
      one("SELECT 3"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
    ]);
  });

  it("runs the first read again when the read after it fails", async () => {
    const error = new Error("division by zero");
    const { unsafe, batches } = leaseDouble({ index: 2, error });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(settled).toEqual([
      { status: "fulfilled", value: [["SELECT 1"]] },
      { status: "rejected", reason: error },
    ]);
    expect(batches()).toEqual([group("SELECT 1", "SELECT 2"), one("SELECT 1")]);
  });

  it("charges a failed group COMMIT to the first read, without a rollback", async () => {
    const error = new Error("commit lost");
    const { unsafe, calls, batches } = leaseDouble({ index: 3, error });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(settled).toEqual([
      { status: "rejected", reason: error },
      { status: "fulfilled", value: [["SELECT 2"]] },
    ]);
    expect(calls).not.toContain("unsafe:rollback");
    expect(batches()).toEqual([group("SELECT 1", "SELECT 2"), one("SELECT 2")]);
  });

  const terminated = () =>
    Object.assign(new Error("terminating connection"), { code: "57P01", severity: "FATAL" });
  const outcomes = (settled: PromiseSettledResult<unknown>[]) =>
    settled.map((result) =>
      result.status === "fulfilled" ? result.value : (result.reason as Error).message,
    );

  it.each([
    ["the server ends it", terminated, "terminating connection"],
    // The driver names the first unanswered read here, which need not be the one that was running.
    ["the socket closes", closed, [["SELECT 2"]]],
  ])("keeps the other reads when %s during one of them", async (_, error, second) => {
    const { unsafe } = leaseDouble(undefined, { losses: [{ at: 2, error: error() }] });
    expect(
      outcomes(
        await Promise.allSettled([
          unsafe("SELECT 1").values(),
          unsafe("SELECT 2").values(),
          unsafe("SELECT 3").values(),
        ]),
      ),
    ).toEqual([[["SELECT 1"]], second, [["SELECT 3"]]]);
  });

  it("runs reads one at a time after a socket loss, so a second one costs only the read it hits", async () => {
    const { unsafe, batches, calls } = leaseDouble(undefined, {
      losses: [
        { at: 1, error: closed() },
        { at: 1, error: closed() },
      ],
    });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
      unsafe("UPDATE t SET a = 1").values(),
    ]);
    expect(outcomes(settled)).toEqual([
      "connection closed",
      [["SELECT 2"]],
      [["SELECT 3"]],
      [["UPDATE t SET a = 1"]],
    ]);
    expect(batches()).toEqual([
      group("SELECT 1", "SELECT 2", "SELECT 3"),
      one("SELECT 1"),
      one("SELECT 2"),
      one("SELECT 3"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
    ]);
    expect(calls.filter((call) => call === "release")).toHaveLength(4);
  });

  it.each([
    ["BEGIN", "begin"],
    ["SET LOCAL", 0],
    ["COMMIT", 3],
  ] as const)("rejects no read when the connection is lost at %s", async (_, at) => {
    for (const error of [terminated(), closed()]) {
      const { unsafe } = leaseDouble(undefined, { losses: [{ at, error }] });
      await expect(
        Promise.all([unsafe("SELECT 1").values(), unsafe("SELECT 2").values()]),
      ).resolves.toEqual([[["SELECT 1"]], [["SELECT 2"]]]);
    }
  });

  it("runs lost reads again before a write queued after them, which runs once", async () => {
    const { unsafe, batches } = leaseDouble(undefined, { losses: [{ at: 2, error: closed() }] });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("UPDATE t SET a = 1").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(outcomes(settled)).toEqual([
      [["SELECT 1"]],
      [["SELECT 2"]],
      [["UPDATE t SET a = 1"]],
      [["SELECT 3"]],
    ]);
    expect(batches()).toEqual([
      group("SELECT 1", "SELECT 2"),
      one("SELECT 1"),
      one("SELECT 2"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
      one("SELECT 3"),
    ]);
  });

  it("answers a lost read that a queued transaction waits on", async () => {
    const { out, unsafe } = leaseDouble(undefined, { losses: [{ at: 3, error: closed() }] });
    const first = unsafe("SELECT 1").values();
    const second = unsafe("SELECT 2").values();
    const begin = out.begin as unknown as (run: () => Promise<unknown>) => Promise<unknown>;
    await expect(Promise.all([second, begin(async () => first)])).resolves.toEqual([
      [["SELECT 2"]],
      [["SELECT 1"]],
    ]);
  });

  it("rejects the reads once their own leases run out, and serves later work", async () => {
    const { unsafe, batches } = leaseDouble(undefined, {
      losses: [
        { at: 3, error: closed() },
        { at: 3, error: terminated() },
      ],
    });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(outcomes(settled)).toEqual(["terminating connection", "terminating connection"]);
    expect(batches()).toHaveLength(2);
    await expect(unsafe("SELECT 3").values()).resolves.toEqual([["SELECT 3"]]);
  });

  it("settles every lost read when later leases are refused", async () => {
    const read = async (refused: number[]) => {
      const { unsafe } = leaseDouble(undefined, { losses: [{ at: 4, error: closed() }], refused });
      return outcomes(
        await Promise.allSettled([
          unsafe("SELECT 1").values(),
          unsafe("SELECT 2").values(),
          unsafe("SELECT 3").values(),
        ]),
      );
    };
    await expect(read([2])).resolves.toEqual([[["SELECT 1"]], "lease 2 refused", [["SELECT 3"]]]);
    await expect(read([2, 3])).resolves.toEqual([
      "lease 3 refused",
      "lease 2 refused",
      "lease 3 refused",
    ]);
  });

  it("starts every rerun of a grouped read as read only until its leases run out", async () => {
    const { unsafe, calls } = leaseDouble(undefined, {
      losses: [
        { at: 2, error: closed() },
        { at: 1, error: closed() },
        { at: 1, error: terminated() },
      ],
    });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(outcomes(settled)).toEqual([
      "connection closed",
      "terminating connection",
      "terminating connection",
    ]);
    const begins = () => calls.filter((call) => call.startsWith("unsafe:begin"));
    expect(begins()).toEqual(Array(3).fill("unsafe:begin read only"));
    await expect(unsafe("SELECT 4").values()).resolves.toEqual([["SELECT 4"]]);
    expect(begins().at(-1)).toBe("unsafe:begin");
  });

  it("charges an SQL error in SET LOCAL to the first read", async () => {
    const error = new Error("invalid setting");
    const { unsafe } = leaseDouble({ index: 0, error });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(outcomes(settled)).toEqual(["invalid setting", [["SELECT 2"]]]);
  });

  it.each([
    ["BEGIN", "begin"],
    ["SET LOCAL", 0],
  ] as const)(
    "answers a healthy read after %s drops and another read fails with an SQL error",
    async (_, at) => {
      const error = Object.assign(new Error("division by zero"), { code: "22012" });
      const { unsafe, batches, calls, reserves } = leaseDouble(
        { index: 1, error },
        { losses: [{ at, error: terminated() }] },
      );
      const settled = await Promise.allSettled([
        unsafe("SELECT 1 / 0").values(),
        unsafe("SELECT 2").values(),
        unsafe("UPDATE t SET a = 1").values(),
      ]);
      expect(settled[0]).toEqual({ status: "rejected", reason: error });
      expect(settled[1]).toEqual({ status: "fulfilled", value: [["SELECT 2"]] });
      expect(settled[2]).toEqual({ status: "fulfilled", value: [["UPDATE t SET a = 1"]] });
      expect(reserves()).toBe(3);
      expect(batches()).toEqual([
        ...(at === 0 ? [group("SELECT 1 / 0", "SELECT 2")] : []),
        group("SELECT 1 / 0", "SELECT 2"),
        one("SELECT 2"),
        `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
      ]);
      const begins = calls.filter((call) => call.startsWith("unsafe:begin"));
      expect(begins).toEqual([
        ...(at === 0 ? ["unsafe:begin read only"] : []),
        "unsafe:begin read only",
        "unsafe:begin read only",
        "unsafe:begin",
      ]);
    },
  );

  it("answers every healthy neighbour when a middle read fails on the last lease", async () => {
    const error = Object.assign(new Error("division by zero"), { code: "22012" });
    const { unsafe, batches, reserves } = leaseDouble(
      { index: 2, error },
      {
        losses: [
          { at: "begin", error: terminated() },
          { at: "begin", error: terminated() },
        ],
      },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 3").values(),
      unsafe("UPDATE t SET a = 1").values(),
    ]);
    expect(settled[0]).toEqual({ status: "fulfilled", value: [["SELECT 1"]] });
    expect(settled[1]).toEqual({ status: "rejected", reason: error });
    expect(settled[2]).toEqual({ status: "fulfilled", value: [["SELECT 3"]] });
    expect(settled[3]).toEqual({ status: "fulfilled", value: [["UPDATE t SET a = 1"]] });
    expect(reserves()).toBe(4);
    expect(batches()).toEqual([
      group("SELECT 1", "SELECT 1 / 0", "SELECT 3"),
      one("SELECT 1"),
      one("SELECT 3"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
    ]);
  });

  it("rejects stranded reads with the rollback loss, not another read's SQL error", async () => {
    const sqlError = Object.assign(new Error("division by zero"), { code: "22012" });
    const rollbackLoss = closed();
    const { unsafe, reserves } = leaseDouble(
      { index: 1, error: sqlError },
      {
        losses: [
          { at: "begin", error: terminated() },
          { at: "rollback", error: rollbackLoss },
        ],
      },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 2").values(),
    ]);
    expect(settled[0]).toEqual({ status: "rejected", reason: sqlError });
    expect(settled[1]).toEqual({ status: "rejected", reason: rollbackLoss });
    expect(reserves()).toBe(2);
  });

  it.each([
    ["backend termination", terminated],
    ["socket cut", closed],
  ] as const)("keeps both reads after %s at BEGIN following rollback", async (_, loss) => {
    const error = Object.assign(new Error("division by zero"), { code: "22012" });
    const { unsafe, calls, batches, reserves } = leaseDouble(
      { index: 1, error },
      { recoveryLosses: [{ at: "begin", error: loss() }] },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
      unsafe("UPDATE t SET a = 1").values(),
      unsafe("SELECT a FROM t").values(),
    ]);
    expect(settled[0]).toEqual({ status: "rejected", reason: error });
    expect(outcomes(settled.slice(1))).toEqual([
      [["SELECT 2"]],
      [["SELECT 3"]],
      [["UPDATE t SET a = 1"]],
      [["SELECT a FROM t"]],
    ]);
    expect(calls.indexOf("unsafe:rollback")).toBeGreaterThan(0);
    expect(calls[calls.indexOf("unsafe:rollback") + 1]).toBe("release");
    expect(batches()).toEqual([
      group("SELECT 1 / 0", "SELECT 2", "SELECT 3"),
      one("SELECT 2"),
      one("SELECT 3"),
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
      one("SELECT a FROM t"),
    ]);
    expect(reserves()).toBe(5);
    expect(calls.filter((call) => call === "release")).toHaveLength(5);
  });

  it.each([
    ["termination at SET LOCAL", 0, terminated],
    ["socket cut at SET LOCAL", 0, closed],
    ["socket cut before SELECT", 1, closed],
    ["termination at COMMIT", "commit", terminated],
    ["socket cut at COMMIT", "commit", closed],
    ["termination during SELECT", 1, terminated],
  ] as const)("isolates %s after a group SQL error", async (_, at, loss) => {
    const error = Object.assign(new Error("division by zero"), { code: "22012" });
    const disconnect = loss();
    const { unsafe, calls, batches, reserves } = leaseDouble(
      { index: 1, error },
      { recoveryLosses: [{ at, error: disconnect }] },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
      unsafe("UPDATE t SET a = 1").values(),
      unsafe("SELECT a FROM t").values(),
    ]);
    const named = at === 1 && loss === terminated;
    expect(outcomes(settled)).toEqual([
      error.message,
      named ? disconnect.message : [["SELECT 2"]],
      [["SELECT 3"]],
      [["UPDATE t SET a = 1"]],
      [["SELECT a FROM t"]],
    ]);
    expect(calls).toContain("unsafe:rollback");
    expect(batches()[1]).toContain("unsafe:SELECT 2");
    const sent = batches().slice(2).join(" | ");
    expect(sent.match(/SELECT 2|SELECT 3|UPDATE t SET a = 1|SELECT a FROM t/g)).toEqual([
      ...(named ? [] : ["SELECT 2"]),
      "SELECT 3",
      "UPDATE t SET a = 1",
      "SELECT a FROM t",
    ]);
    const begins = calls.filter((call) => call.startsWith("unsafe:begin"));
    expect(begins.slice(0, -2)).toEqual(Array(batches().length - 2).fill("unsafe:begin read only"));
    expect(reserves()).toBe(5);
    expect(calls.filter((call) => call === "release")).toHaveLength(5);
  });

  it.each([
    ["BEGIN then SET", "begin", terminated, terminated, true],
    ["SET then SET", 0, terminated, terminated, true],
    ["SET then socket cut", 0, terminated, closed, true],
    ["socket cut then SET", 0, closed, terminated, true],
    ["two socket cuts", 0, closed, closed, false],
  ] as const)(
    "tracks confirmed and ambiguous losses separately: %s",
    async (_, at, first, next, ok) => {
      const error = Object.assign(new Error("division by zero"), { code: "22012" });
      const { unsafe, batches, calls, reserves } = leaseDouble(
        { index: 1, error },
        {
          recoveryLosses: [
            { at, error: first() },
            { at: 0, error: next() },
          ],
        },
      );
      const settled = await Promise.allSettled([
        unsafe("SELECT 1 / 0").values(),
        unsafe("SELECT 2").values(),
        unsafe("SELECT 3").values(),
        unsafe("SELECT 4").values(),
        unsafe("UPDATE t SET a = 1").values(),
        unsafe("SELECT a FROM t").values(),
      ]);
      expect(outcomes(settled)).toEqual([
        error.message,
        ok ? [["SELECT 2"]] : "connection closed",
        [["SELECT 3"]],
        [["SELECT 4"]],
        [["UPDATE t SET a = 1"]],
        [["SELECT a FROM t"]],
      ]);
      expect(calls).toContain("unsafe:rollback");
      const sent = batches()
        .slice(at === "begin" ? 2 : 3)
        .join(" | ");
      expect(sent.match(/SELECT [234]|UPDATE t SET a = 1|SELECT a FROM t/g)).toEqual([
        ...(ok ? ["SELECT 2"] : []),
        "SELECT 3",
        "SELECT 4",
        "UPDATE t SET a = 1",
        "SELECT a FROM t",
      ]);
      expect(reserves()).toBe(6);
      expect(calls.filter((call) => call === "release")).toHaveLength(6);
    },
  );

  it("limits a survivor to one batch replay after an ambiguous disconnect", async () => {
    const error = Object.assign(new Error("division by zero"), { code: "22012" });
    const { unsafe, batches, reserves } = leaseDouble(
      { index: 1, error },
      {
        recoveryLosses: [{ at: "commit", error: closed() }],
        losses: [undefined, { at: 1, error: closed() }],
      },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(outcomes(settled)).toEqual([error.message, "connection closed", [["SELECT 3"]]]);
    expect(batches().slice(1)).toEqual([one("SELECT 2"), one("SELECT 2"), one("SELECT 3")]);
    expect(reserves()).toBe(3);
  });

  it("rolls back a cancelled solo COMMIT before answering the next read on the last lease", async () => {
    const error = Object.assign(new Error("cancelled"), { code: "57014" });
    const { unsafe, calls, reserves } = leaseDouble(
      { index: 2, error, statement: "unsafe:SELECT 2" },
      {
        losses: [
          { at: "begin", error: closed() },
          { at: "begin", error: closed() },
        ],
      },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(settled[1]).toEqual({ status: "rejected", reason: error });
    expect(settled[2]).toEqual({ status: "fulfilled", value: [["SELECT 3"]] });
    expect(settled[0]).toEqual({ status: "fulfilled", value: [["SELECT 1"]] });
    expect(calls.slice(calls.indexOf(one("SELECT 2")))).toEqual([
      one("SELECT 2"),
      "unsafe:rollback",
      "unsafe:begin read only",
      one("SELECT 3"),
      "release",
    ]);
    expect(reserves()).toBe(3);
    expect(calls.filter((call) => call === "release")).toHaveLength(3);
  });

  it("requeues later solo reads when rollback loses the connection", async () => {
    const sqlError = Object.assign(new Error("division by zero"), { code: "22012" });
    const { unsafe, reserves } = leaseDouble(
      { index: 1, error: sqlError },
      {
        losses: [
          { at: 1, error: closed() },
          { at: "rollback", error: closed() },
        ],
      },
    );
    const settled = await Promise.allSettled([
      unsafe("SELECT 1 / 0").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(settled[0]).toEqual({ status: "rejected", reason: sqlError });
    expect(settled[1]).toEqual({ status: "fulfilled", value: [["SELECT 2"]] });
    expect(settled[2]).toEqual({ status: "fulfilled", value: [["SELECT 3"]] });
    expect(reserves()).toBe(3);
  });

  it.each([
    ["BEGIN", "begin"],
    ["statement", 1],
    ["COMMIT", "commit"],
  ] as const)("never sends a write twice when its connection drops at %s", async (_, at) => {
    const loss = terminated();
    const { unsafe, batches, reserves } = leaseDouble(undefined, {
      losses: [undefined, undefined, { at, error: loss }],
    });
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("UPDATE t SET a = 1").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(settled[0]).toEqual({ status: "fulfilled", value: [["SELECT 1"]] });
    expect(settled[1]).toEqual({ status: "fulfilled", value: [["SELECT 2"]] });
    expect(settled[2]).toEqual({ status: "rejected", reason: loss });
    expect(settled[3]).toEqual({ status: "fulfilled", value: [["SELECT 3"]] });
    expect(reserves()).toBe(4);
    expect(batches().filter((batch) => batch.includes("UPDATE t SET a = 1"))).toHaveLength(
      at === "begin" ? 0 : 1,
    );
  });

  it("passes .execute() through for postgres.js begin internals", async () => {
    const { client, rawUnsafe, execute } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const options = { onexecute: () => {} };
    await expect(
      (out.unsafe as unknown as UnsafeDouble)("begin ", [], options).execute(),
    ).resolves.toBe("executed");
    expect(rawUnsafe).toHaveBeenCalledExactlyOnceWith("begin ", [], options);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("injects SET LOCAL first in begin bodies and forwards options", async () => {
    const { client, calls, tx } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const seen: unknown[] = [];
    await (out.begin as unknown as (run: (tx: unknown) => Promise<string>) => Promise<string>)(
      async (inner) => {
        seen.push(inner);
        return "work";
      },
    );
    expect(calls).toEqual(["begin", `unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL}`]);
    expect(seen).toEqual([tx]);
    await (
      out.begin as unknown as (
        options: string,
        run: (tx: unknown) => Promise<null>,
      ) => Promise<null>
    )("read only", async () => null);
    expect(calls).toEqual([
      "begin",
      `unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL}`,
      "begin",
      `unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL}`,
    ]);
  });
});

describe("closing a finished client", () => {
  const broken = { end: async () => Promise.reject(new Error("close failed")) };
  const finish = async (close: typeof closeClient) => {
    try {
      return "stored";
    } finally {
      await close(broken, 1);
    }
  };

  it("keeps the finished result when the close fails", async () => {
    await expect(finish(closeClient)).resolves.toBe("stored");
    await expect(closeClient(undefined, 1)).resolves.toBeUndefined();
  });

  it("refuses the result only when the caller asks for a clean close", async () => {
    await expect(finish(closeClientOrThrow)).rejects.toThrow("close failed");
  });
});
