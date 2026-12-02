// Round-trip budget for one web-throttle check against real Postgres: the
// admission transaction and the prune transaction each take two round trips
// (BEGIN, then one pipelined batch with COMMIT). A change that sends another
// statement on its own, or binds a parameter the driver must Describe first,
// fails here. Registered inside the Postgres-gated suite in
// test/web-throttle-lock-busy.test.ts, which owns the disposable schema.
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkJoinThrottle } from "../../src/join/service";
import type { Sql } from "../../src/sessions";
import { testDatabaseUrl } from "./member-data-db";

export function webThrottleRoundTrips(raw: string, schemaName: string) {
  describe("web-throttle round trips", () => {
    let client: postgres.Sql;
    let roundTrips = 0;
    let untypedArgs = 0;

    // Every statement sent on its own is one round trip; a batch is one in total.
    const counted = (): Sql => {
      const reserve = async () => {
        const connection = await client.reserve();
        const send = <T extends (...args: never[]) => unknown>(fn: T) =>
          ((...args: Parameters<T>) => {
            roundTrips++;
            return fn(...args);
          }) as T;
        const tag = send(connection as unknown as (...args: never[]) => unknown);
        return Object.assign(tag, {
          unsafe: send(connection.unsafe.bind(connection)),
          batch: (parts: unknown[]) => {
            // postgres.js (prepare: false) sends a statement without waiting
            // for a Describe reply only when every parameter is typed or a
            // finite number; anything else would add a hidden round trip.
            for (const part of parts as { args?: unknown[] }[]) {
              for (const arg of part.args ?? []) {
                const typed = typeof (arg as { type?: unknown })?.type === "number";
                if (!typed && !(typeof arg === "number" && Number.isFinite(arg))) untypedArgs++;
              }
            }
            roundTrips -= parts.length - 1;
            return connection.batch(parts as never);
          },
          // Builds a parameter, not a query: forwarded uncounted.
          typed: connection.typed,
          release: () => connection.release(),
        });
      };
      return Object.assign(() => Promise.reject(new Error("unpipelined statement")), {
        unsafe: () => Promise.reject(new Error("unpipelined statement")),
        reserve,
      }) as unknown as Sql;
    };

    beforeAll(async () => {
      const url = testDatabaseUrl(raw);
      const options = { port: 5432, connect_timeout: 5, password: () => url.password };
      client = postgres(url.href, {
        ...options,
        max: 1,
        // Production driver options (src/db/connection.ts databaseOptions).
        prepare: false,
        fetch_types: false,
        onnotice: () => {},
        connection: { search_path: schemaName },
      });
    });

    afterAll(async () => {
      await client?.end({ timeout: 1 });
    });

    it("admits, charges and refuses in four round trips per check", async () => {
      const sql = counted();
      await client`INSERT INTO web_throttle_hits (bucket, at) VALUES ('old', now() - interval '1 hour')`;
      for (const expected of [{ limited: false }, { limited: false }]) {
        roundTrips = 0;
        expect(await checkJoinThrottle(sql, "rtt:client", 2)).toEqual(expected);
        expect(roundTrips).toBe(4);
      }
      roundTrips = 0;
      expect(await checkJoinThrottle(sql, "rtt:client", 2)).toMatchObject({ limited: true });
      expect(roundTrips).toBe(4);
      const [counts] = await client<{ hits: number; stale: number }[]>`
      SELECT count(*) FILTER (WHERE bucket = 'rtt:client')::int AS hits,
        count(*) FILTER (WHERE bucket = 'old')::int AS stale
      FROM web_throttle_hits`;
      // The refusal charged nothing, and the prune removed the expired hit.
      expect(counts).toEqual({ hits: 2, stale: 0 });
      expect(untypedArgs).toBe(0);
      // A budget beyond int4 and bigint still compares instead of erroring open.
      expect(await checkJoinThrottle(sql, "rtt:large-budget", 1e20)).toEqual({
        limited: false,
      });
      // It was charged, so the statement ran rather than failing open.
      const [large] = await client<{ n: number }[]>`
        SELECT count(*)::int AS n FROM web_throttle_hits WHERE bucket = 'rtt:large-budget'`;
      expect(large?.n).toBe(1);
    });
  });
}
