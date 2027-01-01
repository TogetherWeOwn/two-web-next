import { expect, it, vi } from "vitest";
import retained from "./app";
import { env } from "./helpers/member-data";

it("keeps Game Picker renderable across Worker fixture resets", async () => {
  async function version(app: typeof retained, tag: string) {
    const response = await app.request("/version", {}, { ...env, CF_VERSION_METADATA: { tag } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sha: tag, deployedAt: null });
  }

  await Promise.all([version(retained, "a".repeat(40)), version(retained, "b".repeat(40))]);
  // Leave the layout unloaded until the retained server has crossed both resets.
  let fresh = retained;
  for (const [left, right] of [
    ["c", "d"],
    ["e", "f"],
  ] as const) {
    vi.resetModules();
    fresh = (await import("./app")).default;
    await Promise.all([version(retained, left.repeat(40)), version(fresh, right.repeat(40))]);
  }

  for (const [name, app] of Object.entries({ retained, fresh })) {
    const page = await app.request("/tools/game-picker", {}, env);
    expect.soft(page.status, name).toBe(200);
    expect.soft(await page.text(), name).toContain("<h1>Game Picker</h1>");
  }
});
