import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  globalTeardown: undefined,
  testMatch: "**/featured-home.capture.ts",
});
