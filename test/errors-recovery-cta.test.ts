import { errorFixture } from "./helpers/error-response";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalErrorHandler, maintenanceHandler, rateLimitExceeded } from "../src/errors";
import type { Env } from "../src/env";

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_BOT_TOKEN: "fixture",
  SESSION_SECRET: "fixture-secret-longer-than-32-bytes",
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("recovery CTA fixtures must remain offline");
    }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function errors() {
  return errorFixture((c) => {
    if (c.req.path === "/429") return rateLimitExceeded(c);
    if (c.req.path === "/503") return maintenanceHandler()(c);
    return internalErrorHandler(new Error("private fixture details"), c);
  });
}

function assertInviteCta(html: string) {
  expect(html).toContain('data-testid="error-invite"');
  expect(html).toContain("Use the Discord invite instead");
  expect(html).toContain('href="/join"');
  expect(html).not.toContain("discord.gg");
  expect(html).not.toContain('data-testid="error-join"');
  expect(html).not.toContain('href="/auth/discord"');
}

describe("500/429 recovery CTAs lead to the join page like 503", () => {
  it("500 carries the error-invite CTA and no OAuth start", async () => {
    const response = await errors().request("/500", {}, env);
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain("Something broke on our side");
    assertInviteCta(html);
    expect(html).toContain('data-testid="error-home"');
  });

  it("429 carries the error-invite CTA and no OAuth start", async () => {
    const response = await errors().request("/429", {}, env);
    expect(response.status).toBe(429);
    const html = await response.text();
    expect(html).toContain("Slow down a little");
    assertInviteCta(html);
    expect(html).toContain('data-testid="error-home"');
  });

  it("503 unchanged: invite CTA, retry link, no OAuth start", async () => {
    const response = await errors().request("/503", {}, env);
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain("We will be right back");
    assertInviteCta(html);
    expect(html).toContain('data-testid="error-retry"');
  });

  it("500/429 never print an unusable configured invite", async () => {
    const bad = { ...env, DISCORD_INVITE_URL: "https://evil.test/steal" };
    for (const path of ["/500", "/429"]) {
      const html = await (await errors().request(path, {}, bad)).text();
      expect(html).toContain('data-testid="error-invite"');
      expect(html).toContain('href="/join"');
      expect(html).not.toContain("evil.test");
      expect(html).not.toContain('data-testid="error-join"');
      expect(html).not.toContain('href="/auth/discord"');
    }
  });
});
