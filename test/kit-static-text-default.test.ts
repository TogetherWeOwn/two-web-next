// route-inventory: GET /tools/timezone-planner.md
import { describe, expect, it } from "vitest";
import site from "./helpers/site-app";
import { env } from "./helpers/member-data";

const markdown = [
  "/llms.txt",
  "/about.md",
  "/faq.md",
  "/rules.md",
  "/privacy.md",
  "/terms.md",
  "/join.md",
  "/tools/crossplay-checker.md",
  "/tools/timezone-planner.md",
];

async function read(path: string, method: string, etag?: string) {
  const headers = new Headers({ cookie: "web_session=synthetic" });
  if (etag) headers.set("if-none-match", etag);
  const response = await site.request(path, { method, headers }, env);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.get("x-two-renderer")).toBe("kit");
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    cache: response.headers.get("cache-control"),
    location: response.headers.get("location"),
    etag: response.headers.get("etag"),
    body: await response.text(),
  };
}

describe("static text and vanity redirects on the installed Kit hook", () => {
  it.each(markdown)("keeps %s validators and bodies", async (path) => {
    const current = await read(path, "GET");
    expect(current.status).toBe(200);
    expect(current.type).toBe("text/markdown; charset=utf-8");
    expect(current.cache).toBe("public, max-age=3600");
    expect(current.etag).toBeTruthy();
    expect(current.body.length).toBeGreaterThan(0);
    const head = await read(path, "HEAD");
    expect(head).toEqual({ ...current, body: "" });
    for (const method of ["GET", "HEAD"]) {
      const cached = await read(path, method, current.etag!);
      expect(cached).toMatchObject({ status: 304, body: "", etag: current.etag });
    }
  });
  it.each(["/login?next=%2Fevents", "/discord", "/community"])(
    "keeps the redirect target and privacy for %s",
    async (path) => {
      for (const method of ["GET", "HEAD"]) {
        const current = await read(path, method);
        expect(current).toMatchObject({ status: 302, body: "", cache: "no-store, private" });
        expect(current.location).toBeTruthy();
      }
    },
  );
});
