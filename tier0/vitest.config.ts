import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export default defineConfig({
  root: repoRoot,
  resolve: {
    alias: { "cloudflare:workers": resolve(repoRoot, "test/helpers/cloudflare-workers.ts") },
  },
  test: {
    include: ["tier0/**/*.test.ts"],
    exclude: [...configDefaults.exclude],
    fileParallelism: false,
    globalSetup: [
      "./test/global-test-db-guard.ts",
      "./test/global-site-pages.ts",
      "./test/global-kit-app.ts",
    ],
    setupFiles: ["./test/setup-discord-events-cache.ts", "./test/setup-site-pages.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
