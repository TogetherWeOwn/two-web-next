import { describe, expect, it } from "vitest";
import { waitForNoLockWaiters } from "./wait-for-no-lock-waiters";

describe("waitForNoLockWaiters", () => {
  it("retries a nonzero count until zero", async () => {
    const scripted = [2, 1, 0];
    let reads = 0;
    const result = await waitForNoLockWaiters(async () => scripted[reads++]!, {
      timeoutMs: 800,
      intervalMs: 5,
    });
    expect(result).toBe(true);
    expect(reads).toBe(3);
  });

  it("returns false when the count never reaches zero", async () => {
    let reads = 0;
    const result = await waitForNoLockWaiters(
      async () => {
        reads += 1;
        return 1;
      },
      { timeoutMs: 30, intervalMs: 5 },
    );
    expect(result).toBe(false);
    expect(reads).toBeGreaterThan(1);
  });
});
