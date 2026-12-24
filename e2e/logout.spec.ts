import { test, expect, localOrigin } from "./fixtures";
import { joinFromHome } from "./join-flow";
import { homeArrivalHeading, signOutToHome } from "./staging/home-arrival";

test("sign out answers 303 to / as guest and the old session cannot replay", async ({
  page,
  context,
}) => {
  expect(await joinFromHome(page, context)).toBe(1);

  await page.goto("/profile");
  await expect(
    page.getByRole("heading", { name: "E2E Discord Member", exact: true }),
  ).toBeVisible();

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const live = (await context.cookies()).find((item) => item.name === "__Host-two_session");
  expect(live?.value).toBeTruthy();

  const logoutRequest = page.waitForRequest(
    (request) => request.url().endsWith("/logout") && request.method() === "POST",
  );
  const homeUrl = `${localOrigin}/`;
  const [guestHome] = await Promise.all([signOutToHome(page, homeUrl), logoutRequest]);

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
      domain: "localhost",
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
  expect(homeHtml).not.toContain("E2E Discord Member");
  const profile = await context.request.get("/profile", { maxRedirects: 0 });
  expect(profile.status()).toBe(302);
  expect(profile.headers()["location"] ?? "").toContain("/auth/discord");
});
