#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { bundleCutoverAdapter } from "../../../ci/kit-cutover-adapter.mjs";
import { unusedPort } from "../../../ci/kit-worker-loopback.mjs";

const [output] = process.argv.slice(2);
const doctor = output === "--doctor";
assert.ok(output && process.argv.length === 3, "Usage: pick-game.mjs --doctor | NEW_DIRECTORY");
if (!doctor) await mkdir(output);

const directory = "web/.svelte-kit/cloudflare";
const bundle = await bundleCutoverAdapter(join(directory, "_worker.js"));
const port = await unusedPort();
const origin = `http://127.0.0.1:${port}`;
const unexpected = [];
const worker = new Miniflare(
  convertV4MiniflareOptions({
    host: "127.0.0.1",
    port,
    modules: true,
    script: new TextDecoder().decode(bundle),
    compatibilityDate: "2026-09-29",
    compatibilityFlags: ["nodejs_compat"],
    assets: { directory, binding: "ASSETS", routerConfig: { has_user_worker: true } },
    bindings: { APP_URL: origin },
    outboundService() {
      unexpected.push("Worker outbound request");
      throw new Error("Offline verification");
    },
  }),
);

async function capture(page, label) {
  const file = join(output, `${page.viewportSize().width}-${label}`);
  await page.screenshot({ path: `${file}.png`, animations: "disabled" });
  await writeFile(`${file}.yml`, await page.locator("body").ariaSnapshot());
  console.log(label, page.url());
}

async function pick(page) {
  const size = page.getByLabel("Group size");
  const submit = page.getByRole("button", { name: "Pick a game" });
  await size.selectOption("8");
  await submit.click();
  await expect(page.getByRole("heading", { name: "No matching game" })).toBeVisible();
  await capture(page, "eight-players");

  await page.goto("/faq");
  await page.getByRole("link", { name: "Crossplay checker" }).click();
  await page.getByRole("link", { name: "Open the Game Picker" }).click();
  await size.selectOption("3");
  await capture(page, "three-players");
  await submit.press("Enter");
  await expect(page.getByRole("heading", { name: "Fortnite" })).toBeVisible();
  await page.getByRole("link", { name: "Pick another game" }).click();
  await expect(page.getByRole("heading", { name: "Helldivers 2" })).toBeVisible();
  const shared = page.url();
  assert.equal(new URL(shared).searchParams.get("game"), "helldivers-2");
  const recipient = await page.context().newPage();
  await recipient.goto(shared);
  await expect(recipient.getByRole("heading", { name: "Helldivers 2" })).toBeVisible();
  await expect(recipient.getByLabel("Group size")).toHaveValue("3");
  await expect(recipient.getByRole("radio", { name: /Crossplay/ })).toBeChecked();
  await capture(recipient, "shared-pick");
}

let browser;
try {
  assert.equal((await worker.ready).origin, origin);
  console.log(origin, "Worker SHA256", createHash("sha256").update(bundle).digest("hex"));
  browser = await chromium.launch({
    args: ["--proxy-server=http://127.0.0.1:9", `--proxy-bypass-list=<-loopback>;${origin}`],
  });
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ]) {
    const context = await browser.newContext({
      baseURL: origin,
      viewport: { width, height },
      javaScriptEnabled: false,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const request = route.request();
      if (new URL(request.url()).origin === origin && request.method() === "GET")
        return route.continue();
      unexpected.push("Non-local or non-GET browser request");
      return route.abort();
    });
    context.on("requestfailed", () => unexpected.push("Browser request failed"));
    context.on("response", (response) => {
      if (response.status() >= 400) unexpected.push(response.status());
      if (response.request().isNavigationRequest()) {
        console.log(width, response.status(), response.headers()["x-two-renderer"], response.url());
        if (response.ok() && response.headers()["x-two-renderer"] !== "kit")
          unexpected.push("Missing Kit renderer");
      }
    });
    const page = await context.newPage();
    const response = await page.goto("/tools/game-picker");
    assert.equal(response.status(), 200);
    await expect(page.getByRole("heading", { name: "Game Picker" })).toBeVisible();
    await expect(page.getByLabel("Group size")).toHaveValue("4");
    assert.deepEqual(unexpected, []);
    if (!doctor) await pick(page);
    assert.equal((await context.cookies()).length, 0);
    await context.close();
    assert.deepEqual(unexpected, []);
    console.log("PASS", width, doctor ? "doctor" : "Game Picker");
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await worker.dispose();
  }
}
