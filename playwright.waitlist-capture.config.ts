import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  globalTeardown: undefined,
  webServer: undefined,
  testMatch: "admin-waitlist-order.spec.ts",
  outputDir: process.env.WAITLIST_CAPTURE_OUTPUT || base.outputDir,
  grep: /WQ-B03/,
  reporter: "list",
});
