// route-inventory: GET /tools/timezone-planner
// route-inventory: GET /tools/timezone-planner.md
import { describe, expect, it } from "vitest";
import app from "../src/index";
import { PLANNER_CANONICAL } from "../src/seo";
import {
  OPEN_LOBBY_EXAMPLE,
  PLANNER_MARKDOWN,
  PLANNER_PATH,
  plannerPath,
} from "../src/timezone-planner";

const env = { APP_URL: "https://next.example.test" };

describe("planner SSR and discovery", () => {
  it("renders a shared plan, public metadata and conversion links without cookies", async () => {
    const response = await app.request(
      new URL(plannerPath(OPEN_LOBBY_EXAMPLE), env.APP_URL),
      {},
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await response.text();
    expect(html).toContain(`rel="canonical" href="${PLANNER_CANONICAL}"`);
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('href="/join?source=seo_tool_timezone"');
    expect(html).toContain(`href="${PLANNER_MARKDOWN}"`);
    expect(html).toContain("Sat, 3:00 PM EST");
    expect(html).not.toMatch(/1998|Sunday Squad/);
    const schema = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)?.[1];
    expect(JSON.parse(schema ?? "null")).toMatchObject({
      "@type": "WebApplication",
      applicationCategory: "UtilitiesApplication",
      operatingSystem: "Any",
      isAccessibleForFree: true,
      publisher: { "@id": "https://togetherweown.com/#organization" },
    });
    const description = /name="description" content="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(description.length).toBeGreaterThanOrEqual(120);
    expect(description.length).toBeLessThanOrEqual(155);
  });

  it("serves the Markdown alternate with a validator and lists it in llms.txt", async () => {
    const response = await app.request(env.APP_URL + PLANNER_MARKDOWN, {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("etag")).toBeTruthy();
    expect(await response.text()).toContain("20:00 UTC · 3:00 PM EST");
    const llms = await app.request(`${env.APP_URL}/llms.txt`, {}, env);
    expect(await llms.text()).toContain(
      `(${env.APP_URL}${PLANNER_PATH}): Compare two to four gaming time zones and copy Discord timestamps. Markdown: ${env.APP_URL}${PLANNER_MARKDOWN}`,
    );
  });
});
