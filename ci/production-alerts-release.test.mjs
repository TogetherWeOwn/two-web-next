import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertAlertsTarget } from "./production-alerts-release.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const config = readWranglerConfig(readFileSync("tail/wrangler.jsonc", "utf8"));

test("the release admits only a route-free Alerts Worker with retained logs and no tracing", () => {
  assert.doesNotThrow(() => assertAlertsTarget(config));
  for (const change of [
    { name: config.name },
    { routes: [{ pattern: "togetherweown.com", custom_domain: true }] },
    { workers_dev: true },
    { vars: config.vars },
    { triggers: { crons: [] } },
    { migrations: [...config.env.production.migrations, { tag: "v2" }] },
    { observability: { ...config.env.production.observability, traces: { enabled: true } } },
  ]) {
    assert.throws(
      () =>
        assertAlertsTarget({
          ...config,
          env: { production: { ...config.env.production, ...change } },
        }),
      /route-free production Alerts Worker/,
    );
  }
});
