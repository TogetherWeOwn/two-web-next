import assert from "node:assert/strict";
import { STAGING_ORIGIN } from "../../ci/operator-constants.mjs";
import { captureAllocationSoak } from "../../ci/staging-soak-receipt.mjs";
import { preRollback, rollback, trustedReads } from "./staging-soak-http.mjs";
import fixture from "./staging-soak-receipt.json" with { type: "json" };

// Served from 10:01:00.123456; E2E 10:02-10:09, so the floor is 10:39:00. `rollback` replaces it at 10:41:00.123456.
export const { sha, workerVersion, deployedAt, floorAt } = fixture.receipt;
export const e2e = {
  runId: preRollback.id,
  startedAt: preRollback.run_started_at,
  completedAt: preRollback.updated_at,
};
const graphUrl = "https://api.cloudflare.com/client/v4/graphql";
const versionPath = `/workers/scripts/two-web-next/versions/${workerVersion}`;
export const afterFloor = Date.parse("2026-01-01T11:00:00Z");
export const rollbackMs = "2026-01-01T10:41:00.123Z";
export const analyticsRow = (requests = 250, errors = 2) => ({
  dimensions: { scriptVersion: workerVersion },
  sum: { requests, errors },
});
export const graph = (...rows) => ({
  errors: null,
  data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } },
});

export function capture({
  deployments,
  nowMs = Date.parse(floorAt),
  analytics = graph(analyticsRow()),
  analyticsStatus = 200,
  versionTag = sha,
  uploads = { [rollback.versions[0].version_id]: "2026-01-01T10:40:00.000Z" },
}) {
  const urls = [];
  const queries = [];
  const inner = trustedReads(
    {
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === graphUrl) {
          queries.push(JSON.parse(init.body).variables);
          return Response.json(analytics, { status: analyticsStatus });
        }
        if (url === `${STAGING_ORIGIN}/version`) return Response.json({ sha, deployedAt });
        assert.equal(url, `${STAGING_ORIGIN}/up`);
        return Response.json(
          { revision: { commit: sha, version_id: workerVersion } },
          { headers: { "x-two-origin": "two-web-next", "cache-control": "no-store" } },
        );
      },
    },
    {
      deployments: () => deployments,
      run: preRollback,
      uploads,
    },
  );
  const result = captureAllocationSoak(
    { sha, e2e },
    {
      accountId: "c".repeat(32),
      token: "synthetic-analytics-token",
      now: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(input);
        urls.push(url.origin === STAGING_ORIGIN ? url.href : url.pathname);
        if (url.pathname.endsWith(versionPath) && versionTag !== sha) {
          return Response.json({
            success: true,
            result: {
              id: workerVersion,
              annotations: { "workers/tag": versionTag },
              metadata: { created_on: deployedAt },
            },
          });
        }
        return inner(input, init);
      },
    },
  );
  return { result, urls, queries };
}

export const servingReads = (urls) => urls.filter((url) => url.startsWith(STAGING_ORIGIN));
