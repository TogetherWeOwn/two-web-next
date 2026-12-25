import { expect, it } from "vitest";
import { html } from "../bin/smoke.mjs";
import app from "./app";

const env = {
  APP_URL: "https://next.example.test",
  SESSION_SECRET: "test-session-secret-32-bytes-long",
};
const patterns = new Map(html as [string, RegExp][]);

// The smoke tests use sample pages, so a renamed heading would first fail during a release.
it.each(["/about", "/faq", "/rules", "/privacy"])(
  "%s contains the text the release smoke check looks for",
  async (path) => {
    const response = await app.request(path, {}, env);
    expect(await response.text()).toMatch(patterns.get(path)!);
  },
);

it("still accepts the Privacy page of the release before this one", () => {
  expect("<h1>Privacy policy</h1>").toMatch(patterns.get("/privacy")!);
});
