import { expect, test } from "./fixtures";

// The planner island hides its submit button after hydration; assert the no-JS fallback.
test.use({ javaScriptEnabled: false });

test("Hono fallback actions keep Ember contrast", async ({ page }, testInfo) => {
  const states = [
    {
      name: "404",
      path: "/missing-page-for-palette-review",
      status: 404,
      action: page.getByTestId("error-join"),
    },
    {
      name: "planner",
      path: "/tools/timezone-planner?date=2030-07-06",
      status: 200,
      action: page.getByRole("button", { name: "Update planner" }),
    },
  ];

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    for (const { name, path, status, action } of states) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(status);
      await expect(action).toBeVisible();
      await expect(action).toHaveCSS(
        "background-image",
        "linear-gradient(135deg, rgb(255, 170, 71), rgb(255, 156, 54))",
      );
      await expect(action).toHaveCSS("background-color", "rgb(255, 156, 54)");
      await expect(action).toHaveCSS("color", "rgb(29, 11, 0)");
      const label = `hono-review-fallback-${name}-${viewport.width}`;
      const screenshot = testInfo.outputPath(`${label}.png`);
      await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
      await testInfo.attach(label, { path: screenshot, contentType: "image/png" });
    }
  }
});
