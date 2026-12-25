import type { BrowserContext, Page } from "@playwright/test";
import { expect, localOrigin } from "./fixtures";

/**
 * Join from the homepage with a mocked Discord approval, then return to the homepage signed in.
 * Returns how many approvals were started.
 */
export async function joinFromHome(page: Page, context: BrowserContext): Promise<number> {
  let authorizations = 0;
  await context.route(`${localOrigin}/join/discord`, async (route) => {
    // Intercept the local entry before its server redirect: Playwright does
    // not re-run URL handlers for redirect hops. Fetch only the local route.
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(302);
    authorizations++;
    const url = new URL(response.headers().location!);
    expect(url.origin).toBe("https://discord.com");
    expect(url.pathname).toBe("/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("e2e-client");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://next.togetherweown.com/join/callback",
    );
    const state = url.searchParams.get("state");
    expect(state).toBeTruthy();
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        location: `${localOrigin}/join/callback?code=e2e-code&state=${encodeURIComponent(state!)}`,
      },
    });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "The lobby is open." })).toBeVisible();
  await page.getByTestId("join").click();
  await expect(page).toHaveURL(`${localOrigin}/join`);
  await page.getByTestId("join-oneclick").click();
  await page.waitForURL((url) => !url.pathname.startsWith("/join"));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  return authorizations;
}
