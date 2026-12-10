import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("staging readiness smoke docs contract (offline)", () => {
  it("states the flag-less production smoke in the runbook deploy section", () => {
    const runbook = readFileSync("docs/runbook.md", "utf8");
    const at = runbook.indexOf("Check the apex the same");
    expect(at).toBeGreaterThan(-1);
    const section = runbook.slice(at, runbook.indexOf("**Bad deploy.**"));
    expect(section).toContain("node bin/smoke.mjs https://togetherweown.com --allow-indexable");
    expect(section).not.toContain("--fail-on-ready-wait-critical");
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
