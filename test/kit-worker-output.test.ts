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
import { pathToFileURL } from "node:url";
import { expect, inject, it, vi } from "vitest";
import { createKitWorkerFacade } from "../src/kit-worker-facade";
import { worker as runtime } from "./helpers/cloudflare-workers";
import { env } from "./helpers/member-data";
import type {} from "./helpers/site-pages-context";

it("keeps the adapter Worker private and publishes the reviewed asset and entry paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "two-web-kit-layout-"));
  try {
    const web = join(root, "web");
    const output = join(web, ".svelte-kit/cloudflare");
    const previous = join(web, ".svelte-kit/cloudflare-tmp");
    const script = join(web, "scripts/copy-public.mjs");
    const deploy = join(web, ".wrangler/deploy/config.json");
    const stockEntry = readFileSync(
      "web/node_modules/@sveltejs/adapter-cloudflare/files/worker.js",
      "utf8",
    )
      .replace("'SERVER'", "'./server.js'")
      .replace("import { env } from 'cloudflare:workers';", "const env = {};")
      .replace("BASE_PATH", '""')
      .replaceAll("APP_PATH", '"_app"')
      .replace("MANIFEST_ASSETS", "new Set()")
      .replace("PRERENDERED", "new Set()")
      .replaceAll("ASSETS_BINDING", "ASSETS");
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
      `export { server } from ${JSON.stringify(inject("kitApp"))};\n`,
    );
    writeFileSync(join(output, "worker/.dev.vars"), "FIXTURE=value\n");
    writeFileSync(join(output, "client/.assetsignore"), "_worker.js\n_headers\n");
    writeFileSync(join(output, "client/_headers"), "/_app/*\n  X-Robots-Tag: noindex\n");
    writeFileSync(join(root, "public/fixture.txt"), "public fixture\n");

    mkdirSync(join(output, "client/_app/immutable"), { recursive: true });
    writeFileSync(join(output, "client/_app/immutable/test.js"), "fixture");
    writeFileSync(join(output, "client/_app/version.json"), "{}");
    execFileSync(process.execPath, [script], { cwd: web });

    const preview = resolve(dirname(deploy), JSON.parse(readFileSync(deploy, "utf8")).configPath);
    const previewConfig = JSON.parse(readFileSync(preview, "utf8"));
    expect(previewConfig).toEqual({
      main: "index.js",
      no_bundle: false,
      assets: { ...stockConfig.assets, directory: "../../cloudflare" },
    });
    expect(resolve(dirname(preview), previewConfig.assets.directory)).toBe(output);
    const previewEntry = join(dirname(preview), previewConfig.main);
    const deployedEntry = join(output, "_worker.js");
    for (const entry of [previewEntry, deployedEntry]) {
      const { default: adapter } = await import(/* @vite-ignore */ pathToFileURL(entry).href);
      const worker = createKitWorkerFacade(adapter);
      for (const method of ["GET", "HEAD"]) {
        const fetch = vi.fn(
          async () =>
            new Response(null, {
              headers: { "cache-control": "immutable", etag: "fixture" },
            }),
        );
        const bindings = { ...env, APP_URL: "http://127.0.0.1", ASSETS: { fetch } };
        const request = (path: string) =>
          runtime.run({ env: bindings }, () =>
            worker.fetch(new Request(bindings.APP_URL + path, { method }), bindings),
          );
        using log = vi.spyOn(console, "log").mockImplementation(() => {});
        for (const path of [
          "/_app/immutable/__route.js",
          "/_app/immutable/old.html__route.js",
          "/_app/immutable/chunks/old/__route.js",
          "/%5Fapp/immutable/chunks/old.html__route.js",
          "/_app%2Fimmutable%2Fchunks/old/__route.js",
          "/_app//immutable/%5F_route.js",
          "/_app/immutable/old.js",
          "/_app//immutable/old.js",
          "/_app//missing.json",
          "/_app/immutable/test.js/",
          "/_app/immutable/%ZZ",
        ]) {
          log.mockClear();
          const response = await request(path);
          expect(response.status, path).toBe(404);
          expect(response.headers.get("cache-control")).toBe("no-store, private");
          const id = response.headers.get("x-request-id");
          expect(id).toBeTruthy();
          const body = await response.text();
          if (method === "HEAD") expect(body).toBe("");
          else {
            expect(body).toContain("We cannot find that page");
            expect(body).toContain('data-testid="error-home"');
          }
          const completions = log.mock.calls
            .map(([line]) => JSON.parse(line))
            .filter((line) => line.event === "http.request");
          expect(completions).toMatchObject([
            { request_id: id, method, status: 404, route: "unmatched" },
          ]);
          expect(fetch).not.toHaveBeenCalled();
        }
        expect((await request("/rules/__route.js")).status).toBe(400);
        expect((await request("/_app/env.js")).status).toBe(200);
        expect(fetch).not.toHaveBeenCalled();
        for (const path of [
          "/_app/immutable/test.js?v=1",
          "/_app/immutable/%74est.js",
          "/_app/version.json",
        ]) {
          const res = await runtime.run({ env: bindings }, () =>
            adapter.fetch(new Request(bindings.APP_URL + path, { method }), bindings),
          );
          expect(res.status).toBe(200);
          expect(res.headers.get("etag")).toBe("fixture");
          expect(res.headers.get("cache-control")).toBe("immutable");
        }
        expect(fetch).toHaveBeenCalledTimes(3);
        for (const canonical of ["/_app/version.json", "/_app/immutable/test.js"]) {
          const alias = canonical.replace("/_app/", "/_app//");
          fetch.mockResolvedValueOnce(
            new Response(null, { status: 307, headers: { location: canonical } }),
          );
          const redirect = await request(alias);
          expect(redirect.status).toBe(307);
          expect(redirect.headers.get("location")).toBe(canonical);
          expect(fetch).toHaveBeenLastCalledWith(
            expect.objectContaining({ url: bindings.APP_URL + alias, method }),
          );
        }
      }
    }
    const expected = stockEntry
      .replace("const env = {};", "import { kitAssets } from './kit-assets.js';\nconst env = {};")
      .replace(
        "pathname === version_file ||\n\t\t\tpathname.startsWith(immutable)",
        String.raw`kitAssets.has(pathname.replace(/\/+/g, "/"))`,
      )
      .replace(
        "return await server.respond(req, {",
        String.raw`const miss = (req.method === "GET" || req.method === "HEAD") && pathname.replace(/\/+/g, "/").startsWith(immutable);
		return await server.respond(miss ? new Request(new URL("/404", req.url), req) : req, {
			platform: miss ? { assetMiss: req } : undefined,`,
      );
    expect(readFileSync(previewEntry, "utf8")).toBe(expected);
    expect(readdirSync(previous)).toEqual(["worker"]);
    expect(readdirSync(output).sort()).toEqual([
      ".assetsignore",
      "_app",
      "_headers",
      "_worker.js",
      "fixture.txt",
    ]);
    expect(readFileSync(join(output, "_worker.js"), "utf8")).toBe(
      expected
        .replace("./server.js", "../cloudflare-tmp/worker/server.js")
        .replace("./kit-assets.js", "../cloudflare-tmp/worker/kit-assets.js"),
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
