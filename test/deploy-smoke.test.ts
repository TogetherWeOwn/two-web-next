import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("staging readiness smoke docs contract (offline)", () => {
  it("states the strict staging posture in the runbook deploy section without liveness-only language", () => {
    const runbook = readFileSync("docs/runbook.md", "utf8");
    const at = runbook.indexOf("The final staging smoke runs");
    expect(at).toBeGreaterThan(-1);
    const section = runbook.slice(
      at,
      runbook.indexOf("An explicitly authorized manual deployment"),
    );
    expect(section).toContain(
      "node bin/smoke.mjs https://next.togetherweown.com --fail-on-ready-wait-critical",
    );
    expect(section).toContain("`db:ok`");
    expect(section).toContain("`pending_migrations:0`");
    expect(section).toContain("`ready_wait_severity`");
    expect(section).toContain("fails the deploy");
    expect(section).toContain("Queue `degraded` passes");
    expect(section).not.toContain("public-route liveness only");
    expect(section).not.toMatch(/not DB\/schema readiness/);
    expect(section).not.toMatch(/`unknown` is allowed/);
    // Staging strict versus flag-less production posture in the same passage.
    expect(section).toContain("node bin/smoke.mjs https://togetherweown.com --allow-indexable");
    expect(section).toContain("without the strict flag");
    expect(section).toContain("only warns");
  });

  it("separates /up 200 behavior from the staging smoke verdict in the readiness section", () => {
    const runbook = readFileSync("docs/runbook.md", "utf8");
    const at = runbook.indexOf("The staging deploy smoke requires");
    expect(at).toBeGreaterThan(-1);
    const section = runbook.slice(at, runbook.indexOf("requires a recorded, authorized staging"));
    expect(section).toContain("--fail-on-ready-wait-critical");
    expect(section).toContain("fails closed on a literal `unknown`");
    expect(section).toContain("`critical` `ready_wait_severity`");
    expect(section).toContain("only warns on `critical`");
    const flat = section.replace(/\s+/g, " ");
    expect(flat).toContain("still returns 200 from `/up` itself");
    expect(flat).not.toContain("queue-only `unknown` does not");
  });
});
