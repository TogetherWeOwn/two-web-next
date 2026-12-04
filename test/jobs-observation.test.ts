import { afterEach, expect, it, vi } from "vitest";
import { observeJobsHandler } from "../src/jobs/observation";

afterEach(() => vi.restoreAllMocks());

it("records one allowlisted span for a resolved Jobs handler", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const work = vi.fn(async () => {});
  const tag = "0123456789abcdef0123456789abcdef01234567";

  await expect(observeJobsHandler("scheduled", { tag }, work)).resolves.toBeUndefined();

  expect(work).toHaveBeenCalledOnce();
  expect(info).toHaveBeenCalledOnce();
  const span = JSON.parse(info.mock.calls[0]![0]);
  expect(span).toEqual({
    event: "jobs.span",
    trigger: "scheduled",
    duration_ms: expect.any(Number),
    outcome: "resolved",
    build_sha: tag,
    release: tag,
  });
  expect(span.duration_ms).toBeGreaterThanOrEqual(0);
});

it("keeps the original rejection and excludes error data from its span", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const failure = new Error("https://discord.com/api/v10/channels/synthetic-id/messages");

  await expect(
    observeJobsHandler("queue", { tag: "invalid" }, () => Promise.reject(failure)),
  ).rejects.toBe(failure);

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
