import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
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
    fail?: { index: number; error: Error; once?: boolean },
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
          if (fail) {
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
  // BEGIN is acknowledged on its own first, then the rest goes as one batch;
  // a plain SELECT pipelines COMMIT into it.
  const pipeline = (statement: string) => [
    "unsafe:begin",
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | ${statement} | unsafe:commit`,
  ];
  // Anything else waits for its own result before COMMIT is sent.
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

  it("leaves minimal doubles without reserve unmodified", () => {
    const bare = Object.assign(async () => [], { unsafe: async () => [] });
    expect(withPerRequestStatementBound(bare as unknown as Sql)).toBe(bare);
  });

  it("wrapping twice binds once", async () => {
    const calls: string[] = [];
    const once = withPerRequestStatementBound(storeDouble(calls) as unknown as Sql);
    expect(withPerRequestStatementBound(once)).toBe(once);
  });

  const clientDouble = (fail?: { index: number; error: Error; once?: boolean }) => {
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
      ...reserveDouble(calls, fail),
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

  const grouped = (...statements: string[]) => [
    "unsafe:begin",
    `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | ${statements.join(" | ")} | unsafe:commit`,
  ];

  it("runs reads waiting on the reservation as one bound transaction", async () => {
    const { client, calls } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const unsafe = out.unsafe as unknown as UnsafeDouble;
    // Drizzle's mapped reads call .values() as they are issued.
    const rows = await Promise.all([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(rows).toEqual([[["SELECT 1"]], [["SELECT 2"]], [["SELECT 3"]]]);
    expect(calls).toEqual([
      "reserve",
      ...grouped("unsafe:SELECT 1", "unsafe:SELECT 2", "unsafe:SELECT 3"),
      "release",
    ]);
  });

  it("groups reads that queue while a group runs, and keeps writes out of groups", async () => {
    const { client, calls } = clientDouble();
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const unsafe = out.unsafe as unknown as UnsafeDouble;
    const first = Promise.resolve(unsafe("SELECT 1"));
    const write = Promise.resolve(unsafe("UPDATE t SET a = 1"));
    await Promise.resolve();
    const later = Promise.all([unsafe("SELECT 2"), unsafe("SELECT 3")]);
    await Promise.all([first, write, later]);
    expect(calls.filter((call) => call.startsWith("batch:"))).toEqual([
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 1 | unsafe:commit`,
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:UPDATE t SET a = 1`,
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 2 | unsafe:SELECT 3 | unsafe:commit`,
    ]);
  });

  it("rejects only the failing read of a group and re-runs the others alone", async () => {
    const error = new Error("canceling statement due to statement timeout");
    const { client, calls } = clientDouble({ index: 2, error, once: true });
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const unsafe = out.unsafe as unknown as UnsafeDouble;
    const settled = await Promise.allSettled([
      unsafe("SELECT 1").values(),
      unsafe("SELECT 2").values(),
      unsafe("SELECT 3").values(),
    ]);
    expect(settled.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect((settled[1] as PromiseRejectedResult).reason).toBe(error);
    expect(calls.slice(0, 5)).toEqual([
      "reserve",
      ...grouped("unsafe:SELECT 1", "unsafe:SELECT 2", "unsafe:SELECT 3"),
      "unsafe:rollback",
      "release",
    ]);
    // Each survivor runs as its own bound statement; a real max: 1 client
    // serializes them, this double does not.
    expect(
      calls
        .slice(5)
        .filter((call) => call.startsWith("batch:"))
        .sort(),
    ).toEqual([
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 1 | unsafe:commit`,
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 3 | unsafe:commit`,
    ]);
  });

  it("re-runs every read alone after a failed group COMMIT, without a rollback", async () => {
    const { client, calls } = clientDouble({
      index: 3,
      error: new Error("commit lost"),
      once: true,
    });
    const out = installPerRequestStatementBound(client as unknown as postgres.Sql);
    const unsafe = out.unsafe as unknown as UnsafeDouble;
    await expect(Promise.all([unsafe("SELECT 1"), unsafe("SELECT 2")])).resolves.toHaveLength(2);
    expect(calls).not.toContain("unsafe:rollback");
    expect(calls.filter((call) => call.startsWith("batch:"))).toEqual([
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 1 | unsafe:SELECT 2 | unsafe:commit`,
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 1 | unsafe:commit`,
      `batch:unsafe:${PER_REQUEST_STATEMENT_TIMEOUT_LOCAL} | unsafe:SELECT 2 | unsafe:commit`,
    ]);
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

describe.skipIf(!process.env.DATABASE_URL)("grouped bound reads (postgres)", () => {
  const open = async () => {
    const { default: postgres } = await import("postgres");
    return installPerRequestStatementBound(
      postgres(process.env.DATABASE_URL as string, databaseOptions),
    );
  };

  it("runs reads queued on one client in one bounded transaction", async () => {
    const client = await open();
    try {
      const rows = await Promise.all(
        [1, 2, 3].map(() =>
          client
            .unsafe(
              "select transaction_timestamp()::text as tx, current_setting('statement_timeout') as bound",
            )
            .values(),
        ),
      );
      expect(new Set(rows.map((r) => r[0]?.[0])).size).toBe(1);
      expect(rows.map((r) => r[0]?.[1])).toEqual(["5s", "5s", "5s"]);
    } finally {
      await client.end({ timeout: 1 });
    }
  });

  it("rejects only the failing read and still answers its neighbours", async () => {
    const client = await open();
    try {
      const settled = await Promise.allSettled([
        client.unsafe("select 1 as n").values(),
        client.unsafe("select 1 / 0 as n").values(),
        client.unsafe("select 3 as n"),
      ]);
      expect(settled[0]).toEqual({ status: "fulfilled", value: [[1]] });
      expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "22012" } });
      expect(settled[2]).toMatchObject({ status: "fulfilled", value: [{ n: 3 }] });
    } finally {
      await client.end({ timeout: 1 });
    }
  });
});
