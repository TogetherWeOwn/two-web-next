// Capture the real home page with the independently reviewed offline fixture.
// Run from the workspace containing tooling, before and after checkouts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [state, destination] = process.argv.slice(2);
if (!state || !destination) throw new Error("usage: kit-home-capture.mjs <state> <destination>");
const tooling = resolve("tooling");
const { homeEvidencePage, homeEvidenceStates, assertHomeEvidence } = await import(
  pathToFileURL(resolve("after/ci/kit-home-evidence.mjs"))
);
const { withKitOfflineBrowser } = await import(
  pathToFileURL(join(tooling, "ci/kit-offline-browser.mjs"))
);
const eventEvidence = homeEvidenceStates.includes(state)
  ? null
  : await import(pathToFileURL(resolve("after/ci/kit-event-evidence.mjs")));
const eventState = eventEvidence?.eventEvidenceStates.includes(state) ?? false;
if (!eventState && !homeEvidenceStates.includes(state)) throw new Error(`Unknown state: ${state}`);

const output = resolve(destination);
await mkdir(output, { recursive: true });
const gitSha = (dir) =>
  execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const manifest = { state, tooling: gitSha(tooling), captures: [], errors: [] };
const memberMarkup = {};
const compareMember = state === "member" && process.env.COMPARE_HOME_INTRO === "true";
const viewports = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

for (const tree of ["before", "after"]) {
  const source = resolve(tree);
  const sha = gitSha(source);
  try {
    if (tree === "after") assert.equal(sha, process.env.FINAL_SHA, "after is not the PR head");
    await withKitOfflineBrowser(
      {
        source,
        page: eventState
          ? eventEvidence.eventEvidencePage(homeEvidencePage("guest"), state)
          : homeEvidencePage(state),
        now: Date.UTC(2026, 9, 20, 12),
      },
      async ({ page, html }) => {
        const family = html.includes('href="/fonts/ember-home-latin-wght-v1.woff2"')
          ? "Ember Home Sans"
          : "Mona Sans";
        if (compareMember) {
          // Compare the authored Home markup, not Kit's build-dependent asset URLs.
          const start = html.indexOf('<div class="base-theme homepage-theme ember-home"');
          const end = html.indexOf("</footer>", start);
          assert.ok(start >= 0 && end > start, "member Home wrapper or footer missing");
          memberMarkup[tree] = createHash("sha256")
            .update(html.slice(start, end + "</footer>".length))
            .digest("hex");
        }
        for (const viewport of viewports) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          const fontLoaded = await page.evaluate(async (family) => {
            const regular = await document.fonts.load(`400 16px "${family}"`);
            const bold = await document.fonts.load(`700 48px "${family}"`);
            await document.fonts.ready;
            return [regular, bold].every(
              (faces) =>
                faces.length > 0 &&
                faces.every((face) => face.status === "loaded" && face.family === family),
            );
          }, family);
          if (eventState) await page.locator(".event-band").scrollIntoViewIfNeeded();
          else await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
          const name = `${tree}-${state}-${viewport.name}.png`;
          const bytes = await page.screenshot({
            animations: "disabled",
            caret: "hide",
            fullPage: true,
          });
          await writeFile(join(output, name), bytes);
          const metrics = await page.evaluate(
            (family) => ({
              width: document.documentElement.clientWidth,
              scrollWidth: document.documentElement.scrollWidth,
              font: getComputedStyle(document.querySelector("#home-heading")).fontFamily,
              fontAvailable: document.fonts.check(`700 48px "${family}"`),
            }),
            family,
          );
          manifest.captures.push({
            tree,
            sha,
            viewport,
            name,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            metrics: { ...metrics, fontLoaded },
          });
          if (tree === "after") {
            if (eventState) await eventEvidence.assertEventEvidence(page, state, viewport.name);
            else await assertHomeEvidence(page, state);
            assert.ok(metrics.scrollWidth <= metrics.width, `${state}: horizontal overflow`);
            assert.equal(metrics.font.split(",")[0].replaceAll('"', "").trim(), family);
            assert.ok(fontLoaded && metrics.fontAvailable, `${state}: heading font did not load`);
            if (state.endsWith("Agenda")) {
              const row = page.getByTestId("home-event-discord");
              await row.focus();
              await page.keyboard.press("Tab");
              await page.keyboard.press("Shift+Tab");
              assert.ok(
                await row.evaluate(
                  (element) =>
                    element.matches(":focus-visible") &&
                    getComputedStyle(element).outlineStyle === "solid",
                ),
              );
              if (viewport.name === "mobile") {
                assert.ok(
                  await row.locator("h4").evaluate((title) => {
                    const range = document.createRange();
                    range.selectNodeContents(title);
                    return range.getClientRects().length > 1;
                  }),
                  `${state}: event title did not wrap`,
                );
              }
              await page.screenshot({ path: join(output, `focus-${state}-${viewport.name}.png`) });
              await row.evaluate((element) => element.blur());
            }
          }
        }
        if (tree === "after" && state === "guest") {
          for (const viewport of viewports) {
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            const button = page.locator(".join-band-btn");
            await button.focus();
            assert.equal(
              await button.evaluate((element) => element.matches(":focus-visible")),
              true,
            );
            await page.screenshot({
              path: join(output, `focus-${state}-${viewport.name}.png`),
              animations: "disabled",
              fullPage: true,
            });
          }
        }
      },
    );
  } catch (error) {
    manifest.errors.push(`${tree}: ${error.message}`);
  }
}
if (compareMember) {
  manifest.memberMarkup = memberMarkup;
  if (!memberMarkup.before || memberMarkup.before !== memberMarkup.after)
    manifest.errors.push("member Home markup differs between the base and head");
}
await writeFile(join(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
if (manifest.errors.length || manifest.captures.length !== 4) {
  console.error(JSON.stringify(manifest.errors));
  process.exitCode = 1;
}
