import { describe, expect, it, vi } from "vitest";
import { createBotClient } from "../src/bot/client";

const SECRET = "wire-secret-never-surface-synthetic-canary";
const URL = "https://bot-staging.internal.example";
const KEY_ID = "web-staging";
const USER_ID = "900000000000009999";
const REQUEST_ID = "r-é-€-✓";

const enc = new TextEncoder();

function twoChunkStream(bytes: Uint8Array, splitAt: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(bytes.subarray(0, splitAt));
        controller.enqueue(bytes.subarray(splitAt));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

describe("multibyte characters split across chunks decode exactly", () => {
  it("every byte-offset split yields the exact request_id", async () => {
    const body = JSON.stringify({
      ok: true,
      result: { outcome: "assigned" },
      request_id: REQUEST_ID,
    });
    const bytes = enc.encode(body);
    for (let splitAt = 1; splitAt < bytes.byteLength; splitAt++) {
      const fetchFn = vi.fn(async () => {
        return new Response(twoChunkStream(bytes, splitAt), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      const client = createBotClient({
        url: URL,
        secret: SECRET,
        keyId: KEY_ID,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const result = await client.assignRole({ userId: USER_ID, roleKey: "rocketleague" });
      expect(result, `split at byte ${splitAt} must still succeed`).toMatchObject({
        ok: true,
        outcome: "assigned",
        requestId: REQUEST_ID,
      });
    }
  });
});
