import type postgres from "postgres";

export async function waitForNoLockWaiters(
  readCount: () => Promise<number>,
  options: { timeoutMs: number; intervalMs?: number } = { timeoutMs: 800 },
): Promise<boolean> {
  const timeoutMs = options.timeoutMs;
  const intervalMs = options.intervalMs ?? 20;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if ((await readCount()) === 0) return true;
    if (performance.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Other suites can lock a table with the same name in another schema.
export function waitForNoBlockedQueries(tx: postgres.TransactionSql, table: string) {
  return waitForNoLockWaiters(async () => {
    const [row] = await tx`
      select count(*)::int as waiting from pg_locks
      where relation = ${table}::regclass and not granted
        and pg_backend_pid() = any(pg_blocking_pids(pid))
    `;
    return row!.waiting;
  });
}
