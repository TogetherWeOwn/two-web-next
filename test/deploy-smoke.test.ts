import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// Tie the hermetic action mirror to the immutable production ref. A pin change
// needs verified upstream hashes so local tests cannot cover stale code.
const gradualPromoteHashesByRef: Record<
  string,
  { helper: string; manifest: string; gate: string; prePromotion?: string }
> = {
  "89c290be20c0044efaf6916f28341c76e75fff06": {
    helper: "8f87a83d79cc24dacdb5a7247eb1ad67afa0dde71ce3d210980927fe681a320a",
    manifest: "3ec491a337a484c5cdcb25695c6d0d9c48576a76a13c94453bd5ff98aa59b13a",
    gate: "973d48bd7a0ee0c130a4842e4bd2441451791d1483abdef37fcd7a0895766914",
  },
  "8059ac2b121b63443db656b1e10e927b8af8133c": {
    helper: "8f87a83d79cc24dacdb5a7247eb1ad67afa0dde71ce3d210980927fe681a320a",
    manifest: "e2f34a41d902be69371342c1fbc37f6cabf07ddc697fe60c3ebf4278cd2ae92a",
    gate: "629091bf134d50211759bca63b7b6fe7c812187c2858c9b369be237514d7b7bf",
    prePromotion: "9d61c85f02c461fdd002a6c09ea2a0da6fe220f8ca6f27d7357b7b1413074bce",
  },
  "649943c1ed8a1af8f8760e075f3923237dd72e50": {
    helper: "8f87a83d79cc24dacdb5a7247eb1ad67afa0dde71ce3d210980927fe681a320a",
    manifest: "e2f34a41d902be69371342c1fbc37f6cabf07ddc697fe60c3ebf4278cd2ae92a",
    gate: "629091bf134d50211759bca63b7b6fe7c812187c2858c9b369be237514d7b7bf",
    prePromotion: "9d61c85f02c461fdd002a6c09ea2a0da6fe220f8ca6f27d7357b7b1413074bce",
  },
  d427f7212f478ea3823a605edb394b0722e152b5: {
    helper: "8f87a83d79cc24dacdb5a7247eb1ad67afa0dde71ce3d210980927fe681a320a",
    manifest: "a3ba59bdb2cd2a533a42e7b88df3e51feb6d757769c25f3a1b1b75ee450ec1b6",
    gate: "973d48bd7a0ee0c130a4842e4bd2441451791d1483abdef37fcd7a0895766914",
  },
};

function actionManifestSha256(content: string) {
  const executableContent = content
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line) && line.trim() !== "")
    .join("\n");
  return createHash("sha256").update(executableContent).digest("hex");
}

// Execute the staging workflow's actual JSON-contract shell block with a fake
// checker and sleep. The checker itself has loopback-fixture coverage in
// test/json-smoke.test.mjs.
type JsonSmokeLedger = {
  summary: { total: number; passed: number; failed: number; skipped: number };
  checks: { check: string; status: string; reason?: string }[];
} | null;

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
