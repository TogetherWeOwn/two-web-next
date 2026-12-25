import { expect, it } from "vitest";
import { QA_HEADER } from "../src/qa";
import site from "./helpers/site-app";
import { env } from "./helpers/member-data";

it.each([undefined, "true", "false"])(
  "serves session status and enforces the QA staging boundary with %s",
  async (flag) => {
    const credential = "synthetic-qa-proof".repeat(2);
    const bindings = { ...env, KIT_ROUTE_AUTH: flag, QA_AUTH_TOKEN: credential };
    const owner = flag === "false" ? null : "kit";
    for (const method of ["GET", "HEAD"]) {
      const status = await site.request("/auth/status", { method }, bindings);
      expect(status.status).toBe(200);
      expect(status.headers.get("x-two-renderer")).toBe(owner);
      if (method === "HEAD") expect(await status.text()).toBe("");
      else expect(await status.json()).toEqual({ authenticated: false });
    }
    const response = await site.request(
      "/auth/qa/qa-moderator",
      {
        method: "POST",
        headers: { origin: env.APP_URL, [QA_HEADER]: credential },
        body: "x".repeat(4097),
      },
      bindings,
    );
    expect(response.status).toBe(404);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("x-two-renderer")).toBe(owner);
  },
);
