import { qaLoginRetryBudgetMs } from "../qa-login-retry.mjs";
import { test, expect, stagingOrigin } from "./fixtures";
import { homeArrivalHeading, signOutToHome } from "./home-arrival";
import { loginQaMember } from "./qa-login";

test.beforeAll(async () => {
  test.setTimeout(30_000 + qaLoginRetryBudgetMs(1));
  await loginQaMember();
});

test("staging QA member signs out to guest and the old session cannot replay", async ({
  page,
  context,
}) => {
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: "QA Member", exact: true })).toBeVisible();

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const live = (await context.cookies()).find((item) => item.name === "__Host-two_session");
  expect(live?.value).toBeTruthy();

  const homeUrl = `${stagingOrigin}/`;
  const guestHome = await signOutToHome(page, homeUrl);

  await expect(page).toHaveURL(homeUrl);
  await expect(await homeArrivalHeading(page, guestHome, "guest")).toBeVisible();
  await expect(page.getByTestId("join")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expect(page.getByTestId("signin")).toBeVisible();
  expect(
    (await context.cookies()).find((item) => item.name === "__Host-two_session"),
  ).toBeUndefined();

  await context.addCookies([
    {
      name: "__Host-two_session",
      value: live!.value,
      domain: live!.domain,
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  const home = await context.request.get("/", { maxRedirects: 0 });
  expect(home.status()).toBe(200);
  const homeHtml = await home.text();
  expect(homeHtml).toContain("Join with Discord");
  expect(homeHtml).not.toContain("QA Member");
  const profile = await context.request.get("/profile", { maxRedirects: 0 });
  expect(profile.status()).toBe(302);
  expect(profile.headers()["location"] ?? "").toContain("/auth/discord");
});
