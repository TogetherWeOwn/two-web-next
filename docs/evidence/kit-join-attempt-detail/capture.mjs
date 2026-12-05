import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const route = "web/src/routes/admin/join-attempts/[id]/+page.svelte";
const origin = "http://join-attempt.test";
const list = "/admin/join-attempts";
const requireWeb = createRequire(join(root, "web/package.json"));
const { compile: svelte } = requireWeb("svelte/compiler");
const { compile: tailwind } = requireWeb("@tailwindcss/node");
const baseline = process.argv[2];
assert.match(baseline ?? "", /^[0-9a-f]{40}$/, "Supply the full baseline commit SHA");

const populated = {
  id: 9007199254740991,
  outcome: "denied",
  source: "join",
  createdAt: "2026-10-01T12:34:56.789Z",
  requestId: `synthetic-request-${"0123456789abcdef".repeat(6)} & <em>trace</em>`,
  discordId: "100000000000000201",
};
const missing = { ...populated, id: 7, source: null, requestId: null, discordId: null };

const read = (file) => readFileSync(join(root, file), "utf8");
const app = read("web/src/app.html");
const shared = await tailwind(read("web/src/app.css"), {
  base: join(root, "web/src"),
  onDependency() {},
});

async function renderer(revision) {
  let pageStyles = "";
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { render } from "svelte/server";
        import Page from ${JSON.stringify(`./${route}`)};
        export const renderAttempt = view => render(Page, { props: { data: { view } } });
      `,
      resolveDir: root,
    },
    absWorkingDir: root,
    tsconfigRaw: { compilerOptions: {} },
    alias: { "#lib": join(root, "web/src/lib") },
    nodePaths: [join(root, "web/node_modules")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "attempt-detail-ssr",
        setup(plugin) {
          plugin.onLoad({ filter: /\.svelte$/ }, ({ path }) => {
            const isDetail = relative(root, path) === route;
            const source =
              revision && isDetail
                ? execFileSync("git", ["show", `${revision}:${route}`], {
                    cwd: root,
                    encoding: "utf8",
                  })
                : readFileSync(path, "utf8");
            const { js, css, warnings } = svelte(source, { filename: path, generate: "server" });
            assert.deepEqual(warnings, []);
            if (isDetail) pageStyles = css?.code ?? "";
            return { contents: js.code, loader: "js", resolveDir: dirname(path) };
          });
        },
      },
    ],
  });
  const { renderAttempt } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  );
  const css = `${shared.build([])}\n${read("web/src/lib/site-header.css")}\n${pageStyles}`;
  return (view) => {
    const { head, body } = renderAttempt(view);
    return app
      .replace("%sveltekit.head%", () => `<style>${css}</style>${head}`)
      .replace("%sveltekit.body%", () => body);
  };
}

const browser = await chromium.launch();
try {
  for (const [phase, render] of [
    ["before", await renderer(baseline)],
    ["after", await renderer()],
  ]) {
    for (const [width, height] of [
      [1280, 800],
      [390, 844],
    ]) {
      for (const [state, view] of [
        ["populated", populated],
        ["missing", missing],
      ]) {
        if (phase === "before" && state === "missing") continue;
        const page = await browser.newPage({ viewport: { width, height } });
        const path = `${list}/${view.id}`;
        await page.route("**/*", (request) => {
          const url = new URL(request.request().url());
          assert.equal(url.origin, origin);
          if (url.pathname === path) {
            return request.fulfill({
              contentType: "text/html",
              headers: { "content-security-policy": "script-src 'none'" },
              body: render(view),
            });
          }
          if (url.pathname === list) return request.fulfill({ status: 204 });
          if (["/styles.css", "/admin-rsvp-review.css"].includes(url.pathname)) {
            return request.fulfill({
              contentType: "text/css",
              body: read(`public${url.pathname}`),
            });
          }
          return request.abort();
        });
        await page.goto(`${origin}${path}`);
        const screenshot = (name) =>
          page.screenshot({ path: join(import.meta.dirname, `${phase}-${width}-${name}.png`) });
        await screenshot(state);

        if (phase === "after") {
          const detail = page.getByRole("region", { name: `Join attempt ${view.id}` });
          assert.deepEqual(await detail.locator("dd").allTextContents(), [
            view.outcome,
            view.source ?? "—",
            view.createdAt,
            view.requestId ?? "—",
            view.discordId ?? "—",
          ]);
          assert.equal(await detail.locator("time").getAttribute("datetime"), view.createdAt);
          assert.equal(await detail.locator("em, form, button, input").count(), 0);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          if (state === "populated" && width === 390) {
            assert.ok(
              await detail
                .locator("dd")
                .nth(3)
                .evaluate((value) => {
                  const range = document.createRange();
                  range.selectNodeContents(value);
                  const lines = [...range.getClientRects()];
                  return (
                    lines.length > 1 &&
                    lines.every((line) => line.right <= value.getBoundingClientRect().right)
                  );
                }),
            );
          }
          await page.evaluate(axe.source);
          const { violations, incomplete } = await page.evaluate(async () => {
            const { violations, incomplete } = await globalThis.axe.run("main", {
              runOnly: ["color-contrast"],
            });
            return { violations, incomplete };
          });
          assert.deepEqual(violations, []);
          assert.deepEqual(incomplete, []);

          if (state === "populated") {
            const back = detail.getByRole("link", { name: "Back to join attempts" });
            await page.keyboard.press("Tab");
            await page.keyboard.press("Enter");
            await page.keyboard.press("Tab");
            assert.ok(
              await back.evaluate((link) => {
                const outline = getComputedStyle(link);
                return (
                  link.matches(":focus-visible") &&
                  outline.outlineStyle === "solid" &&
                  outline.outlineWidth === "2px" &&
                  outline.outlineColor === "rgb(255, 156, 54)"
                );
              }),
            );
            await screenshot("keyboard");
            const returned = page.waitForRequest((request) => request.url() === `${origin}${list}`);
            await page.keyboard.press("Enter");
            assert.equal((await returned).method(), "GET");
          }
        }
        console.log(`${phase} ${width}×${height} ${state}`);
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
