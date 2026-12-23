import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { productionKitConfig } from "../ci/production-kit-config.mjs";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";

const source = readWranglerConfig(readFileSync("web/wrangler.production.jsonc", "utf8"));
const live = /^(?:GAMES?_|DEALS_|IGDB_|KIT_ROUTE_)/;
const uploaded = (vars: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(productionKitConfig({ ...source, vars }).vars).filter(([name]) =>
      live.test(name),
    ),
  );

// An omitted flag keeps its live value, so only an uploaded "false" can turn one off.
it.each(["true", "false"])(
  "uploads only the source-owned Games flags when filters are %s",
  (on) => {
    const vars = {
      ...source.vars,
      GAMES_FILTERS_ENABLED: on,
      DEALS_HUB_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
      GAME_RANKS_ENABLED: "true",
      GAME_REVIEWS_ENABLED: "true",
    };
    expect(uploaded(vars)).toEqual({ GAMES_INDEX_ENABLED: "true", GAMES_FILTERS_ENABLED: on });
  },
);
