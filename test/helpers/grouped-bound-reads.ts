import net from "node:net";
import { describe, expect, it } from "vitest";
import { databaseOptions, installPerRequestStatementBound } from "../../src/db/connection";

export function groupedBoundReads(url: string) {
  describe("grouped bound reads (postgres)", () => {
    const open = async (overrides: { host?: string; port?: number } = {}) => {
      const { default: postgres } = await import("postgres");
      return installPerRequestStatementBound(postgres(url, { ...databaseOptions, ...overrides }), {
        groupReads: true,
      });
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

    const withTable = async (
      run: (
        client: Awaited<ReturnType<typeof open>>,
        table: string,
        count: () => Promise<unknown>,
      ) => Promise<void>,
    ) => {
      const [client, observer] = [await open(), await open()];
      const table = `grouped_reads_${crypto.randomUUID().replaceAll("-", "")}`;
      try {
        await observer.unsafe(`create table ${table} (n int)`);
        await run(client, table, async () => {
          const [row] = await observer.unsafe(`select count(*)::int as n from ${table}`);
          return row?.n;
        });
      } finally {
        await client.end({ timeout: 1 });
        await observer.unsafe(`drop table if exists ${table} cascade`);
        await observer.end({ timeout: 1 });
      }
    };

    it("keeps answered reads when the backend ends, ahead of a later write", async () => {
      await withTable(async (client, table, count) => {
        const settled = await Promise.allSettled([
          client.unsafe(`select count(*)::int as n from ${table}`).values(),
          client.unsafe("select pg_terminate_backend(pg_backend_pid()), pg_sleep(4)").values(),
          client.unsafe(`select count(*)::int + 10 as n from ${table}`).values(),
          client.unsafe(`insert into ${table} values (1)`).values(),
        ]);
        expect(settled[0]).toEqual({ status: "fulfilled", value: [[0]] });
        expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "57P01" } });
        expect(settled[2]).toEqual({ status: "fulfilled", value: [[10]] });
        expect(settled[3]?.status).toBe("fulfilled");
        await expect(count()).resolves.toBe(1);
      });
    });

    it("answers every read when the socket is cut while one runs, before any read replied", async () => {
      const target = new URL(url);
      const cuts: (() => void)[] = [];
      // The first connection is cut once SET LOCAL has replied, while the second read sleeps.
      // A string parameter makes SET LOCAL reply early, so the driver then names the first read.
      const relay = net.createServer((client) => {
        const server = net.connect(Number(target.port || 5432), target.hostname);
        const cut = () => {
          client.destroy();
          server.destroy();
        };
        let armed = cuts.push(cut) === 1;
        for (const socket of [client, server]) socket.on("error", cut).on("close", cut);
        client.pipe(server);
        server.on("data", (data) => {
          client.write(data);
          if (!armed || !data.includes("SET\0")) return;
          armed = false;
          setTimeout(cut, 50);
        });
      });
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
      const { port } = relay.address() as net.AddressInfo;
      const client = await open({ host: "127.0.0.1", port });
      try {
        const settled = await Promise.allSettled([
          client.unsafe("select $1::text as n", ["1"]).values(),
          client.unsafe("select 2 as n from pg_sleep(0.5)").values(),
          client.unsafe("select 1 / 0 as n").values(),
        ]);
        expect(cuts).toHaveLength(2);
        expect(settled[0]).toEqual({ status: "fulfilled", value: [["1"]] });
        expect(settled[1]).toEqual({ status: "fulfilled", value: [[2]] });
        expect(settled[2]).toMatchObject({ status: "rejected", reason: { code: "22012" } });
      } finally {
        await client.end({ timeout: 1 });
        for (const cut of cuts) cut();
        await new Promise((resolve) => relay.close(resolve));
      }
    });

    // `_add()` inserts one row. `_try()` does so only where it may write, so it can lead a group.
    const withWriter = (run: Parameters<typeof withTable>[0]) =>
      withTable(async (client, table, count) => {
        await client.unsafe(
          `create function ${table}_add() returns int language sql as 'insert into ${table} values (1) returning n'`,
        );
        await client.unsafe(
          `create function ${table}_try() returns text language plpgsql as $$ begin
            if current_setting('transaction_read_only') = 'off' then perform ${table}_add(); end if;
            return current_setting('transaction_read_only'); end $$`,
        );
        try {
          await run(client, table, count);
        } finally {
          await client.unsafe(`drop function ${table}_try(), ${table}_add()`);
        }
      });

    it("refuses a grouped SELECT that writes, so running it again cannot write twice", async () => {
      await withWriter(async (client, table, count) => {
        const settled = await Promise.allSettled([
          client.unsafe("select 1 as n").values(),
          client.unsafe(`select ${table}_add() as n`).values(),
        ]);
        expect(settled[0]).toEqual({ status: "fulfilled", value: [[1]] });
        expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "25006" } });
        await expect(count()).resolves.toBe(0);
      });
    });

    it.each([
      ["an SQL error", "select 1 / 0", "22012"],
      ["a lost connection", "select pg_terminate_backend(pg_backend_pid()), pg_sleep(2)", "57P01"],
    ])(
      "keeps a grouped read read only when it runs again alone after %s",
      async (_, first, code) => {
        await withWriter(async (client, table, count) => {
          const settled = await Promise.allSettled([
            client.unsafe(first).values(),
            client
              .unsafe(`select current_setting('transaction_read_only'), ${table}_add()`)
              .values(),
          ]);
          expect(settled[0]).toMatchObject({ status: "rejected", reason: { code } });
          expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "25006" } });
          await expect(count()).resolves.toBe(0);
        });
      },
    );

    it("keeps the first read read only when it runs again after a later read's SQL error", async () => {
      await withWriter(async (client, table, count) => {
        const settled = await Promise.allSettled([
          client.unsafe(`select ${table}_try()`).values(),
          client.unsafe("select 1 / 0").values(),
        ]);
        expect(settled[0]).toEqual({ status: "fulfilled", value: [["on"]] });
        expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "22012" } });
        await expect(count()).resolves.toBe(0);
      });
    });

    it("lets a SELECT that never shared a transaction write, also after a group", async () => {
      await withWriter(async (client, table, count) => {
        await Promise.all([client.unsafe("select 1").values(), client.unsafe("select 2").values()]);
        await expect(client.unsafe(`select ${table}_try()`).values()).resolves.toEqual([["off"]]);
        await expect(count()).resolves.toBe(1);
      });
    });
  });
}
