import { beforeAll, expect, it, vi } from "vitest";
import { enqueueEventSync } from "../src/events/sync";
import jobsWorker from "../src/jobs-worker";
import * as events from "../src/jobs/events";
import { createJobsFixture } from "./helpers/jobs-db";
import { parseJsonLines } from "./helpers/parse-json-lines";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

async function lateRefusal(fixture, eventKey, saveReason) {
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
  const { pgEventStore } = events;
  vi.spyOn(events, "pgEventStore").mockImplementationOnce((client) => {
    const store = pgEventStore(client);
    if (!saveReason) {
      vi.spyOn(store, "noteTerminalIntent").mockRejectedValueOnce(new Error("write failed"));
    }
    const { failSync } = store;
    vi.spyOn(store, "failSync").mockImplementationOnce((key) => {
      // The worker stops waiting after two seconds, but the transaction can still commit.
      const write = failSync(key);
      vi.advanceTimersByTime(2001);
      return write;
    });
    return store;
  });

  async function deliver(attempts) {
    const message = { body, attempts, ack: vi.fn(), retry: vi.fn() };
    await jobsWorker.queue({ messages: [message] }, env);
    expect(bot).toHaveBeenCalledOnce();
    expect(message.retry).toHaveBeenCalledTimes(attempts === 1 ? 1 : 0);
    expect(message.ack).toHaveBeenCalledTimes(attempts === 1 ? 0 : 1);
    const [history] = await sql`select
      (select count(*)::int from queue_failed_jobs where job_id = ${body.jobId}) as failed,
      (select count(*)::int from queue_jobs where job_id = ${body.jobId}) as live`;
    expect(history.live).toBe(attempts === 1 ? 1 : 0);
    const alerts = parseJsonLines(errors.mock.calls).parsed.filter(
      ({ value }) => value.event === "queue.failing",
    );
    return { failed: history.failed, alerts: alerts.length };
  }

  const timeout = await deliver(1);
  const retry = await deliver(2);
  const replay = await deliver(3);
  return { timeout, retry, replay };
}

let saved;
let unsaved;
beforeAll(async () => {
  const fixture = await createJobsFixture(process.env.DATABASE_URL);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    saved = await lateRefusal(fixture, "saved-reason", true);
    vi.restoreAllMocks();
    unsaved = await lateRefusal(fixture, "unsaved-reason", false);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await fixture.dispose();
  }
});

const settled = { failed: 1, alerts: 1 };

it.skipIf(!process.env.DATABASE_URL)(
  "the first retry reports a saved refusal once without calling the bot again",
  () => {
    const waiting = { failed: 0, alerts: 0 };
    expect(saved.timeout).toEqual(waiting);
    expect(unsaved.timeout).toEqual(waiting);
    expect(saved.retry).toEqual(settled);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug 237322b9: a refusal that commits after timeout leaves one failed job and one alert across redeliveries",
  () => {
    expect({
      replayWithReason: saved.replay,
      retryWithoutReason: unsaved.retry,
      replayWithoutReason: unsaved.replay,
    }).toEqual({
      replayWithReason: settled,
      retryWithoutReason: settled,
      replayWithoutReason: settled,
    });
  },
);
