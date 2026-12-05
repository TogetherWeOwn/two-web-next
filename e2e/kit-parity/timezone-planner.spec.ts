import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { KIT_ORIGIN } from "../kit-parity";

test("timezone planner keeps controls readable through focus and date validation", async ({
  page,
}) => {
  const response = await page.goto(
    `${KIT_ORIGIN}/tools/timezone-planner?date=2027-01-09&region=us-central&region=us-west&region=us-mountain&region=us-east`,
  );
  expect(response?.status()).toBe(200);
  expect(response?.headers()["x-two-renderer"]).toBe("kit");

  const planner = page.locator(".timezone-planner");
  const date = planner.locator("#planner-date");
  const copy = planner.getByRole("button", { name: "Copy full date and time" });
  const firstRegion = planner.getByRole("combobox", { name: "Player 1", exact: true });

  await expect(planner.locator("[data-overlap]")).toHaveText(
    "Sat, 8:00 PM CST – Sat, 11:00 PM CST",
  );
  await expect(planner.locator(".planner-local-times dd:visible")).toHaveCount(4);
  await expect(planner.locator(".planner-timestamps code")).toHaveCount(3);
  await expect(planner.getByRole("link", { name: "Join TWO Discord" })).toHaveAttribute(
    "href",
    "/join?source=seo_tool_timezone",
  );
  await expect(planner.getByRole("link", { name: "Browse events" })).toHaveAttribute(
    "href",
    "/events",
  );
  await expect(firstRegion).toHaveCSS("border-top-color", "rgb(133, 118, 107)");
  await expect(copy).toHaveCSS("color", "rgb(246, 241, 234)");
  const { violations } = await new AxeBuilder({ page })
    .include(".timezone-planner")
    .withRules(["color-contrast"])
    .analyze();
  expect(violations).toEqual([]);

  await firstRegion.focus();
  await page.keyboard.press("Tab");
  const secondRegion = planner.getByRole("combobox", { name: "Player 2", exact: true });
  await expect(secondRegion).toBeFocused();
  await expect(secondRegion).toHaveCSS("outline-width", "2px");
  await expect(secondRegion).toHaveCSS("outline-style", "solid");
  await expect(secondRegion).toHaveCSS("outline-color", "rgb(255, 156, 54)");

  await date.fill("");
  await date.press("Enter");
  await expect(date).toBeFocused();
  await expect(date).toHaveCSS("border-top-color", "rgb(255, 122, 107)");
  await expect(date).toHaveCSS("outline-style", "solid");
  await expect(date).toHaveCSS("outline-width", "2px");

  await page.emulateMedia({ forcedColors: "active" });
  await expect(date).toHaveCSS("border-top-style", "dashed");
  await expect(date).toHaveCSS("outline-style", "solid");
  await expect(date).toHaveCSS("outline-width", "2px");
});
