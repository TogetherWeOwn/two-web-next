import { afterEach, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import jobsWorker from "../src/jobs-worker";
import { PRUNE_CRON } from "../src/jobs/constants";
import { observeJobsHandler } from "../src/jobs/observation";
import { handleQueue, handleScheduled } from "../src/jobs/worker";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("../src/jobs/worker", () => ({
  handleQueue: vi.fn(async () => {}),
  handleScheduled: vi.fn(async () => {}),
}));

afterEach(() => vi.restoreAllMocks());

it("records one timed, allowlisted span from the exported scheduled handler", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const tag = "0123456789abcdef0123456789abcdef01234567";
  const env = { CF_VERSION_METADATA: { tag } } as JobsEnv;
  const controller = { cron: PRUNE_CRON, scheduledTime: 0, noRetry() {} };
  const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.mocked(handleScheduled).mockImplementationOnce(async () => {
    now += 12.34;
  });

  await expect(jobsWorker.scheduled(controller, env, ctx)).resolves.toBeUndefined();

  expect(handleScheduled).toHaveBeenCalledExactlyOnceWith(controller, env);
  expect(ctx.waitUntil).toHaveBeenCalled();
  expect(info).toHaveBeenCalledOnce();
  const span = JSON.parse(info.mock.calls[0]![0]);
  expect(span).toEqual({
    event: "jobs.span",
    trigger: "scheduled",
    duration_ms: 12.34,
    outcome: "resolved",
    build_sha: tag,
    release: tag,
  });
});

it("records a span from the exported queue handler and preserves the original rejection", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const failure = new Error("https://discord.com/api/v10/channels/synthetic-id/messages");
  const env = { CF_VERSION_METADATA: { tag: "invalid" } } as JobsEnv;
  const batch: MessageBatch<unknown> = {
    queue: "fixture",
    messages: [],
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  };
  const ctx = {} as ExecutionContext;
  vi.mocked(handleQueue).mockRejectedValueOnce(failure);

  await expect(jobsWorker.queue(batch, env, ctx)).rejects.toBe(failure);

  expect(handleQueue).toHaveBeenCalledExactlyOnceWith(batch, env, ctx);
  expect(info).toHaveBeenCalledOnce();
  expect(JSON.parse(info.mock.calls[0]![0])).toEqual({
    event: "jobs.span",
    trigger: "queue",
    duration_ms: expect.any(Number),
    outcome: "rejected",
    build_sha: null,
    release: null,
  });
});

it("preserves handler settlement when the span sink throws", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {
    throw new Error("synthetic log failure");
  });
  const failure = new Error("synthetic handler failure");

  await expect(observeJobsHandler("scheduled", null, async () => {})).resolves.toBeUndefined();
  await expect(observeJobsHandler("queue", null, () => Promise.reject(failure))).rejects.toBe(
    failure,
  );
});
