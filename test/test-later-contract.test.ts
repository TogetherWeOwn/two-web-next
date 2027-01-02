import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("400-days-ahead test gate (#3861)", () => {
  it("parses ci/test-later.sh cleanly and emits actionable guidance on failure", () => {
    const syntax = spawnSync("bash", ["-n", "ci/test-later.sh"], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);

    const dir = mkdtempSync(join(tmpdir(), "test-later-"));
    try {
      const log = join(dir, "run.log");
      writeFileSync(log, "FAIL test/sample.test.ts > breaks in 400 days\n");

      const ok = spawnSync("bash", ["ci/test-later.sh", "report", log, "0"], { encoding: "utf8" });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("FAIL test/sample.test.ts");
      expect(ok.stderr).toBe("");

      const failed = spawnSync("bash", ["ci/test-later.sh", "report", log, "1"], {
        encoding: "utf8",
      });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("FAIL test/sample.test.ts");
      expect(failed.stderr).toContain("400 days from now");
      expect(failed.stderr).toContain("vi.useFakeTimers");
      expect(failed.stderr).toContain("Date.now()");

      const timedOut = spawnSync("bash", ["ci/test-later.sh", "report", log, "124"], {
        encoding: "utf8",
      });
      expect(timedOut.status).toBe(124);
      expect(timedOut.stderr).toContain("timed out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes test/security-txt.test.ts on purpose while keeping CI read-only and secret-free", () => {
    const script = readFileSync("ci/test-later.sh", "utf8");
    expect(script).toContain('"test/security-txt.test.ts"');
    expect(script).not.toContain("base commit $base unavailable; skipping");

    const missingBase = spawnSync("bash", ["ci/test-later.sh", "list", "nonexistent-ref-3861"], {
      encoding: "utf8",
    });
    expect(missingBase.status).not.toBe(0);

    for (const badShard of [
      ["HEAD", "0", "3"],
      ["HEAD", "4", "3"],
      ["HEAD", "1"],
      ["HEAD", "abc", "3"],
      ["HEAD", "9223372036854775808", "3"],
      ["HEAD", "", ""],
      ["HEAD", "1", "3", "extra"],
    ]) {
      const invalid = spawnSync("bash", ["ci/test-later.sh", "list", ...badShard], {
        encoding: "utf8",
      });
      expect(invalid.status, badShard.join(" ")).toBe(2);
    }

    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow).toMatch(/^\s*test_later:/m);
    expect(workflow).toContain("name: Test 400 days ahead");
    expect(workflow.indexOf('safe.directory "$GITHUB_WORKSPACE"')).toBeLessThan(
      workflow.indexOf("ci/test-later.sh list HEAD^1"),
    );
    expect(workflow).toContain("test-later-clock-before");
    expect(workflow).toContain("nsenter -t 1 -m -u -i -n -p -- date -s '-400 days'");
    expect(workflow).toContain("steps.restore.outcome == 'success'");
    const testLaterBlock = workflow.slice(workflow.indexOf("  test_later:\n"));
    expect(testLaterBlock).toContain("persist-credentials: false");
    expect(testLaterBlock).toContain("shard: [1, 2, 3, 4, 5, 6]");
    expect(testLaterBlock).toContain("timeout-minutes: 25");
    expect(script).toContain("timeout --signal=TERM --kill-after=30s");
    expect(testLaterBlock).not.toMatch(/\bsecrets\s*[.[]/i);
    expect(workflow).toContain('test_later: ["test"]');
  });
});
