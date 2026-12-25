import type { Sql } from "../../src/sessions";

/** ROSTER_STORE for sign-in tests about returning members: every user already has an account. */
export const knownRoster = (async () => [{ id: "known" }]) as unknown as Sql;

/** The given roster store, answering the sign-in account lookup as for a returning member. */
export function withKnownAccount(sql: Sql): Sql {
  const isLookup = (strings: unknown) =>
    Array.isArray(strings) && String(strings[0]).startsWith("SELECT id FROM users");
  return new Proxy(sql, {
    apply: (target, self, args) =>
      isLookup(args[0]) ? Promise.resolve([{ id: "known" }]) : Reflect.apply(target, self, args),
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== "begin" || typeof value !== "function") return value;
      return (run: (tx: Sql) => unknown) =>
        Reflect.apply(value, target, [(tx: Sql) => run(withKnownAccount(tx))]);
    },
  });
}
