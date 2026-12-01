import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

it("keeps the adapter Worker private and publishes the reviewed asset and entry paths", () => {
  const root = mkdtempSync(join(tmpdir(), "two-web-kit-layout-"));
  try {
    const web = join(root, "web");
    const output = join(web, ".svelte-kit/cloudflare");
    const previous = join(web, ".svelte-kit/cloudflare-tmp");
    const script = join(web, "scripts/copy-public.mjs");
    const deploy = join(web, ".wrangler/deploy/config.json");
    const stockEntry = "import { server } from './server.js';\nexport default { fetch: server };\n";
    const stockConfig = {
      main: "index.js",
      no_bundle: true,
      rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
      assets: { directory: "../client", binding: "ASSETS", run_worker_first: true },
    };
    for (const dir of ["client", "worker"]) mkdirSync(join(output, dir), { recursive: true });
    mkdirSync(previous);
    writeFileSync(join(previous, "stale.js"), "previous build\n");
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(dirname(deploy), { recursive: true });
    mkdirSync(join(root, "public"));
    copyFileSync("web/scripts/copy-public.mjs", script);
    writeFileSync(
      deploy,
      JSON.stringify({ configPath: "../../.svelte-kit/cloudflare/worker/wrangler.json" }),
    );
    writeFileSync(join(output, "worker/wrangler.json"), JSON.stringify(stockConfig));
    writeFileSync(join(output, "worker/index.js"), stockEntry);
    writeFileSync(
      join(output, "worker/server.js"),
      "export const server = () => new Response();\n",
    );
    writeFileSync(join(output, "worker/.dev.vars"), "FIXTURE=value\n");
    writeFileSync(join(output, "client/.assetsignore"), "_worker.js\n_headers\n");
    writeFileSync(join(output, "client/_headers"), "/_app/*\n  X-Robots-Tag: noindex\n");
    writeFileSync(join(root, "public/fixture.txt"), "public fixture\n");

    execFileSync(process.execPath, [script], { cwd: web });

    const preview = resolve(dirname(deploy), JSON.parse(readFileSync(deploy, "utf8")).configPath);
    const previewConfig = JSON.parse(readFileSync(preview, "utf8"));
    expect(previewConfig).toEqual({
      main: "index.js",
      no_bundle: false,
      assets: { ...stockConfig.assets, directory: "../../cloudflare" },
    });
    expect(resolve(dirname(preview), previewConfig.assets.directory)).toBe(output);
    expect(readFileSync(join(dirname(preview), previewConfig.main), "utf8")).toBe(stockEntry);
    expect(readdirSync(previous)).toEqual(["worker"]);
    expect(readdirSync(output).sort()).toEqual([
      ".assetsignore",
      "_headers",
      "_worker.js",
      "fixture.txt",
    ]);
    expect(readFileSync(join(output, "_worker.js"), "utf8")).toBe(
      stockEntry.replace("./server.js", "../cloudflare-tmp/worker/server.js"),
    );
    expect(readFileSync(join(output, ".assetsignore"), "utf8")).toBe("_worker.js\n_headers\n");
    expect(readFileSync(join(output, "_headers"), "utf8")).toBe(
      "/_app/*\n  X-Robots-Tag: noindex\n",
    );
    expect(readFileSync(join(output, "fixture.txt"), "utf8")).toBe("public fixture\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Deployed configs edge-serve every Kit output file, so an unreviewed one
// (static dir, prerendered HTML, _redirects) fails the build.
it.each(["_redirects", "members/1.html", "_app/page.html"])("refuses unreviewed %s", (extra) => {
  const root = mkdtempSync(join(tmpdir(), "two-web-kit-inventory-"));
  try {
    const web = join(root, "web");
    const output = join(web, ".svelte-kit/cloudflare");
    const configPath = "../../.svelte-kit/cloudflare/worker/wrangler.json";
    const assets = { directory: "../client", binding: "ASSETS", run_worker_first: true };
    const rules = [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }];
    const config = { main: "index.js", no_bundle: true, assets, rules };
    for (const dir of ["client", "worker", "../../.wrangler/deploy", "../../../public"])
      mkdirSync(join(output, dir), { recursive: true });
    mkdirSync(join(web, "scripts"));
    copyFileSync("web/scripts/copy-public.mjs", join(web, "scripts/copy-public.mjs"));
    writeFileSync(join(web, ".wrangler/deploy/config.json"), JSON.stringify({ configPath }));
    writeFileSync(join(output, "worker/wrangler.json"), JSON.stringify(config));
    writeFileSync(join(output, "worker/index.js"), "import { server } from './server.js';\n");
    writeFileSync(join(output, "worker/server.js"), "export const server = 1;\n");
    writeFileSync(join(output, "client/.assetsignore"), "_worker.js\n_headers\n");
    mkdirSync(dirname(join(output, "client", extra)), { recursive: true });
    writeFileSync(join(output, "client", extra), "unreviewed\n");
    const run = () =>
      execFileSync(process.execPath, ["scripts/copy-public.mjs"], { cwd: web, stdio: "pipe" });
    expect(run).toThrow(/unreviewed edge asset in the Kit output/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
