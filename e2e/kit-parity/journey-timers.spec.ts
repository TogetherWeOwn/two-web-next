import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { constants, brotliCompressSync } from "node:zlib";
import { type Browser, type BrowserContext, expect, test } from "@playwright/test";
import budget from "../../ci/journey-budget.json" with { type: "json" };
import { KIT_ORIGIN } from "../kit-parity";

// Synthetic CX journey timers (docs/journey-timers.md), measured against the
// adapter-built Kit Worker that production serves. No AI and no network
// beyond the loopback fixture: Discord authorize is answered in place with the
// redirect Discord would send, and the fixture stubs the token and user calls.
//
// 1. Shared event link: a cold guest browser opens /e/<key> and the event
//    title and time are visible.
// 2. Discord sign-in: a guest opens /profile, is sent through Discord sign-in,
//    and the profile heading is visible.
// 3. First visit to /: the bytes a cold guest downloads, with critical
//    (document + render-blocking CSS) reported separately.
//
// Every sample uses a fresh browser context (empty cache and cookie jar) and
// its own TEST-NET-3 client address, so sign-in throttles never pool.

const EVENT_PATH = "/e/01J00000000000000000000001";
const EVENT_TITLE = "E2E Community Night";
const MEMBER_NAME = "E2E Discord Member";
const EVENT_SAMPLES = 7;
const SIGN_IN_SAMPLES = 5;
const OUTPUT = "test-results/journey-timers.json";

interface JourneyResult {
  journey: string;
  samplesMs: number[];
  p75Ms: number;
  budgetMs: number;
}

const results: JourneyResult[] = [];
let weight: Record<string, unknown> | undefined;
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
    if (url.origin === KIT_ORIGIN) return route.continue();
    if (url.origin === "https://discord.com" && url.pathname === "/oauth2/authorize") {
      // An already-authorized Discord user is redirected straight back.
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      expect(callback.origin).toBe(KIT_ORIGIN);
      callback.search = new URLSearchParams({
        code: "e2e-code",
        state: url.searchParams.get("state")!,
      }).toString();
      return route.fulfill({ status: 302, headers: { location: callback.href } });
    }
    return route.abort("blockedbyclient");
  });
  return context;
}

function record(journey: string, samplesMs: number[], budgetMs: number) {
  const p75Ms = percentile(samplesMs, 0.75);
  results.push({ journey, samplesMs, p75Ms, budgetMs });
  console.log(
    `${journey}: p75 ${p75Ms} ms (budget ${budgetMs} ms) samples ${samplesMs.join(", ")}`,
  );
  expect(p75Ms, `${journey} p75`).toBeLessThanOrEqual(budgetMs);
}

test.afterAll(() => {
  mkdirSync("test-results", { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify({ journeys: results, weight }, null, 2)}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const lines = [
    "### Journey timers (Kit Worker, loopback fixture)",
    "",
    "| Journey | p75 | Budget | Samples (ms) |",
    "| --- | ---: | ---: | --- |",
    ...results.map(
      (row) =>
        `| ${row.journey} | ${row.p75Ms} ms | ${row.budgetMs} ms | ${row.samplesMs.join(", ")} |`,
    ),
  ];
  if (weight) {
    lines.push("", "```json", JSON.stringify(weight, null, 2), "```");
  }
  appendFileSync(summary, `${lines.join("\n")}\n`);
});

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
    record("Shared event link → details visible", samples, budget.eventLinkP75Ms);
  });

  test("Discord sign-in lands on the member profile", async ({ browser }) => {
    const samples: number[] = [];
    for (let run = 0; run <= SIGN_IN_SAMPLES; run++) {
      const context = await guestContext(browser);
      try {
        const page = await context.newPage();
        const started = performance.now();
        await page.goto("/profile", { waitUntil: "commit" });
        await page.getByRole("heading", { level: 1, name: MEMBER_NAME, exact: true }).waitFor();
        const elapsed = Math.round(performance.now() - started);
        expect(new URL(page.url()).pathname).toBe("/profile");
        if (run > 0) samples.push(elapsed);
        // Revoke the session so later journeys see the same session table. The
        // mobile header keeps Sign out in the closed menu, so submit its form.
        await Promise.all([
          page.waitForURL(`${KIT_ORIGIN}/`),
          page
            .locator('form[action="/logout"]')
            .first()
            .evaluate((form: HTMLFormElement) => form.submit()),
        ]);
        const status = await context.request.get("/auth/status");
        expect(await status.json()).toEqual({ authenticated: false });
      } finally {
        await context.close();
      }
    }
    record("Discord sign-in → profile", samples, budget.signInToProfileP75Ms);
  });

  test("first visit to / stays within its byte budget", async ({ browser }) => {
    const context = await guestContext(browser);
    try {
      const page = await context.newPage();
      const pending: Array<Promise<{ type: string; path: string; raw: number; wire: number }>> = [];
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (url.origin !== KIT_ORIGIN || response.status() !== 200) return;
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
      await page.goto("/", { waitUntil: "networkidle" });
      const resources = await Promise.all(pending);
      const sum = (rows: typeof resources) => rows.reduce((total, row) => total + row.wire, 0);
      const critical = resources.filter((row) => ["document", "stylesheet"].includes(row.type));
      const fonts = resources.filter((row) => row.type === "font");
      weight = {
        page: "/",
        totalWireBytes: sum(resources),
        criticalWireBytes: sum(critical),
        fontWireBytes: sum(fonts),
        requests: resources.length,
        resources: resources.sort((a, b) => b.wire - a.wire),
      };
      console.log(`first visit /: ${JSON.stringify(weight)}`);
      expect(sum(resources), "first-visit wire bytes for /").toBeLessThanOrEqual(
        budget.homeFirstVisitWireBytes,
      );
      expect(sum(critical), "critical (document + CSS) wire bytes for /").toBeLessThanOrEqual(
        budget.homeCriticalWireBytes,
      );
    } finally {
      await context.close();
    }
  });
});
