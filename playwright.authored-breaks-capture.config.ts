import { defineConfig } from "@playwright/test";
import kitParity from "./playwright.kit-parity.config";

export default defineConfig({
  ...kitParity,
  testDir: "./e2e",
  testMatch: "**/authored-line-breaks.capture.ts",
  testIgnore: [],
  outputDir: "test-results-authored-breaks",
  reporter: "list",
  updateSnapshots: "none",
});
