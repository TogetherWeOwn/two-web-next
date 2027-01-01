import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";

const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
const about = runbook.split("## About edge cache\n")[1]!.split("\n## ")[0]!;
const aboutText = about.replace(/\s+/g, " ");

function kitBuildPaths(config: string) {
  const { main, assets } = readWranglerConfig(config);
  return { worker: main, assets: assets?.directory };
}

it("uses the current Kit build and adapter output for About edge qualification", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../web/package.json", import.meta.url), "utf8"),
  );
  const kitConfig = readFileSync(new URL("../web/wrangler.staging.jsonc", import.meta.url), "utf8");
  const { worker, assets } = kitBuildPaths(kitConfig);

  expect(scripts.build).toContain("vite build");
  expect(worker).toBeDefined();
  expect(assets).toBeDefined();
  expect(about).toContain("`npm --prefix web run build`");
  expect(about).toContain(`\`web/${worker}\``);
  expect(about).toContain(`\`web/${assets}/\``);
  expect(about).not.toContain("about_edge_build");
});

it("requires a unique acceptance key shared by both Workers", () => {
  expect(aboutText).toMatch(/unique `<key>` for each acceptance run/);
  expect(aboutText).toMatch(/same key in both Worker names/);
  expect(about).toContain("`ts-two-web-next-<key>-kit`");
  expect(about).toContain("`ts-two-web-next-<key>-edge`");
});

it("requires separate worktrees or serialization through deployment", () => {
  expect(aboutText).toMatch(/separate worktree for each concurrent run/);
  expect(aboutText).toMatch(
    /or serialize runs sharing a checkout from the start of the build through both Worker deployments/,
  );
});

it.each([
  ["compact", '{"main":"worker.js","assets":{"directory":"output"}}'],
  [
    "multiline with comments and trailing commas",
    `{
      // "main": "ignored.js"
      "main" :
        "worker.js",
      "other": { "directory": "ignored" },
      "assets": {
        /* "directory": "ignored" */
        "directory":\t"output",
      },
    }`,
  ],
])("reads Kit build paths from %s JSONC", (_, config) => {
  expect(kitBuildPaths(config)).toEqual({ worker: "worker.js", assets: "output" });
});
