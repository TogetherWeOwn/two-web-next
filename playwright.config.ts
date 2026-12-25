import { defineConfig, devices } from "@playwright/test";
import { requireGithubRunner } from "./e2e/ci-only.mjs";

requireGithubRunner();

export default defineConfig({
  globalTeardown: "./e2e/local-global-teardown.ts",
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  testIgnore: "**/{staging,watch,explore,kit-parity}/**",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 30_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "https://localhost:8787",
    ignoreHTTPSErrors: true,
    serviceWorkers: "block",
    // Browser routing doesn't re-intercept server-side redirect hops. A dead
    // proxy is intended to confine browser URL traffic to the fixture origin.
    launchOptions: {
      args: [
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>;https://localhost:8787",
      ],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command:
      "npm --prefix web run build && npx wrangler dev --config e2e/wrangler.jsonc --local --local-protocol https --ip localhost --port 8787",
    url: "https://localhost:8787/up",
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 90_000,
    env: { WRANGLER_SEND_METRICS: "false" },
  },
});
