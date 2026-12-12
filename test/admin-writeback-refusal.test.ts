import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { dispatchWriteBack } from "../src/admin/writeback";

const env = { APP_URL: "https://next.example.test" } as Env;
const KEY = "evt-test-refusal-001";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("admin write-back refusal dispatch (dispatch seam, no DB)", () => {
  it("dispatches mirrored statuses and suppresses a refused draft", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await dispatchWriteBack(env, { eventKey: KEY, status: "published" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("SYNC_EVENT_QUEUE");

    warn.mockClear();
    await dispatchWriteBack(env, { eventKey: KEY, status: "cancelled" });
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockClear();
    await dispatchWriteBack(env, { eventKey: KEY, status: "draft" });
    expect(warn).not.toHaveBeenCalled();
  });
});
