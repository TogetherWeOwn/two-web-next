import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";

it("uses the current Kit build and adapter output for About edge qualification", () => {
  const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
  const about = runbook.split("## About edge cache\n")[1]!.split("\n## ")[0];
  const { scripts } = JSON.parse(
    readFileSync(new URL("../web/package.json", import.meta.url), "utf8"),
  );
  const kitConfig = readFileSync(new URL("../web/wrangler.staging.jsonc", import.meta.url), "utf8");
  const worker = kitConfig.match(/"main": "([^"]+)"/)?.[1];
  const assets = kitConfig.match(/"directory": "([^"]+)"/)?.[1];

  expect(scripts.build).toContain("vite build");
  expect(worker).toBeDefined();
  expect(assets).toBeDefined();
  expect(about).toContain("`npm --prefix web run build`");
  expect(about).toContain(`\`web/${worker}\``);
  expect(about).toContain(`\`web/${assets}/\``);
  expect(about).not.toContain("about_edge_build");
});
