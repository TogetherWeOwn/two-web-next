import { readFileSync, writeFileSync } from "node:fs";
import { publicAssetPaths } from "./kit-asset-routing.mjs";

const target = new URL("../src/public-asset-paths.json", import.meta.url);
const inventory = `${JSON.stringify(publicAssetPaths(), null, 2)}\n`;

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== inventory) {
    throw new Error("Public asset inventory out of date. Run node ci/build-public-assets.mjs");
  }
} else {
  writeFileSync(target, inventory);
}
