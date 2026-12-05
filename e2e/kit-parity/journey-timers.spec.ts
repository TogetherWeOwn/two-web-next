import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { constants, brotliCompressSync } from "node:zlib";
import { type Browser, type BrowserContext, expect, test } from "@playwright/test";
import budget from "../../ci/journey-budget.json" with { type: "json" };
import { KIT_ORIGIN } from "../kit-parity";

// Synthetic CX journey timers against the built Kit Worker (docs/journey-timers.md).
// Each sample gets a fresh context and its own TEST-NET-3 client address.

const EVENT_PATH = "/e/01J00000000000000000000001";
const EVENT_TITLE = "E2E Community Night";
const MEMBER_NAME = "E2E Discord Member";
const EVENT_SAMPLES = 7;
const SIGN_IN_SAMPLES = 5;
const HOME_FONT_PATH = "/fonts/ember-home-sans-v1.woff2";
const FULL_MONA_FONT_PATH = "/fonts/mona-sans-latin-wght.woff2";
let nextAddress = 40;

// Nearest-rank percentile: the smallest sample with at least p of the samples at or below it.
function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

async function guestContext(browser: Browser): Promise<BrowserContext> {
  const clientIp = `203.0.113.${nextAddress++}`;
  const context = await browser.newContext({
    baseURL: KIT_ORIGIN,
    viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { "cf-connecting-ip": clientIp, "x-forwarded-for": clientIp },
  });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== KIT_ORIGIN) return route.abort("blockedbyclient");
    if (url.pathname !== "/auth/discord") return route.continue();
    // Redirect hops are never routed, so answer Discord's authorize step here:
    // keep the real response and its state cookies, and send an
    // already-authorized user straight to the callback.
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(302);
    const authorize = new URL(response.headers().location!);
    expect(authorize.origin + authorize.pathname).toBe("https://discord.com/oauth2/authorize");
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    expect(callback.origin).toBe(KIT_ORIGIN);
    callback.search = new URLSearchParams({
      code: "e2e-code",
      state: authorize.searchParams.get("state")!,
    }).toString();
    return route.fulfill({ response, headers: { ...response.headers(), location: callback.href } });
  });
  return context;
}

// One file per test: a failed test's numbers survive the worker restart.
function publish(name: string, result: object, summary: string[]) {
  mkdirSync("test-results", { recursive: true });
  writeFileSync(`test-results/journey-timers-${name}.json`, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`${name}: ${JSON.stringify(result)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n\n`);
  }
}

function record(name: string, journey: string, samplesMs: number[], budgetMs: number) {
  const p75Ms = percentile(samplesMs, 0.75);
  publish(name, { journey, samplesMs, p75Ms, budgetMs }, [
    `**${journey}** (Kit Worker, loopback fixture): p75 ${p75Ms} ms, budget ${budgetMs} ms, samples ${samplesMs.join(", ")} ms`,
  ]);
  expect(p75Ms, `${journey} p75`).toBeLessThanOrEqual(budgetMs);
}

test.describe("CX journey timers", () => {
  test.describe.configure({ timeout: 120_000 });

  test("shared event link shows the event details", async ({ browser }) => {
    const samples: number[] = [];
    // The first sample warms the isolate and is not counted.
    for (let run = 0; run <= EVENT_SAMPLES; run++) {
      const context = await guestContext(browser);
      try {
        const page = await context.newPage();
        const started = performance.now();
        const response = await page.goto(EVENT_PATH, { waitUntil: "commit" });
        expect(response?.status()).toBe(200);
        expect(response?.headers()["x-two-renderer"]).toBe("kit");
        await page.getByRole("heading", { level: 1, name: EVENT_TITLE }).waitFor();
        // The seeded event's own start (e2e/seed.mjs), not a neighbor's date.
        await page.locator('main time[datetime^="2099-01-01T18:00"]').first().waitFor();
        const elapsed = Math.round(performance.now() - started);
        if (run > 0) samples.push(elapsed);
      } finally {
        await context.close();
      }
    }
    record("event-link", "Shared event link → details visible", samples, budget.eventLinkP75Ms);
  });

  test("Discord sign-in lands on the member profile", async ({ browser }) => {
    const samples: number[] = [];
    for (let run = 0; run <= SIGN_IN_SAMPLES; run++) {
      const context = await guestContext(browser);
      const page = await context.newPage();
      try {
        const started = performance.now();
        // The Sign in link a guest follows to reach their profile.
        await page.goto("/auth/discord?next=%2Fprofile", { waitUntil: "commit", timeout: 15_000 });
        // Bounded (with the navigation above), so cleanup always has time to revoke the session.
        await page
          .getByRole("heading", { level: 1, name: MEMBER_NAME, exact: true })
          .waitFor({ timeout: 15_000 });
        const elapsed = Math.round(performance.now() - started);
        expect(new URL(page.url()).pathname).toBe("/profile");
        if (run > 0) samples.push(elapsed);
      } finally {
        // Revoke any session even when the page failed: POST /logout directly
        // (same-origin, never following a redirect), then close in all cases.
        try {
          const session = (await context.cookies()).find((c) => c.name === "__Host-two_session");
          if (session) {
            const logout = await context.request.post("/logout", {
              headers: { origin: KIT_ORIGIN },
              maxRedirects: 0,
            });
            expect(logout.status()).toBe(303);
            // Replay the captured cookie: the revoked session must not authenticate.
            const after = await context.request.get("/auth/status", {
              headers: { cookie: `${session.name}=${session.value}` },
              maxRedirects: 0,
            });
            expect(after.status()).toBe(200);
            expect(await after.json()).toEqual({ authenticated: false });
          }
        } finally {
          await context.close();
        }
      }
    }
    record("sign-in", "Discord sign-in → profile", samples, budget.signInToProfileP75Ms);
  });

  test("first visit to / stays within its byte budget", async ({ browser }) => {
    const context = await guestContext(browser);
    try {
      const page = await context.newPage();
      const failed: string[] = [];
      const pending: Array<Promise<{ type: string; path: string; raw: number; brotli: number }>> =
        [];
      page.on("requestfailed", (request) => failed.push(request.url()));
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (url.origin !== KIT_ORIGIN) return;
        if (response.status() !== 200) {
          failed.push(`${response.status()} ${url.pathname}`);
          return;
        }
        const type = response.request().resourceType();
        pending.push(
          response.body().then((body) => {
            // Fonts and raster images ship already compressed; text ships brotli at the edge.
            const compressible = !["font", "image"].includes(type) || url.pathname.endsWith(".svg");
            const brotli = compressible
              ? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
                  .length
              : body.length;
            return { type, path: url.pathname, raw: body.length, brotli };
          }),
        );
      });
      const home = await page.goto("/", { waitUntil: "networkidle" });
      expect(home?.status(), "/ answers 200").toBe(200);
      expect(home?.headers()["x-two-renderer"], "/ is the Kit document").toBe("kit");
      const resources = await Promise.all(pending);
      // A missing document, stylesheet or font would make the page look lighter.
      expect(failed, "every first-party request on / succeeds").toEqual([]);
      const types = new Set(resources.filter((row) => row.raw > 0).map((row) => row.type));
      expect([...types], "document, CSS and fonts weighed").toEqual(
        expect.arrayContaining(["document", "stylesheet", "font"]),
      );
      const sum = (rows: typeof resources) => rows.reduce((total, row) => total + row.brotli, 0);
      const critical = resources.filter((row) => ["document", "stylesheet"].includes(row.type));
      const homeFont = resources.filter(
        (row) => row.type === "font" && row.path === HOME_FONT_PATH,
      );
      const weight = {
        page: "/",
        totalBrotliEstimateBytes: sum(resources),
        criticalBrotliEstimateBytes: sum(critical),
        fontBytes: sum(resources.filter((row) => row.type === "font")),
        criticalFontBytes: sum(homeFont),
        requests: resources.length,
        resources: resources.sort((a, b) => b.brotli - a.brotli),
      };
      publish("home-weight", weight, [
        `**First visit to /**: ${weight.totalBrotliEstimateBytes} estimated brotli bytes (budget ${budget.homeFirstVisitBrotliEstimateBytes}), critical ${weight.criticalBrotliEstimateBytes} (budget ${budget.homeCriticalBrotliEstimateBytes}), fonts ${weight.fontBytes}, critical font ${weight.criticalFontBytes} (budget ${budget.homeCriticalFontBytes}), ${weight.requests} requests`,
      ]);
      expect(homeFont, "one critical font transfer").toHaveLength(1);
      expect(weight.criticalFontBytes).toBeGreaterThan(0);
      expect(weight.criticalFontBytes).toBeLessThanOrEqual(budget.homeCriticalFontBytes);
      expect(
        resources.map((row) => row.path),
        "plain Latin does not fetch full Mona Sans",
      ).not.toContain(FULL_MONA_FONT_PATH);
      const fontStatus = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].find((font) => font.family.includes("Ember Home Sans"))?.status;
      });
      expect(fontStatus, "the page uses the preloaded face").toBe("loaded");
      expect(
        weight.totalBrotliEstimateBytes,
        "first-visit estimated brotli bytes for /",
      ).toBeLessThanOrEqual(budget.homeFirstVisitBrotliEstimateBytes);
      expect(
        weight.criticalBrotliEstimateBytes,
        "critical estimated brotli bytes for /",
      ).toBeLessThanOrEqual(budget.homeCriticalBrotliEstimateBytes);

      const extendedGlyphFont = page.waitForResponse(
        (response) => new URL(response.url()).pathname === FULL_MONA_FONT_PATH,
      );
      // Exercise the same font stack as a homepage event title with an accented letter.
      await page.locator("#home-heading").evaluate((heading) => {
        heading.append(" é");
      });
      const fallback = await extendedGlyphFont;
      expect(fallback.ok(), "accented content fetches the full face").toBe(true);
      const fallbackStatus = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].find((font) => font.family.replaceAll('"', "") === "Mona Sans")
          ?.status;
      });
      expect(fallbackStatus).toBe("loaded");
    } finally {
      await context.close();
    }
  });
});
