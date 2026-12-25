import { defineConfig, devices } from "@playwright/test";
import { requireGithubRunner } from "./e2e/ci-only.mjs";
import base from "./playwright.config";
import kitPerfBudget from "./ci/budgets/kit/startup.json" with { type: "json" };

requireGithubRunner();

const kitOrigin =
  process.env.KIT_WORKER_ORIGIN ?? `http://127.0.0.1:${process.env.KIT_WORKER_PORT ?? "8788"}`;
const kitUrl = new URL(kitOrigin);
if (
  kitUrl.origin !== kitOrigin ||
  kitUrl.protocol !== "http:" ||
  kitUrl.hostname !== "127.0.0.1" ||
  !kitUrl.port
) {
  // An omitted port in Chromium's bypass rule matches every port, not just 80.
  throw new Error("Kit parity requires an exact local fixture origin with a non-default port");
}

// The JSON report feeds ci/check-kit-parity.mjs, which fails loud when
// nothing passed (Playwright exits 0 on all-skipped).
export default defineConfig({
  ...base,
  globalTeardown: undefined,
  use: {
    ...base.use,
    launchOptions: {
      args: [
        "--proxy-server=http://127.0.0.1:9",
        `--proxy-bypass-list=<-loopback>;https://localhost:8787;${kitOrigin}`,
      ],
    },
  },
  testDir: "./e2e/kit-parity",
  testMatch: "**/*.spec.ts",
  testIgnore: [],
  outputDir: "test-results-kit-parity",
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report-kit-parity" }],
    ["json", { outputFile: "test-results/kit-parity-journeys.json" }],
  ],
  updateSnapshots: "missing",
  snapshotPathTemplate: "{testDir}/../visual/__screenshots-kit__/{arg}{ext}",
  expect: {
    toHaveScreenshot: {
      maxDiffPixels: 300,
      animations: "disabled",
      caret: "hide",
      scale: "css",
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command:
        "npx wrangler dev --config e2e/wrangler.jsonc --local --local-protocol https --ip localhost --port 8787" +
        (process.env.KIT_ROUTE_FEEDS === "false" ? " --var KIT_ROUTE_FEEDS:false" : "") +
        (process.env.KIT_ROUTE_EVENT_JSON === "false" ? " --var KIT_ROUTE_EVENT_JSON:false" : ""),
      url: "https://localhost:8787/up",
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 90_000,
      env: { WRANGLER_SEND_METRICS: "false" },
    },
    {
      command: "node ci/kit-worker-dev.mjs",
      url: `${kitOrigin}/favicon.ico`,
      reuseExistingServer: false,
      timeout: kitPerfBudget.startup.maxMs,
      env: {
        WRANGLER_SEND_METRICS: "false",
        KIT_PARITY_FIXTURE_ADMIN_DASHBOARD: "true",
        KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE: "true",
      },
    },
  ],
});
