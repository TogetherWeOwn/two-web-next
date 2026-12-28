import { expect, it, vi } from "vitest";
import { enqueueEventSync } from "../src/events/sync";
import jobsWorker from "../src/jobs-worker";
import { createJobsFixture } from "./helpers/jobs-db";
import { parseJsonLines } from "./helpers/parse-json-lines";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

it.skipIf(!process.env.DATABASE_URL)(
  "a settled sync refusal alerts even when the failure history write is blocked",
  async () => {
    const fixture = await createJobsFixture(process.env.DATABASE_URL);
    try {
      const eventKey = "locked-history";
      const sql = fixture.client;
      await sql`insert into events (event_key, title, starts_at, ends_at, location, status)
        values (${eventKey}, 'Game night', now() + interval '1 day',
          now() + interval '2 days', 'Discord', 'published')`;
      const url = new URL(process.env.DATABASE_URL);
      url.searchParams.set("search_path", fixture.schemaName);
      const send = vi.fn(async () => {});
      const env = {
        DATABASE_URL: url.href,
        SYNC_EVENT_QUEUE: { send },
        BOT_ENDPOINT_URL: "https://bot.example.test",
        BOT_KEY_ID: "fixture",
        BOT_SHARED_SECRET: "fixture-secret",
      };
      await enqueueEventSync(env, eventKey, "published");
      expect(send).toHaveBeenCalledOnce();
      const [[body]] = send.mock.calls;
      const bot = vi.fn(async () =>
        Response.json(
          {
            ok: false,
            request_id: "r1",
            error: { code: "action_not_allowed", message: "Refused", retryable: false },
          },
          { status: 403 },
        ),
      );
      vi.stubGlobal("fetch", bot);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
      await sql.begin(async (tx) => {
        await tx`lock table queue_failed_jobs in share mode`;
        await jobsWorker.queue({ messages: [message] }, env);
      });
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
      expect(bot).toHaveBeenCalledOnce();
      const [attempt] = await sql`select state, terminal_reason from event_sync_attempts
        where idempotency_key = ${body.idempotencyKey}`;
      expect(attempt.state).toBe("failed");
      expect(attempt.terminal_reason).toContain("action_not_allowed");
      expect(
        await sql`select job_id from queue_failed_jobs where job_id = ${body.jobId}`,
      ).toHaveLength(0);
      expect(await sql`select job_id from queue_jobs where job_id = ${body.jobId}`).toHaveLength(1);
      const alerts = parseJsonLines(errors.mock.calls).parsed.filter(
        ({ value }) => value.event === "queue.failing",
      );
      expect(alerts).toHaveLength(1);
      expect(alerts[0].value.exception).toBe(attempt.terminal_reason);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await fixture.dispose();
    }
  },
);
