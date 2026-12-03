// Grouped bound reads (src/db/connection.ts boundReadGroups) against real
// Postgres. Registered inside the Postgres-gated suite in
// test/sessions.test.ts, which already owns the DATABASE_URL gate.
import { describe, expect, it } from "vitest";
import { databaseOptions, installPerRequestStatementBound } from "../../src/db/connection";

export function groupedBoundReads(url: string) {
  describe("grouped bound reads (postgres)", () => {
    const open = async () => {
      const { default: postgres } = await import("postgres");
      return installPerRequestStatementBound(postgres(url, databaseOptions), { groupReads: true });
    };

    it("runs waiting reads in one bounded transaction, each in its own result shape", async () => {
      const client = await open();
      try {
        const [mapped, plain] = await Promise.all([
          client.unsafe("select 1 as n, transaction_timestamp()::text as tx").values(),
          client.unsafe(
            "select transaction_timestamp()::text as tx, current_setting('statement_timeout') as bound",
          ),
        ]);
        expect(mapped[0]?.[0]).toBe(1);
        // One transaction, still bounded at 5 s.
        expect(plain[0]).toEqual({ tx: mapped[0]?.[1], bound: "5s" });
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
}
