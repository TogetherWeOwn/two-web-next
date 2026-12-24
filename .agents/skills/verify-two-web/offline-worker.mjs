import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { bundleCutoverAdapter } from "../../../ci/kit-cutover-adapter.mjs";
import { unusedPort } from "../../../ci/kit-worker-loopback.mjs";

const directory = "web/.svelte-kit/cloudflare";

/**
 * Drive the built Worker in Chromium at both widths. `respond` answers the Worker's upstream
 * requests from recordings. Any other request, browser error or non-Kit page fails the run,
 * unless `expected` returns true for it. `writes` lists other requests a page may send, as
 * "PUT /path". `drive` can restart the Worker, as a deploy does, with changed settings.
 */
export async function driveOfflineWorker({
  output,
  entry = join(directory, "_worker.js"),
  durableObjects,
  expected = () => false,
  bindings = {},
  posts = [],
  writes = [],
  respond = () => undefined,
  contextOptions = {},
  drive,
}) {
  if (output) await mkdir(output);
  const bundle = await bundleCutoverAdapter(entry);
  const port = await unusedPort();
  const origin = `http://127.0.0.1:${port}`;
  const unexpected = [];
  const report = (problem) => {
    if (!expected(problem)) unexpected.push(problem);
  };
  const settings = {
    host: "127.0.0.1",
    port,
    modules: true,
    script: new TextDecoder().decode(bundle),
    compatibilityDate: "2026-09-29",
    compatibilityFlags: ["nodejs_compat"],
    assets: { directory, binding: "ASSETS", routerConfig: { has_user_worker: true } },
    bindings: { APP_URL: origin, ...bindings },
    durableObjects,
    outboundService(request) {
      const answer = respond(new URL(request.url));
      if (answer) return answer;
      report(`Worker outbound request ${request.url}`);
      throw new Error("Offline verification");
    },
  };
  const worker = new Miniflare(convertV4MiniflareOptions(settings));

  async function capture(page, label) {
    console.log(label, page.url());
    if (!output) return;
    const file = join(output, `${page.viewportSize().width}-${label}`);
    await page.screenshot({ path: `${file}.png`, animations: "disabled" });
    await writeFile(`${file}.yml`, await page.locator("body").ariaSnapshot());
  }

  let browser;
  try {
    assert.equal((await worker.ready).origin, origin);
    console.log(origin, "Worker SHA256", createHash("sha256").update(bundle).digest("hex"));
    browser = await chromium.launch({
      args: [
        "--proxy-server=http://127.0.0.1:9",
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${port}`,
      ],
    });
    const open = async (viewport, options) => {
      const context = await browser.newContext({
        baseURL: origin,
        viewport,
        serviceWorkers: "block",
        ...contextOptions,
        ...options,
      });
      context.setDefaultTimeout(10_000);
      await context.route("**/*", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const allowed =
          ["GET", "HEAD"].includes(request.method()) ||
          (request.method() === "POST" && posts.includes(url.pathname)) ||
          writes.includes(`${request.method()} ${url.pathname}`);
        if (url.origin === origin && allowed) return route.continue();
        report(`Browser ${request.method()} ${request.url()}`);
        return route.abort();
      });
      context.on("requestfailed", (request) => {
        const { errorText } = request.failure();
        // A page may cancel its own request when it navigates.
        if (errorText !== "net::ERR_ABORTED") report(`${errorText} ${request.url()}`);
      });
      context.on("weberror", (error) => report(`Script ${error.error().message}`));
      context.on("response", (response) => {
        if (response.status() >= 400) report(`${response.status()} ${response.url()}`);
        if (!response.request().isNavigationRequest()) return;
        const renderer = response.headers()["x-two-renderer"];
        console.log(viewport.width, response.status(), renderer, response.url());
        if (response.ok() && renderer !== "kit") unexpected.push("Missing Kit renderer");
      });
      return context;
    };
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await drive({
        origin,
        open: (options) => open(viewport, options),
        capture,
        restart: (changes) =>
          worker.setOptions(convertV4MiniflareOptions({ ...settings, ...changes })),
      });
      for (const context of browser.contexts()) await context.close();
      assert.deepEqual(unexpected, []);
      console.log("PASS", viewport.width);
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await worker.dispose();
      await assert.rejects(fetch(origin), "The Worker still listens after cleanup");
    }
  }
}
