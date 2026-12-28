import type { Page } from "playwright";
import { expect, it } from "vitest";
import { GAME_ORIGIN } from "./calendar-game-recovery";

export function registerCalendarBackSearch(
  open: (path: string) => Promise<{ page: Page; errors: string[] }>,
) {
  it("restores December after Back and keeps the new game for the next search", async () => {
    const december = "/events?game=Chess&view=calendar&month=2026-12";
    const { page, errors } = await open(december);
    await page.getByLabel("Next month").click();
    await page.waitForURL(/month=2027-01/);
    // Hold the first Back and Search reads. Let any later request for December through.
    const chess = GAME_ORIGIN + "/events?game=Chess";
    for (const url of [GAME_ORIGIN + december, chess]) {
      await page.route(
        url,
        (route) => {
          if (route.request().isNavigationRequest()) return route.fallback();
        },
        { times: 1 },
      );
    }
    await page.goBack();
    await page.getByTestId("events-loading").waitFor();
    const submit = page.getByRole("button", { name: "Search", exact: true });
    const pending = page.waitForRequest(chess);
    await submit.click();
    await pending;

    const game = page.getByTestId("events-game-filter");
    await game.selectOption("Go");
    await expect
      .poll(() => page.getByTestId("calendar-month").innerText(), { timeout: 5000 })
      .toContain("December 2026");
    expect(page.url()).toBe(GAME_ORIGIN + december);
    expect(await game.inputValue()).toBe("Go");

    await submit.click();
    await expect.poll(() => page.url()).toBe(GAME_ORIGIN + "/events?game=Go");
    expect(errors).toEqual([]);
  });
}
