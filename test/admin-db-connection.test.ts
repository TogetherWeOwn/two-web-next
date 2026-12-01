import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFor } from "../src/admin/db";
import { sessionStoreFor } from "../src/admin/guard";
import { PER_REQUEST_STATEMENT_TIMEOUT_LOCAL } from "../src/db/connection";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";

const { makeSql, makeDb } = vi.hoisted(() => ({ makeSql: vi.fn(), makeDb: vi.fn() }));
vi.mock("postgres", () => ({ default: makeSql }));
vi.mock("drizzle-orm/postgres-js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm/postgres-js")>()),
  drizzle: makeDb,
}));

// A reserved connection whose queries are lazy text and whose batch records
// the whole pipeline, like postgres.js.
const sent: string[][] = [];
const lazy = (text: string) =>
  Object.assign(text, {
    then: (resolve: (value: unknown) => void) => {
      sent.push([text]);
      resolve([]);
    },
  });
const reserved = Object.assign((strings: TemplateStringsArray) => strings.join("?"), {
  unsafe: (query: string) => lazy(query),
  batch: async (queries: string[]) => {
    sent.push(queries.map(String));
    return queries.map(() => []);
  },
  release: vi.fn(),
});
const bounded = (statement: string) => [
  ["begin"],
  [PER_REQUEST_STATEMENT_TIMEOUT_LOCAL, statement, "commit"],
];
const rawUnsafe = vi.fn();
const rawBegin = vi.fn();
const rawReserve = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  sent.length = 0;
  rawReserve.mockResolvedValue(reserved);
  makeSql.mockReturnValue({
    client: true,
    unsafe: rawUnsafe,
    begin: rawBegin,
    reserve: rawReserve,
  });
  makeDb.mockReturnValue({ db: true });
});

describe("dbFor connection wiring", () => {
  it("keeps injected DBs ahead of runtime configuration", async () => {
    const execute = vi.fn().mockResolvedValue([{ injected: true }]);
    const injected = { marker: "injected", execute } as unknown as Db;
    const wrapped = await dbFor({
      env: {
        ADMIN_DB: injected,
        DB: { connectionString: "postgres://hyperdrive.test/db" },
      } as unknown as Env,
    });
    expect(wrapped).toMatchObject({ marker: "injected" });
    expect(await wrapped!.execute("select 1" as never)).toEqual([{ injected: true }]);
    expect(execute).toHaveBeenCalledExactlyOnceWith("select 1");
    expect(makeSql).not.toHaveBeenCalled();
    expect(makeDb).not.toHaveBeenCalled();
  });

  it("builds the route DB from Hyperdrive when the explicit URL is absent", async () => {
    expect(
      await dbFor({ env: { DB: { connectionString: "postgres://hyperdrive.test/db" } } as Env }),
    ).toEqual({ db: true });
    expect(makeSql).toHaveBeenCalledExactlyOnceWith("postgres://hyperdrive.test/db", {
      max: 1,
      idle_timeout: 10,
      connect_timeout: 10,
      prepare: false,
      fetch_types: false,
    });
    // The bound lives in short transactions, not the client options: drizzle
    // receives the same client with unsafe/begin wrapped to install SET LOCAL,
    // and a top-level statement goes out as one bound batch.
    expect(makeDb).toHaveBeenCalledWith(expect.objectContaining({ client: true }), {
      schema: expect.any(Object),
    });
    const passed = makeDb.mock.calls[0]![0] as {
      unsafe: (...args: unknown[]) => Promise<unknown>;
      begin: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
    };
    expect(passed.unsafe).not.toBe(rawUnsafe);
    expect(passed.begin).not.toBe(rawBegin);
    await passed.unsafe("SELECT 1");
    expect(rawReserve).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(bounded("SELECT 1"));
    expect(reserved.release).toHaveBeenCalledTimes(1);
    expect(rawUnsafe).not.toHaveBeenCalled();
  });

  it("returns null without either source", async () => {
    expect(await dbFor({ env: {} as Env })).toBeNull();
    expect(makeSql).not.toHaveBeenCalled();
  });

  it("does not retry a failed explicit connection with the binding", async () => {
    const refused = new Error("connection refused");
    makeSql.mockImplementation(() => {
      throw refused;
    });
    await expect(
      dbFor({
        env: {
          DATABASE_URL: "postgres://explicit.test/db",
          DB: { connectionString: "postgres://hyperdrive.test/db" },
        } as Env,
      }),
    ).rejects.toBe(refused);
    expect(makeSql).toHaveBeenCalledTimes(1);
    expect(makeSql.mock.calls[0]?.[0]).toBe("postgres://explicit.test/db");
    expect(makeDb).not.toHaveBeenCalled();
  });
});

describe("admin session store wiring", () => {
  it("bounds the mirror client's statements like the site builder", async () => {
    // sessionStoreFor mirrors storeForEnv's construction, including the
    // per-request statement bound: every statement runs in a short
    // transaction starting with SET LOCAL statement_timeout.
    const client = Object.assign(async () => [], { unsafe: rawUnsafe, reserve: rawReserve });
    makeSql.mockReturnValueOnce(client);
    const store = await sessionStoreFor({
      env: { DB: { connectionString: "postgres://hyperdrive.test/db" } } as Env,
    });
    expect(store).not.toBeNull();
    expect(makeSql).toHaveBeenCalledExactlyOnceWith("postgres://hyperdrive.test/db", {
      max: 1,
      idle_timeout: 10,
      connect_timeout: 10,
      prepare: false,
      fetch_types: false,
    });
    await expect(store!.statusHash("nope")).resolves.toBeNull();
    expect(sent).toHaveLength(2);
    expect(sent).toEqual(bounded(String(sent[1]![1])));
    expect(rawUnsafe).not.toHaveBeenCalled();
  });
});
