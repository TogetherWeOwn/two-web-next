import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { expect, test } from "vitest";

const release = fileURLToPath(new URL("../tools/optloop/", import.meta.url));
const homepage = "https://togetherweown.com/";
const routes = JSON.parse(readFileSync(join(release, "catalog-routes.json"), "utf8"));

test("preflights, installs and rolls back a collector release without changing the homepage", () => {
  const root = mkdtempSync(join(tmpdir(), "optloop-release-"));
  try {
    const packageDir = join(root, "package");
    const collector = join(root, "bin", "t3-optloop");
    const config = join(root, "progress", "optloop", "config.json");
    const baseline = { products: { "two-web-next": { endpoints: [homepage] } } };
    const source = 'print("original")\npass\npass\nprint("shared alert")\n';
    const alreadyLive = source.replace("original", "catalog probes");
    const patched = alreadyLive.replace("shared alert", "separate alerts");
    mkdirSync(packageDir);
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "progress", "optloop"), { recursive: true });
    copyFileSync(join(release, "deploy.py"), join(packageDir, "deploy.py"));
    copyFileSync(join(release, "catalog-routes.json"), join(packageDir, "catalog-routes.json"));
    writeFileSync(
      join(packageDir, "catalog-probes.patch"),
      '--- a/bin/t3-optloop\n+++ b/bin/t3-optloop\n@@ -1,2 +1,2 @@\n-print("original")\n+print("catalog probes")\n pass\n',
    );
    writeFileSync(
      join(packageDir, "catalog-alert-attribution.patch"),
      '--- a/bin/t3-optloop\n+++ b/bin/t3-optloop\n@@ -3,2 +3,2 @@\n pass\n-print("shared alert")\n+print("separate alerts")\n',
    );
    writeFileSync(collector, source, { mode: 0o755 });
    writeFileSync(config, JSON.stringify(baseline));

    function run(operation: string) {
      return spawnSync(
        "python3",
        [
          "-I",
          join(packageDir, "deploy.py"),
          operation,
          "--root",
          root,
          "--lock-file",
          join(root, "run.lock"),
        ],
        { encoding: "utf8" },
      );
    }

    const preflight = run("check");
    expect(preflight.status, preflight.stderr).toBe(0);
    expect(preflight.stdout).toContain("Would update");
    expect(readFileSync(collector, "utf8")).toBe(source);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(baseline);

    const install = run("apply");
    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout).toContain("Updated 2 optloop files");
    expect(readFileSync(collector, "utf8")).toBe(patched);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
      products: { "two-web-next": { endpoints: [homepage], routeProbes: routes } },
    });
    expect(run("apply").stdout).toContain("Updated 0 optloop files");

    const rollback = run("rollback");
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(readFileSync(collector, "utf8")).toBe(source);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(baseline);

    writeFileSync(collector, alreadyLive);
    const updateLive = run("apply");
    expect(updateLive.status, updateLive.stderr).toBe(0);
    expect(readFileSync(collector, "utf8")).toBe(patched);
    expect(run("rollback").status).toBe(0);

    const drift = 'print("changed elsewhere")\n';
    writeFileSync(collector, drift);
    const refused = run("apply");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("collector patch does not match installed source");
    expect(readFileSync(collector, "utf8")).toBe(drift);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(baseline);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
