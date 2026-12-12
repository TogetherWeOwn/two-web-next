import { test, expect } from "./fixtures";

const BLOCKED_CODE = "e2e-blocked-code";
const INVITE_URL = "https://discord.gg/e2e-never-follow";
const MEMBER_PUT =
  "PUT https://discord.com/api/v10/guilds/326474832151838730/members/900000000000001398";

test("bot-refused join renders the blocked copy with retry and invite, without signing in", async ({
  page,
  context,
}) => {
  const entry = await context.request.get("/join/discord", { maxRedirects: 0 });
  expect(entry.status()).toBe(302);
  const rawLocation = entry.headers()["location"];
  expect(rawLocation).toBeTruthy();
  const authorize = new URL(rawLocation!);
  expect(authorize.origin).toBe("https://discord.com");
  expect(authorize.pathname).toBe("/oauth2/authorize");
  expect(authorize.searchParams.get("client_id")).toBe("e2e-client");
  expect(authorize.searchParams.get("redirect_uri")).toBe(
    "https://next.togetherweown.com/join/callback",
  );
  expect(authorize.searchParams.get("scope")).toBe("identify guilds.join");
  const state = authorize.searchParams.get("state");
  expect(state).toBeTruthy();

  const callback = `/join/callback?code=${BLOCKED_CODE}&state=${encodeURIComponent(state!)}`;
  const response = await page.goto(callback);
  expect(response?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { name: "We couldn't add you automatically" }),
  ).toBeVisible();
  await expect(page.getByText("use the invite link below")).toBeVisible();
  const retry = page.getByTestId("recovery-retry");
  await expect(retry).toBeVisible();
  expect(await retry.getAttribute("href")).toBe("/join/discord");
  const invite = page.getByTestId("recovery-invite");
  await expect(invite).toBeVisible();
  expect(await invite.getAttribute("href")).toBe(INVITE_URL);
  for (const other of [
    "Join cancelled",
    "Discord is unreachable",
    "Join approval expired",
    "Join link expired",
  ]) {
    await expect(page.getByText(other)).toHaveCount(0);
  }

  expect(
    (await context.cookies()).find((item) => item.name === "__Host-two_session"),
  ).toBeUndefined();
  const home = await context.request.get("/", { maxRedirects: 0 });
  expect(home.status()).toBe(200);
  const homeHtml = await home.text();
  expect(homeHtml).toContain("Join with Discord");
  expect(homeHtml).not.toContain("E2E Discord Member");
  const profile = await context.request.get("/profile", { maxRedirects: 0 });
  expect(profile.status()).toBe(302);
  expect(profile.headers()["location"] ?? "").toContain("/auth/discord");

  const network = await context.request.get("/__e2e/network", { maxRedirects: 0 });
  expect(await network.json()).toMatchObject({
    outbound: expect.arrayContaining([MEMBER_PUT]),
  });
});
