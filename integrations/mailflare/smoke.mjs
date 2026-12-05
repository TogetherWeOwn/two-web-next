import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const origin = process.env.MAILFLARE_SMOKE_ORIGIN;
assert.match(
  origin ?? "",
  /^https:\/\/ts-two-web-next-[a-z0-9]{1,32}-mailflare\.[a-z0-9-]+\.workers\.dev$/,
);
const email = process.env.MAILFLARE_SMOKE_EMAIL;
const password = process.env.MAILFLARE_SMOKE_PASSWORD;
assert.match(email ?? "", /^[a-z0-9-]+@example\.invalid$/);
assert.ok(password && password.length >= 16, "Set a disposable fixture password");
const mode = process.argv[2];
assert.ok(["on", "off", "uninitialized"].includes(mode));
const marker = "synthetic-credential-marker";
const beacon = 'script[data-cf-beacon][src="https://static.cloudflareinsights.com/beacon.min.js"]';
const vendor = /^(https:\/\/)([a-z0-9-]+\.)*cloudflareinsights\.com\//;
const collector = "https://cloudflareinsights.com/cdn-cgi/rum";

const browser = await chromium.launch();
try {
  async function visit(
    name,
    path,
    { allowBeacon = false, homeLink, headers, init, signIn = false, urlOptions } = {},
  ) {
    const context = await browser.newContext({
      extraHTTPHeaders: headers,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const calls = [];
    let unsafe = false;
    await context.route(vendor, async (route) => {
      const request = route.request();
      const url = request.url();
      const body = request.postData() ?? "";
      const requestHeaders = await request.allHeaders();
      calls.push({ url, method: request.method(), body });
      const wire = [url, body, ...Object.values(requestHeaders)].join("\n");
      unsafe ||= [marker, email, password, encodeURIComponent(email)].some((value) =>
        wire.includes(value),
      );
      if (unsafe || !allowBeacon) await route.abort();
      else await route.continue();
    });
    try {
      if (init) await page.addInitScript(init);
      const received =
        allowBeacon &&
        page
          .waitForResponse(
            (reply) => reply.url() === collector && reply.request().method() === "POST",
          )
          .catch(() => null);
      let response;
      if (homeLink) {
        await page.goto(origin + "/");
        assert.equal(calls.length, 0, "Landing page contacted Cloudflare Insights");
        [response] = await Promise.all([
          page.waitForResponse(
            (reply) => reply.url() === origin + path && reply.request().isNavigationRequest(),
          ),
          page.getByRole(homeLink).getByRole("link", { name: "Log in", exact: true }).click(),
        ]);
        await page.waitForLoadState("load");
      } else {
        response = await page.goto(origin + path, urlOptions);
      }
      assert.equal(response.status(), 200);
      if (mode === "uninitialized") assert.equal(page.url(), origin + "/setup");
      if (allowBeacon) {
        assert.match((await response.allHeaders())["cache-control"], /(?:^|,\s*)no-store(?:,|$)/);
        assert.equal(await page.locator(beacon).count(), 1);
        assert.ok((await received)?.ok(), "Expected an accepted POST to the isolated collector");
        const [pageLoad, duplicate] = calls.filter(
          ({ url, method }) => url === collector && method === "POST",
        );
        assert.ok(
          pageLoad && !duplicate && JSON.parse(pageLoad.body).location === origin + "/login",
          "Expected one collector POST for the canonical login URL",
        );
      }
      if (signIn) {
        await page.waitForFunction(() =>
          Boolean(document.querySelector('input[name="turnstileToken"]')?.value),
        );
        await page.evaluate(() => {
          window.mailflareSmokeOldDocument = true;
        });
        allowBeacon = false;
        calls.length = 0;
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        const [inbox] = await Promise.all([
          page.waitForResponse(
            (reply) => reply.url() === origin + "/inbox" && reply.request().isNavigationRequest(),
          ),
          page.locator("form button[type=submit]").click(),
        ]);
        assert.ok(inbox.ok(), "Sign-in should navigate to an inbox document");
        await page.waitForURL(origin + "/inbox");
        assert.equal(await page.evaluate(() => window.mailflareSmokeOldDocument), undefined);
        assert.equal(await page.locator(beacon).count(), 0);
        assert.equal((await context.request.get(origin + "/api/auth/me")).status(), 200);
        for (const signedInPath of ["/login", "/login?add=1", "/inbox", "/compose", "/settings"]) {
          await page.goto(origin + signedInPath);
          assert.equal(await page.locator(beacon).count(), 0);
        }
      }
      if (!allowBeacon) {
        assert.equal(await page.locator(beacon).count(), 0);
        await page.goto("about:blank");
        assert.equal(calls.length, 0, "Excluded document contacted Cloudflare Insights");
      }
      assert.equal(unsafe, false, "Analytics request contained a synthetic credential");
      process.stdout.write(`PASS ${name}\n`);
    } finally {
      await context.close();
    }
  }

  if (mode === "on") {
    await visit("GPC before eligible navigation", "/login", { headers: { "Sec-GPC": "1" } });
    await visit("direct canonical signed-out login", "/login", { allowBeacon: true });
    await visit("header login link", "/login", { allowBeacon: true, homeLink: "banner" });
    await visit("hero login link and full-document sign-in", "/login", {
      allowBeacon: true,
      homeLink: "main",
      signIn: true,
    });
    await visit("GPC after eligible navigation", "/login", { headers: { "Sec-GPC": "1" } });
    await visit("credential query", `/login?email=${encodeURIComponent(email)}&token=${marker}`);
    await visit("empty query", "/login?");
    await visit("credential fragment", `/login#${marker}`);
    await visit("credential referrer", "/login", {
      urlOptions: { referer: `${origin}/${marker}` },
    });
    await visit("uncertain cookie", "/login", { headers: { Cookie: `ep_session=${marker}` } });
    await visit("authorization header", "/login", {
      headers: { Authorization: `Bearer ${marker}` },
    });
    await visit("uncertain browser session", "/login", {
      init: () => localStorage.setItem("mailflare-session-token", "synthetic-credential-marker"),
    });
    await visit("account-add flow", "/login?add=1");
    await visit("landing page", "/");
  } else {
    await visit(mode, "/login");
  }
} finally {
  await browser.close();
}
