import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env } from "./helpers/member-data";
import { buildSecurityTxt } from "../src/security-txt";

it.each(["GET", "HEAD"])("keeps the security contact and cache policy on %s", async (method) => {
  const response = await site.request("/.well-known/security.txt", { method }, env);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-two-renderer")).toBe("kit");
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.text()).toBe(method === "HEAD" ? "" : buildSecurityTxt(env.APP_URL));
});
