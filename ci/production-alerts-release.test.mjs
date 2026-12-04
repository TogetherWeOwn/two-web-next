import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { current, older, prior, wranglerFixture } from "./fixtures/alerts-release.mjs";
import { assertAlertsTarget, updateAlerts } from "./production-alerts-release.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

test("the release admits a route-free Alerts Worker with logging and no automatic tracing", () => {
  const config = readWranglerConfig(readFileSync("tail/wrangler.jsonc", "utf8"));
  assert.doesNotThrow(() => assertAlertsTarget(config));
  for (const change of [
    { routes: ["example.invalid/*"] },
    { triggers: {} },
    { migrations: [] },
    { name: config.name },
    { observability: { enabled: true, traces: { enabled: true } } },
  ]) {
    const production = { ...config.env.production, ...change };
    assert.throws(() => assertAlertsTarget({ ...config, env: { production } }), /route-free/);
  }
});

test("Alerts mutation verifies the serving pin, pager, candidate tag and previous rollback version", () => {
  for (const [fixture, pins, error, calls] of [
    [{}, { expected: prior }, /pointer is stale/, []],
    [{ pager: false }, {}, /pager binding missing/, []],
    [{ next: current }, {}, /readback did not match/, ["deploy"]],
    [{ tag: "other" }, {}, /readback did not match/, ["deploy"]],
    [{}, {}, null, ["deploy"]],
    [{}, { target: older }, /previous serving version/, []],
    [{}, { target: current }, /pins must differ/, []],
    [{ pager: false }, { target: prior }, /pager binding missing/, []],
    [{ restored: current }, { target: prior }, /rollback readback failed/, ["rollback"]],
    [{}, { target: prior }, null, ["rollback"]],
    [{ live: prior }, { target: prior }, null, []],
  ]) {
    const { run, calls: observed } = wranglerFixture(fixture);
    const mutate = () =>
      updateAlerts({ tag: "candidate", expected: current, ...pins }, run, () => {});
    if (error) assert.throws(mutate, error);
    else assert.doesNotThrow(mutate);
    assert.deepEqual(observed, calls);
  }
});
