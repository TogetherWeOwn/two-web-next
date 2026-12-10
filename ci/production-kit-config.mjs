// Writes the config the production Kit upload uses: the reviewed source contract
// (web/wrangler.production.jsonc) minus the vars the live Worker owns.
// keep_vars: true makes Wrangler inherit those from the version being replaced,
// so a deploy changes code and never flips a route-family or catalog flag.
import { readFileSync, writeFileSync } from "node:fs";
import { readWranglerConfig } from "./wrangler-config.mjs";

// GAMES_INDEX_ENABLED is source-owned: the reviewed config opens the /games browse page.
const liveOwned =
  /^(?:KIT_ROUTE_.+|DEALS_.+|GAMES_(?!INDEX_ENABLED$).+|DISCORD_LIVE_SOCKET_ENABLED|GAME_EXTRAS_ENABLED|GAME_RANKS_ENABLED|GAME_REVIEWS_ENABLED|IGDB_GAMES_ENABLED)$/;

export function productionKitConfig(config) {
  if (config.keep_vars !== true) throw new Error("The production Kit config must keep_vars.");
  const vars = Object.fromEntries(
    Object.entries(config.vars ?? {}).filter(([name]) => !liveOwned.test(name)),
  );
  return { ...config, vars };
}

if (process.argv[1]?.endsWith("production-kit-config.mjs")) {
  const [source, target] = process.argv.slice(2);
  const config = productionKitConfig(readWranglerConfig(readFileSync(source, "utf8")));
  writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
}
