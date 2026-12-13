import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const sourcePath = (name) =>
  JSON.stringify(fileURLToPath(new URL(`../../src/${name}`, import.meta.url)));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export async function compileKitFacade(adapterSource, { productionCutover = false } = {}) {
  // esbuild does not fully validate regular-expression grammar. Node's syntax
  // check parses the original module without evaluating it or loading imports.
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--check", "--input-type=module"], {
      env: {},
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", reject);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("kit facade compiler: invalid adapter JavaScript"));
    });
    child.stdin.end(adapterSource);
  });

  const parsed = await build({
    stdin: { contents: adapterSource, loader: "js", sourcefile: "adapter.js" },
    bundle: false,
    format: "esm",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const [adapterInput] = Object.values(parsed.metafile.inputs);
  const [adapterOutput] = Object.values(parsed.metafile.outputs);
  // CommonJS entries can acquire a synthetic default during ESM conversion.
  if (adapterInput.format !== "esm" || !adapterOutput.exports.includes("default")) {
    throw new Error("kit facade compiler: adapter must export default");
  }

  const entry = productionCutover
    ? `import jobs from ${sourcePath("jobs-worker.ts")};
import { createPrivacyEntrypoint } from ${sourcePath("privacy-edge-entrypoint.ts")};
const worker = createKitWorkerFacade(adapter);
export const PrivacyEdge = createPrivacyEntrypoint(worker);
export default Object.assign(worker, { queue: jobs.queue, scheduled: jobs.scheduled });`
    : `import { handleLiveRequest } from ${sourcePath("live/socket-route.ts")};
export { LiveGuildHub } from ${sourcePath("live/guild-hub.ts")};
const worker = createKitWorkerFacade(adapter, undefined, handleLiveRequest);
export default worker;`;
  const result = await build({
    stdin: {
      contents: `import adapter from "./kit-adapter.js";
import { createKitWorkerFacade } from ${sourcePath("kit-worker-facade.ts")};
import { createPlannerEntrypoint } from ${sourcePath("timezone-planner-entrypoint.ts")};
${entry}
export const PlannerEdge = createPlannerEntrypoint(worker);
`,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "js",
      sourcefile: "kit-facade-entry.js",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd"],
    alias: Object.fromEntries(builtinModules.map((id) => [id, id.replace(/^(node:)?/, "node:")])),
    external: ["./kit-adapter.js", "cloudflare:*", "node:*"],
    write: false,
    logLevel: "silent",
  });
  const output = result.outputFiles[0].text;
  return { output, adapterSha256: sha256(adapterSource), facadeSha256: sha256(output) };
}
