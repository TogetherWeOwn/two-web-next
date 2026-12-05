// Compare the actual game-detail component with its Git baseline in fresh browsers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "playwright";
import { catalogPayloads } from "../test/fixtures/catalog.ts";
import { createKitSsrRenderer } from "../test/helpers/kit-ssr-render.ts";
import { readFixtureAsset } from "./kit-offline-browser.mjs";

const [base, output] = process.argv.slice(2);
if (!base || !output)
  throw new Error("usage: node --import tsx ci/measure-kit-game-media.mjs <base> <output>");
const component = "web/src/routes/games/[slug]/+page.svelte";
const gameUrl = "https://www.igdb.com/games/cyberpunk-2077";
const origin = "http://kit-fixture.test";
const path = "/games/cyberpunk-2077";
const [game] = catalogPayloads;
// First four screenshots and first three artworks from the public game detail.
const media = (rows) => rows.map(([image_id, width, height]) => ({ image_id, width, height }));
const screenshots = media([
  ["vnv5cd9kvonsjvazpotx", 3840, 2160],
  ["quphnww1axg2mmsvxfux", 3840, 2160],
  ["scxw04", 3834, 1278],
  ["scxw02", 5000, 2455],
]);
const artworks = media([
  ["ig0frvvkkz4jx7cyqt3f", 1920, 1080],
  ["j3edunidfkbuivcingaw", 1920, 1080],
  ["pgrmxtckblxm3pfdu5hu", 1920, 1080],
]);
const rows = [...screenshots, ...artworks];
const fixture = {
  ...game.expected,
  name: "Cyberpunk 2077",
  slug: "cyberpunk-2077",
  canonical: origin + path,
  search: { title: "Cyberpunk 2077", description: "Game-detail measurement fixture" },
  jsonLd: "{}",
  coverUrl: null,
  igdbUrl: gameUrl,
  details: { ...game.expected.details, screenshots, artworks },
};

await mkdir(output, { recursive: true });
const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("@tailwindcss/node");
const shared = await compile(await readFile("web/src/app.css", "utf8"), {
  base: join(process.cwd(), "web/src"),
  onDependency: () => undefined,
});
const css = `${shared.build(["bg-lobby-surface", "font-sans", "text-lobby-ink"])}\n${await readFile("web/src/lib/site-header.css", "utf8")}`;

const assets = new Map();
await Promise.all(
  rows.flatMap(({ image_id: id }) =>
    ["t_logo_med", "t_screenshot_med"].flatMap((size) =>
      ["jpg", "avif"].map(async (ext) => {
        const suffix = `/${size}/${id}.${ext}`;
        const contentType = ext === "jpg" ? "image/jpeg" : "image/avif";
        const response = await fetch(`https://images.igdb.com/igdb/image/upload${suffix}`, {
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(response.status, 200, suffix);
        assert.equal(response.headers.get("content-type"), contentType, suffix);
        assets.set(`/igdb-images${suffix}`, {
          contentType,
          body: Buffer.from(await response.arrayBuffer()),
        });
      }),
    ),
  ),
);

const baseline = execFileSync("git", ["rev-parse", `${base}^{commit}`], {
  encoding: "utf8",
}).trim();
const source = execFileSync("git", ["show", `${baseline}:${component}`], { encoding: "utf8" });
const report = { baseline, browser: "", runs: [], assets: {} };
for (const [url, { body }] of [...assets].sort()) {
  report.assets[url] = {
    bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
}
const browser = await chromium.launch();
report.browser = browser.version();
try {
  for (const [version, options] of [
    ["before", { source }],
    ["after", {}],
  ]) {
    const renderer = await createKitSsrRenderer(component, { ...options, css: "injected" });
    try {
      const html = `<!doctype html><html lang="en">${renderer.renderPage(fixture).replace("<head>", '<head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/__app.css">')}</html>`;
      for (const [device, width, height, dpr] of [
        ["mobile", 390, 844, 2],
        ["desktop", 1280, 800, 1],
      ]) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: dpr,
          javaScriptEnabled: false,
          serviceWorkers: "block",
        });
        const imageGate = Promise.withResolvers();
        const unexpected = [];
        try {
          await context.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin === origin) {
              if (url.pathname === path)
                return route.fulfill({ contentType: "text/html", body: html });
              if (url.pathname === "/__app.css")
                return route.fulfill({ contentType: "text/css", body: css });
              const image = assets.get(url.pathname);
              if (image) {
                await imageGate.promise;
                return route.fulfill(image);
              }
              const asset = await readFixtureAsset("public", url.pathname);
              if (asset) return route.fulfill(asset);
            }
            unexpected.push(url.href);
            return route.abort();
          });
          const page = await context.newPage();
          await page.goto(origin + path, { waitUntil: "domcontentloaded" });
          await page.evaluate(() => document.fonts.ready);
          const section = page.getByRole("region", { name: "Media", exact: true });
          const images = section.locator("img");
          assert.equal(await images.count(), rows.length);
          const boxes = () =>
            images.evaluateAll((elements) =>
              elements.map((image) => {
                const { x, y, width, height } = image.getBoundingClientRect();
                return { x, y: y + window.scrollY, width, height };
              }),
            );
          const reserved = await boxes();
          imageGate.resolve();
          for (const image of await images.all()) {
            await image.scrollIntoViewIfNeeded();
            await image.evaluate((element) => element.decode());
          }
          const loaded = await boxes();
          const maxResize = Math.max(
            ...loaded.map((box, i) => Math.abs(box.height - reserved[i].height)),
          );
          if (version === "after")
            assert.deepEqual(loaded, reserved, "thumbnail boxes changed during load");

          for (const [index, { image_id }] of rows.entries()) {
            const name =
              index < screenshots.length
                ? `screenshot ${index + 1}`
                : `artwork ${index + 1 - screenshots.length}`;
            const link = section.getByRole("link", { name: `Cyberpunk 2077 ${name}`, exact: true });
            assert.equal(await link.getAttribute("href"), `/igdb-images/t_1080p/${image_id}.jpg`);
          }
          assert.equal(
            await page.getByRole("link", { name: "Game data by IGDB.com" }).getAttribute("href"),
            "https://www.igdb.com",
          );
          assert.equal(
            await page.getByRole("link", { name: "View on IGDB.com" }).getAttribute("href"),
            gameUrl,
          );

          const metrics = await page.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .filter(({ name }) => new URL(name).pathname.startsWith("/igdb-images/"))
              .map(({ name, encodedBodySize, transferSize }) => ({
                path: new URL(name).pathname,
                encodedBodySize,
                transferSize,
              })),
          );
          assert.equal(metrics.length, rows.length, JSON.stringify(metrics));
          assert.deepEqual(unexpected, []);
          const bytes = metrics.reduce((total, entry) => total + entry.encodedBodySize, 0);
          assert.ok(bytes > 0);
          report.runs.push({
            version,
            device,
            width,
            height,
            dpr,
            bytes,
            maxResize,
            boxes: loaded,
            requests: metrics,
          });

          const captureHeadings = device === "mobile" ? ["Media", "Artwork"] : ["Media"];
          for (const heading of captureHeadings) {
            await section
              .getByRole("heading", { name: heading, exact: true })
              .evaluate((element) => {
                element.scrollIntoView();
                const header = document.querySelector(".site-header");
                const sticky =
                  header && ["fixed", "sticky"].includes(getComputedStyle(header).position);
                window.scrollBy(0, -(sticky ? header.getBoundingClientRect().height + 12 : 12));
              });
            const suffix = heading === "Artwork" ? "-artwork" : "";
            await page.screenshot({
              path: join(output, `${version}-${device}${suffix}.jpg`),
              quality: 80,
              scale: "css",
            });
          }
          const [first, second] = await section.getByRole("link").all();
          await first.focus();
          await page.keyboard.press("Tab");
          assert.ok(
            await second.evaluate(
              (link) => link === document.activeElement && link.matches(":focus-visible"),
            ),
          );
        } finally {
          imageGate.resolve();
          await context.close();
        }
      }
    } finally {
      renderer.cleanup();
    }
  }
} finally {
  await browser.close();
}
await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
for (const after of report.runs.filter(({ version }) => version === "after")) {
  const before = report.runs.find(
    ({ version, device }) => version === "before" && device === after.device,
  );
  console.log(
    `${after.device}: ${before.bytes} → ${after.bytes} thumbnail body bytes; max height change ${before.maxResize} → ${after.maxResize} CSS px`,
  );
  assert.ok(after.bytes < before.bytes, `${after.device} did not transfer fewer thumbnail bytes`);
}
