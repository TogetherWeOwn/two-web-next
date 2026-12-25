import { test, expect } from "./fixtures";
import { joinFromHome } from "./join-flow";
import { accessibleJoinOneclick } from "./join-oneclick";

test("the one-click Join locator rejects an aria-hidden anchor", async ({ page }) => {
  await page.setContent(`
    <section aria-label="Join Together We Own">
      <a data-testid="join-oneclick" href="/join/discord" aria-hidden="true">Join with Discord</a>
      <a href="/join/discord">Join with Discord</a>
    </section>
  `);
  const landmark = page.getByRole("region", { name: "Join Together We Own", exact: true });
  const oneclick = landmark.getByTestId("join-oneclick");
  const accessibleLink = accessibleJoinOneclick(landmark);

  await expect(oneclick).toBeVisible();
  await expect(oneclick).toHaveAttribute("href", "/join/discord");
  await expect(accessibleLink).toHaveCount(0);

  await oneclick.evaluate((link) => link.removeAttribute("aria-hidden"));
  await expect(accessibleLink).toBeVisible();
  await expect(accessibleLink).toHaveAttribute("href", "/join/discord");
});

test("homepage join CTA completes stubbed Discord OAuth and opens the member profile", async ({
  page,
  context,
}) => {
  expect(await joinFromHome(page, context)).toBe(1);
  await page.goto("/profile");
  await expect(
    page.getByRole("heading", { name: "E2E Discord Member", exact: true }),
  ).toBeVisible();
  const response = await context.request.get("/__e2e/network", { maxRedirects: 0 });
  const { outbound } = await response.json();
  expect(outbound).toEqual(
    expect.arrayContaining([
      "POST https://discord.com/api/v10/oauth2/token",
      "GET https://discord.com/api/v10/users/@me",
      "PUT https://discord.com/api/v10/guilds/326474832151838730/members/900000000000001398",
    ]),
  );
});
