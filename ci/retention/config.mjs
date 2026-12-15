import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWranglerConfig } from "../wrangler-config.mjs";

export function config(run, revision, binding) {
  assert.match(run, /^[1-9]\d{0,15}-[1-9]\d{0,4}$/);
  assert.match(revision, /^[a-f0-9]{40}$/);
  const jobs = readWranglerConfig(readFileSync("wrangler.jobs.jsonc", "utf8"));
  assert.equal(jobs.main, "src/jobs-worker.ts");
  assert(jobs.triggers.crons.includes("0 0 * * *"));
  return {
    name: `retention-${run}`,
    main: resolve("ci/retention/worker.mjs"),
    compatibility_date: jobs.compatibility_date,
    compatibility_flags: jobs.compatibility_flags,
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    version_metadata: { binding: "CF_VERSION_METADATA" },
    vars: { RUN: run, REVISION: revision, EXPIRES: String(Date.now() + 30 * 60_000) },
    hyperdrive: [{ binding: "DB", ...binding }],
  };
}

if (import.meta.main) {
  const { RETENTION_HYPERDRIVE: id, REVIEWED_SHA, DRILL_RUN } = process.env;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  assert(
    git("rev-parse", "origin/main") === REVIEWED_SHA &&
      git("rev-parse", "HEAD") === REVIEWED_SHA &&
      !git("status", "--porcelain"),
  );
  assert(/^[a-f0-9]{32}$/.test(id));
  for (const path of [
    "wrangler.jobs.jsonc",
    "web/wrangler.staging.jsonc",
    "web/wrangler.production.jsonc",
    "wrangler.jsonc",
  ])
    assert(!readFileSync(path, "utf8").includes(id));
  process.stdout.write(JSON.stringify(config(DRILL_RUN, REVIEWED_SHA, { id })));
}
