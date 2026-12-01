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
        await page.locator("main time").first().waitFor();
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
        await page.goto("/auth/discord?next=%2Fprofile", { waitUntil: "commit" });
        await page.getByRole("heading", { level: 1, name: MEMBER_NAME, exact: true }).waitFor();
        const elapsed = Math.round(performance.now() - started);
        expect(new URL(page.url()).pathname).toBe("/profile");
        if (run > 0) samples.push(elapsed);
      } finally {
        // Revoke the session even when an assertion above failed. The mobile
        // header keeps Sign out in the closed menu, so submit its form.
        // Loopback only: never follow a redirect off the fixture.
        const authStatus = () => context.request.get("/auth/status", { maxRedirects: 0 });
        const status = await authStatus().catch(() => null);
        if (status?.status() === 200 && (await status.json()).authenticated === true) {
          await page
            .locator('form[action="/logout"]')
            .first()
            .evaluate((f: HTMLFormElement) => f.submit());
          await page.waitForURL(`${KIT_ORIGIN}/`);
          const after = await authStatus();
          expect(after.status()).toBe(200);
          expect(await after.json()).toEqual({ authenticated: false });
        }
        await context.close();
      }
    }
    record("sign-in", "Discord sign-in → profile", samples, budget.signInToProfileP75Ms);
  });

  test("first visit to / stays within its byte budget", async ({ browser }) => {
    const context = await guestContext(browser);
    try {
      const page = await context.newPage();
      const failed: string[] = [];
      const pending: Array<Promise<{ type: string; path: string; raw: number; wire: number }>> = [];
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
            const wire = compressible
              ? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
                  .length
              : body.length;
            return { type, path: url.pathname, raw: body.length, wire };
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
      const sum = (rows: typeof resources) => rows.reduce((total, row) => total + row.wire, 0);
      const critical = resources.filter((row) => ["document", "stylesheet"].includes(row.type));
      const weight = {
        page: "/",
        totalWireBytes: sum(resources),
        criticalWireBytes: sum(critical),
        fontWireBytes: sum(resources.filter((row) => row.type === "font")),
        requests: resources.length,
        resources: resources.sort((a, b) => b.wire - a.wire),
      };
      publish("home-weight", weight, [
        `**First visit to /**: ${weight.totalWireBytes} wire bytes (budget ${budget.homeFirstVisitWireBytes}), critical ${weight.criticalWireBytes} (budget ${budget.homeCriticalWireBytes}), fonts ${weight.fontWireBytes}, ${weight.requests} requests`,
      ]);
      expect(weight.totalWireBytes, "first-visit wire bytes for /").toBeLessThanOrEqual(
        budget.homeFirstVisitWireBytes,
      );
      expect(weight.criticalWireBytes, "critical wire bytes for /").toBeLessThanOrEqual(
        budget.homeCriticalWireBytes,
      );
    } finally {
      await context.close();
    }
  });
});
