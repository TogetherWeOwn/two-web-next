import { test, expect } from "./fixtures";

const WIDGET_URL = "https://discord.com/widget?id=326474832151838730&theme=dark";

// Discord's own widget headers, mirroring e2e/watch-guard.mjs, so the frame
// loads under the site's COEP credentialless policy.
const WIDGET_STUB_HEADERS = {
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "cross-origin",
};
const WIDGET_STUB_BODY = "<!doctype html><title>discord widget (stubbed)</title>";

test("join preview makes no Discord request until clicked, then frames the widget", async ({
  page,
  context,
}) => {
  const consoleNoise: string[] = [];
  page.on("console", (message) => {
    if (message.text().startsWith("Failed to load resource")) return;
    if (message.type() === "error" || message.type() === "warning") {
      consoleNoise.push(`${message.type()}: ${message.text()}`);
    }
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(String(error));
  });
  const discordRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === "https://discord.com") {
      discordRequests.push(`${request.method()} ${url.origin}${url.pathname}`);
    }
  });

  await context.route(
    (url) => url.origin === "https://discord.com" && url.pathname === "/widget",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: WIDGET_STUB_HEADERS,
        body: WIDGET_STUB_BODY,
      });
    },
  );

  const response = await page.goto("/join");
  expect(response?.status()).toBe(200);

  const link = page.getByTestId("join-widget-load");
  await expect(link).toBeVisible();
  expect(await link.getAttribute("href")).toBe(WIDGET_URL);
  expect(await link.getAttribute("data-join-widget")).not.toBeNull();
  await expect(page.locator('iframe[data-testid="join-widget"]')).toHaveCount(0);
  expect(discordRequests).toEqual([]);

  await link.click();

  const frame = page.locator('iframe[data-testid="join-widget"]');
  await expect(frame).toHaveCount(1);
  expect(await frame.getAttribute("src")).toBe(WIDGET_URL);
  expect(await frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
  expect(await frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(await frame.getAttribute("width")).toBe("350");
  expect(await frame.getAttribute("height")).toBe("500");
  await expect(frame).toBeFocused();
  expect(discordRequests).toEqual(["GET https://discord.com/widget"]);

  expect(consoleNoise, "no console errors or warnings").toEqual([]);
  expect(pageErrors, "no uncaught page errors").toEqual([]);
});
