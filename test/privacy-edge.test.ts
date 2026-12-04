import { expect, it } from "vitest";
import { isCleanPrivacyDocument } from "../src/privacy-edge-request";

const origin = "https://togetherweown.com";
const url = `${origin}/privacy`;

it("admits a clean anonymous privacy document navigation", () => {
  const headers = { accept: "text/html,*/*;q=0.8", "sec-fetch-mode": "navigate" };
  expect(isCleanPrivacyDocument(new Request(url, { headers }), origin)).toBe(true);
});

it.each([
  new Request(`${url}?source=campaign`),
  new Request(`${url}?`),
  new Request(`${origin}/privacy.md`),
  new Request(`${url}/__data.json`),
  new Request(url, { method: "HEAD" }),
  ...Object.entries({
    authorization: "Bearer fixture",
    cookie: "fixture=1",
    "if-none-match": '"fixture"',
    "sec-gpc": "1",
  }).map(([name, value]) => new Request(url, { headers: { [name]: value } })),
])("bypasses privacy cache for request variant %#", (request) => {
  expect(isCleanPrivacyDocument(request, origin)).toBe(false);
});
