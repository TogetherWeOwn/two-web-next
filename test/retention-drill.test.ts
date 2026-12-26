import { randomBytes, randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { config } from "../ci/retention/config.mjs";
import { target } from "../ci/retention/target.mjs";
import worker from "../ci/retention/worker.mjs";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const head = "a".repeat(40);
const run = "123-1";
const env = {
  GITHUB_REPOSITORY: "TogetherWeOwn/two-web-next",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_ACTIONS: "true",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_SHA: head,
  WORKFLOW_SHA: head,
  CANDIDATE: head,
  REVIEWED_SHA: head,
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
  RETENTION_VERSION: randomUUID(),
  RETENTION_SUBDOMAIN: "retention-ci-test",
  RETENTION_TOKEN: randomBytes(32).toString("hex"),
};

describe("saved edition retention drill admission", () => {
  it("only accepts the reviewed main commit in the dedicated environment", () => {
    expect(target(env, head, false)).toMatchObject({ head, run, local: false });
    expect(() => target(env, "b".repeat(40), false)).toThrow();
    expect(() => target(env, head, true)).toThrow();
    for (const override of [
      { GITHUB_REF: "refs/heads/feature" },
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_REPOSITORY: "other/repo" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { CANDIDATE: head.slice(0, 8) },
      { REVIEWED_SHA: "b".repeat(40) },
      { WORKFLOW_SHA: "b".repeat(40) },
      { GITHUB_SHA: "b".repeat(40) },
      { GITHUB_RUN_ID: "../shared" },
      { DATABASE_URL: "postgres://staging.invalid/shared" },
      { PGHOST: "production.invalid" },
      { RETENTION_SUBDOMAIN: "staging" },
      { RETENTION_URL: "https://shared.invalid" },
      { WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB: "shared" },
    ])
      expect(() => target({ ...env, ...override }, head, false)).toThrow();
  });

  it("does not copy routes, schedules, queues or shared variables from Jobs", () => {
    const cfg = config(run, head, { id: "0".repeat(32) });
    expect(Object.keys(cfg.vars).sort()).toEqual(["EXPIRES", "REVISION", "RUN"]);
    expect(cfg.hyperdrive).toEqual([{ binding: "DB", id: "0".repeat(32) }]);
    for (const key of ["routes", "triggers", "queues", "services", "tail_consumers", "env"])
      expect(cfg).not.toHaveProperty(key);
  });

  it("rejects a shared binding or different revision before opening a database connection", async () => {
    let opened = false;
    const binding = {
      database: "two_web_next_tog12301",
      user: "drill_123_1",
      get connectionString() {
        opened = true;
        throw new Error("unexpected connection");
      },
    };
    const request = new Request("https://test.invalid/on", {
      method: "POST",
      headers: {
        "x-run": run,
        "x-candidate": head,
        "if-match": env.RETENTION_VERSION,
        authorization: `Bearer ${env.RETENTION_TOKEN}`,
      },
    });
    const vars = {
      ...config(run, head, {}).vars,
      TOKEN: env.RETENTION_TOKEN,
      CF_VERSION_METADATA: { id: env.RETENTION_VERSION },
      DB: binding,
    };
    for (const override of [
      { DB: { database: "shared", user: binding.user } },
      { DB: { database: binding.database, user: "shared" } },
      { REVISION: "b".repeat(40) },
      { RUN: "321-1" },
      { TOKEN: "" },
      { EXPIRES: "0" },
      { CF_VERSION_METADATA: { id: randomUUID() } },
    ])
      expect((await worker.fetch(request, { ...vars, ...override }, {})).status).toBe(403);
    expect(opened).toBe(false);
  });
});
