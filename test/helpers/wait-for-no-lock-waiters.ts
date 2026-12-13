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
