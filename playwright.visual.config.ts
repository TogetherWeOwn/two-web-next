import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  globalTeardown: undefined,
  testDir: "./e2e/visual",
  testMatch: "**/*.visual.ts",
  testIgnore: [],
  outputDir: "test-results-visual",
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-visual" }]],
  updateSnapshots: "missing",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  expect: {
    toHaveScreenshot: {
      maxDiffPixels: 300,
      animations: "disabled",
      caret: "hide",
      scale: "css",
    },
  },
});
