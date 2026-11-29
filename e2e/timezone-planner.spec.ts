import { expect, test } from "@playwright/test";

test("shares four regions and copies Discord timestamps without a network request", async ({
  page,
}) => {
  await page.addInitScript(`Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text) => {
      if (window.__plannerDenyCopy) throw new Error("Clipboard unavailable");
      window.__plannerCopy = text;
    } }
  })`);
  const response = await page.goto(
    "/tools/timezone-planner?date=2027-01-09&region=us-central&region=uk",
  );
  expect(response?.status()).toBe(200);
  expect(await response?.headerValue("set-cookie")).toBeNull();
  await expect(page.getByText("No shared evening on this date.", { exact: false })).toBeVisible();

  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.getByLabel("Player 2").selectOption("us-east");
  await page.getByLabel("Player 3 (optional)").selectOption("us-west");
  await page.getByLabel("Player 4 (optional)").selectOption("us-mountain");
  await expect(page.getByText("Sat, 8:00 PM CST – Sat, 11:00 PM CST")).toBeVisible();
  await page.getByLabel("Start time").selectOption("1799524800");
  await expect(page.getByText("Sat, 3:00 PM EST", { exact: true })).toBeVisible();
  for (const [label, code] of [
    ["Copy full date and time", "<t:1799524800:F>"],
    ["Copy relative time", "<t:1799524800:R>"],
    ["Copy short time", "<t:1799524800:t>"],
  ]) {
    await page.getByRole("button", { name: label }).click();
    await expect.poll(() => page.evaluate("window.__plannerCopy")).toBe(code);
  }
  await page.getByRole("button", { name: "Copy squad link" }).click();
  const share = page.url();
  await expect.poll(() => page.evaluate("window.__plannerCopy")).toBe(share);
  expect(new URL(share).searchParams.getAll("region")).toEqual([
    "us-central",
    "us-east",
    "us-west",
    "us-mountain",
  ]);
  await page.evaluate("window.__plannerDenyCopy = true");
  await page.getByRole("button", { name: "Copy squad link" }).click();
  await expect(page.getByLabel("Squad link")).toHaveValue(share);
  await expect(page.getByText("Clipboard unavailable.", { exact: false })).toBeVisible();
  expect(requests).toEqual([]);

  await page.reload();
  await expect(page.getByLabel("Player 4 (optional)")).toHaveValue("us-mountain");
  await expect(page.getByLabel("Start time")).toHaveValue("1799524800");
  await expect(page.getByRole("link", { name: "Join TWO Discord" })).toHaveAttribute(
    "href",
    "/join?source=seo_tool_timezone",
  );
});
