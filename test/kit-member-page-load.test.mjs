import { afterEach, expect, it, vi } from "vitest";
import { error, redirect } from "../web/node_modules/@sveltejs/kit/src/exports/index.js";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { memberPageLoad } from "../web/src/lib/server/member-page";

afterEach(() => {
  __resetAlertRateLimitForTests();
  vi.restoreAllMocks();
});

const load = (run) => memberPageLoad("/profile", "request-1", run);

it("answers 503 and alerts when a member page cannot read its data", async () => {
  const alert = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    load(async () => {
      throw new Error("query timed out");
    }),
  ).rejects.toMatchObject({
    status: 503,
    body: { message: "Member data is temporarily unavailable." },
  });
  expect(alert).toHaveBeenCalled();
});

it.each([
  ["a redirect", () => redirect(302, "/auth/login"), { status: 302, location: "/auth/login" }],
  ["a not found answer", () => error(404, "Not found"), { status: 404 }],
])("passes %s through", async (_, answer, expected) => {
  await expect(load(async () => answer())).rejects.toMatchObject(expected);
});
