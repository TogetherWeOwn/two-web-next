import type { Sql } from "../../src/sessions";

type Tag = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;

export function withThrottleTx(double: Sql): Sql {
  const wrapped = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    (strings[0] ?? "").includes("pg_advisory_xact_lock")
      ? Promise.resolve([])
      : (double as unknown as Tag)(strings, ...values)) as unknown as Sql & {
    begin: (run: (tx: Sql) => Promise<unknown>) => Promise<unknown>;
  };
  (wrapped as { unsafe?: unknown }).unsafe =
    (double as { unsafe?: unknown }).unsafe ?? (async () => []);
  wrapped.begin = (run) => run(wrapped);
  return wrapped;
}
