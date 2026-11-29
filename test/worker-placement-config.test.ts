import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error Standalone CI tooling has no declaration file.
import { readWranglerConfig } from "../ci/wrangler-config.mjs";

// The staging and production web Workers run near their PlanetScale databases
// in us-east-1 to shorten Hyperdrive round trips.
const main = readWranglerConfig(readFileSync("wrangler.jsonc", "utf8")) as {
  placement?: unknown;
  hyperdrive?: { binding: string; id: string }[];
  env?: {
    production?: {
      placement?: unknown;
      hyperdrive?: { binding: string; id: string }[];
    };
  };
};
const kitProduction = readWranglerConfig(readFileSync("web/wrangler.production.jsonc", "utf8")) as {
  placement?: unknown;
};

describe("Worker placement (wrangler.jsonc)", () => {
  it("binds the bot-reader Hyperdrive separately in staging and production", () => {
    expect(main.hyperdrive).toContainEqual({
      binding: "BOT_DB",
      id: "63e6e86a91cb4e40b3ee54f459c8b450",
    });
    expect(main.env?.production?.hyperdrive).toContainEqual({
      binding: "BOT_DB",
      id: "14c00d84d1d446c1b117861f3b49473f",
    });
  });

  it("places the staging Worker in the AWS region of its PlanetScale database", () => {
    expect(main.placement).toEqual({ region: "aws:us-east-1" });
  });

  it("places both production web configs in the same AWS region as staging", () => {
    expect(main.env?.production?.placement).toEqual({ region: "aws:us-east-1" });
    expect(kitProduction.placement).toEqual(main.env?.production?.placement);
  });
});
