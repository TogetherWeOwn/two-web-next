import { writeFile } from "node:fs/promises";
import { buildFixtureWorker } from "./kit-fixture-worker.ts";
import { build } from "esbuild";
import { resolve } from "node:path";

export async function buildAuditWorker(outfile) {
  const counts = resolve("src/counts.ts");
  const script = await buildFixtureWorker("ci/a11y-worker.ts", undefined, false, [
    {
      name: "isolated-audit-counts",
      setup(build) {
        build.onResolve({ filter: /counts$/ }, ({ path, resolveDir }) => {
          if (resolve(resolveDir, `${path}.ts`) === counts)
            return { path: resolve("ci/a11y-read-models.ts") };
        });
      },
    },
  ]);
  await writeFile(outfile, script);
}

export async function buildAuditRoutes(outfile) {
  return build({
    entryPoints: ["ci/a11y-routes.ts"],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    outfile,
  });
}
