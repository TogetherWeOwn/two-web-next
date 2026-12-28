import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";

const expectedRows = [
  "| status.togetherweown.com | **healthy** | 50 | — |",
  "| webmail.two.gg | **insufficient** | 0 | — |",
];

// Adapt runWorkflow from rum-collection-health.test.ts, which is local to that suite.
function runWorkflow(errors) {
  const dir = mkdtempSync(join(tmpdir(), "rum-workflow-"));
  const summaryPath = join(dir, "summary.md");
  const preload = `
    const groups = { apex: [], status: [{ count: 50 }], webmail: [] };
    globalThis.fetch = async (url, { body }) => {
      const { site } = JSON.parse(body).variables;
      return Response.json({
        errors: ${JSON.stringify(errors)},
        data: { viewer: { accounts: [{ rumWebVitalsEventsAdaptiveGroups: groups[site] }] } },
      });
    };
  `;
  try {
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        "ci/rum-check.mjs",
        "--require-collection",
        "--report-host-collection",
      ],
      {
        cwd: new URL("../", import.meta.url),
        env: {
          CF_ANALYTICS_READ_TOKEN: "synthetic-token",
          CF_RUM_ACCOUNT_ID: "synthetic-account",
          CF_RUM_SITE_TAG: "apex",
          CF_RUM_STATUS_SITE_TAG: "status",
          CF_RUM_WEBMAIL_SITE_TAG: "webmail",
          GITHUB_STEP_SUMMARY: summaryPath,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    if (run.error) throw run.error;
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toContain("Collection health: **insufficient** (required)");
    expect(readFileSync(summaryPath, "utf8")).toBe(run.stdout);
    const rows = run.stdout.match(/^\| (?:status\.togetherweown\.com|webmail\.two\.gg) \|.*$/gm);
    expect(rows).toHaveLength(2);
    return rows.sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let controlRows;
let nullErrorRows;

beforeAll(() => {
  controlRows = runWorkflow([]);
  nullErrorRows = runWorkflow(null);
});

it("reports both host counts when Cloudflare returns an empty errors array", () => {
  expect(controlRows).toEqual(expectedRows);
});

it("bug 2ec2a119: reports both host counts when Cloudflare returns errors: null", () => {
  expect(nullErrorRows).toEqual(expectedRows);
});
