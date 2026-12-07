// Registered inside the existing Kit Chromium gate: no new skip or CI change.
// Route interception serves real boundary SSR, not fabricated recovery markup.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import type { Browser } from "playwright";
import { beforeAll, describe, expect, it } from "vitest";
import {
  twoColorFocusRing,
  twoColorTextLink,
  twoRaised,
  twoSizeFocusOffset,
  twoSizeFocusWidth,
} from "../../vendor/design-kit/tokens";
import {
  ADMIN_RETRY_CANARY,
  ADMIN_RETRY_ORIGIN,
  type AdminBoundary,
  type AdminRetryKit,
  compileAdminRetryKit,
  retryPage,
} from "./admin-read-retry-acceptance";

const REQUEST_ID = "01J9X7Q2M4W0B3D6F8H1K3N5P7";

function cssRgb(hex: string): string {
  return `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
}

export function registerAdminReadRetryBrowserAcceptance(getBrowser: () => Browser): void {
  describe("admin failed-read retry: native keyboard/no-JS recovery", () => {
    let kit: AdminRetryKit;
    let styles: string;
    beforeAll(async () => {
      kit = await compileAdminRetryKit();
      const root = fileURLToPath(new URL("../../", import.meta.url));
      const webRequire = createRequire(join(root, "web/package.json"));
      const { compile } = webRequire("@tailwindcss/node");
      const candidates = new Set<string>();
      for (const boundary of ["admin", "join-attempts"] as const) {
        for (const status of [404, 503, 500]) {
          const path =
            boundary === "admin" ? "/admin/events?page=2" : "/admin/join-attempts?page=2";
          const { head, body } = kit.render(boundary, retryPage(status, path, path.split("?")[0]!));
          for (const match of `${head}${body}`.matchAll(/class="([^"]+)"/g)) {
            for (const token of match[1]!.split(/\s+/)) candidates.add(token);
          }
        }
      }
      const compiler = await compile(readFileSync(join(root, "web/src/app.css"), "utf8"), {
        base: join(root, "web/src"),
        onDependency: () => {},
      });
      styles = ["public/styles.css", "public/theme.css"]
        .map((path) => readFileSync(join(root, path), "utf8"))
        .join("\n");
      styles += `\n${compiler.build([...candidates])}\n${kit.css}`;
      expect(styles).not.toContain("</style");
    });

    for (const boundary of ["admin", "join-attempts"] as AdminBoundary[]) {
      for (const width of [1280, 390]) {
        for (const status of [503, 500, 404]) {
          it(`${boundary} ${status} at ${width}px: keyboard/no-JS same-view GET, no automatic replay`, async () => {
            const listPath = boundary === "admin" ? "/admin/events" : "/admin/join-attempts";
            const path =
              status === 404
                ? `${listPath}/${boundary === "admin" ? "no-such-key" : "7"}?page=2`
                : `${listPath}?page=2&status=${boundary === "admin" ? "published" : "failed"}`;
            const routeId =
              status === 404 ? `${listPath}/${boundary === "admin" ? "[key]" : "[id]"}` : listPath;
            const context = await getBrowser().newContext({
              javaScriptEnabled: false,
              viewport: { width, height: width === 390 ? 844 : 800 },
              serviceWorkers: "block",
            });
            try {
              const requests: { url: string; method: string; postData: string | null }[] = [];
              const fixture = {
                ...retryPage(status, path, routeId),
                data: { requestId: REQUEST_ID },
              };
              await context.route("**/*", async (route) => {
                const request = route.request();
                const url = new URL(request.url());
                if (
                  url.origin !== ADMIN_RETRY_ORIGIN ||
                  ![path.split("?")[0], listPath].includes(url.pathname)
                ) {
                  return route.abort("blockedbyclient");
                }
                requests.push({
                  url: url.href,
                  method: request.method(),
                  postData: request.postData(),
                });
                const { head, body } = kit.render(boundary, fixture);
                await route.fulfill({
                  status: requests.length === 1 ? status : 200,
                  contentType: "text/html; charset=utf-8",
                  body:
                    requests.length === 1
                      ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<style>${styles}</style></head><body>${body}</body></html>`
                      : '<!doctype html><html lang="en"><head><title>Recovered read</title></head><body><h1>Recovered read</h1></body></html>',
                });
              });
              const page = await context.newPage();
              const initialResponse = await page.goto(`${ADMIN_RETRY_ORIGIN}${path}`);
              expect(initialResponse?.status()).toBe(status);
              expect(requests).toEqual([
                { url: `${ADMIN_RETRY_ORIGIN}${path}`, method: "GET", postData: null },
              ]);
              const screenshots = process.env.ADMIN_RETRY_SCREENSHOT_DIR;
              if (screenshots) {
                mkdirSync(screenshots, { recursive: true });
                await page.screenshot({
                  path: join(screenshots, `${boundary}-${status}-${width}.png`),
                  fullPage: true,
                });
              }
              const retry = page.getByRole("link", { name: /^Retry loading\b/i });
              expect(
                await retry.count(),
                "the failed GET needs a native Retry loading anchor, except on 404",
              ).toBe(status === 404 ? 0 : 1);
              const recovery =
                status === 404
                  ? page.getByRole("link", {
                      name: boundary === "admin" ? "Back to events" : "Back to join attempts",
                      exact: true,
                    })
                  : retry;
              const expectedHref = status === 404 ? listPath : path;
              expect(await recovery.isVisible()).toBe(true);
              expect(await recovery.getAttribute("href")).toBe(expectedHref);
              expect(
                await page.locator("body").evaluate((element) => element.scrollWidth),
              ).toBeLessThanOrEqual(width);
              const box = await recovery.boundingBox();
              expect(box?.width).toBeGreaterThan(0);
              expect(box!.x).toBeGreaterThanOrEqual(0);
              expect(box!.x + box!.width).toBeLessThanOrEqual(width);
              if (boundary === "admin") {
                const panel = page.getByRole("region", {
                  name:
                    status === 404
                      ? "Event not found"
                      : status === 503
                        ? "Admin temporarily unavailable"
                        : "Something went wrong",
                });
                const actions = panel.getByRole("navigation", { name: "Error recovery" });
                expect(await actions.getByRole("link").allTextContents()).toEqual([
                  status === 404 ? "Back to events" : "Retry loading",
                  "Back to the dashboard",
                ]);
                expect(
                  await panel.evaluate(
                    (element) =>
                      element.ownerDocument.defaultView?.getComputedStyle(element).backgroundColor,
                  ),
                ).toBe(cssRgb(twoRaised));
                expect(
                  await recovery.evaluate(
                    (element) => element.ownerDocument.defaultView?.getComputedStyle(element).color,
                  ),
                ).toBe(cssRgb(twoColorTextLink));
                expect(await panel.textContent()).not.toContain(ADMIN_RETRY_CANARY);

                const reference = panel.getByTestId("error-support-reference");
                expect(await reference.textContent()).toBe(REQUEST_ID);
                const referenceBox = await reference.boundingBox();
                expect(referenceBox!.x).toBeGreaterThanOrEqual(0);
                expect(referenceBox!.x + referenceBox!.width).toBeLessThanOrEqual(width);
                await reference.click();
                expect(
                  await reference.evaluate((element) =>
                    element.ownerDocument.getSelection()?.toString(),
                  ),
                ).toBe(REQUEST_ID);
              }
              let keyboardReachedRecovery = false;
              for (let tab = 0; tab < 25; tab += 1) {
                await page.keyboard.press("Tab");
                keyboardReachedRecovery = await recovery.evaluate(
                  (element) => element === element.ownerDocument.activeElement,
                );
                if (keyboardReachedRecovery) break;
              }
              expect(
                keyboardReachedRecovery,
                "the recovery link participates in native keyboard focus order",
              ).toBe(true);
              if (boundary === "admin") {
                expect(
                  await recovery.evaluate((element) => {
                    const style = element.ownerDocument.defaultView!.getComputedStyle(element);
                    return {
                      focused: element.matches(":focus-visible"),
                      color: style.outlineColor,
                      style: style.outlineStyle,
                      width: style.outlineWidth,
                      offset: style.outlineOffset,
                    };
                  }),
                ).toEqual({
                  focused: true,
                  color: cssRgb(twoColorFocusRing),
                  style: "solid",
                  width: twoSizeFocusWidth,
                  offset: twoSizeFocusOffset,
                });
              }
              await Promise.all([
                page.waitForResponse(
                  (response) =>
                    response.url() === `${ADMIN_RETRY_ORIGIN}${expectedHref}` &&
                    response.request().isNavigationRequest(),
                ),
                page.keyboard.press("Enter"),
              ]);
              await page
                .getByRole("heading", { name: "Recovered read" })
                .waitFor({ state: "visible" });
              expect(page.url()).toBe(`${ADMIN_RETRY_ORIGIN}${expectedHref}`);
              expect(requests).toEqual([
                { url: `${ADMIN_RETRY_ORIGIN}${path}`, method: "GET", postData: null },
                { url: `${ADMIN_RETRY_ORIGIN}${expectedHref}`, method: "GET", postData: null },
              ]);
            } finally {
              await context.close();
            }
          });
        }
      }
    }
  });
}
