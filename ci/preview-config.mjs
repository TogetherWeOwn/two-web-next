import { readFileSync, writeFileSync } from "node:fs";
import { readWranglerConfig } from "./wrangler-config.mjs";

/**
 * A preview holds its own live hub, because no jobs Worker runs on staging. The
 * staging bot signs its posts with this key ID; the secret arrives separately.
 */
export function previewConfig(config, name, url) {
  const { routes, tail_consumers, ...rest } = config;
  return {
    ...rest,
    name,
    main: "../ci/preview-worker.mjs",
    workers_dev: true,
    vars: { ...config.vars, APP_URL: url, BOT_KEY_ID: "web-jobs-staging-v1" },
    durable_objects: { bindings: [{ name: "LIVE_HUB", class_name: "LiveHub" }] },
    exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
  };
}

if (process.argv[1]?.endsWith("preview-config.mjs")) {
  const [source, target, name, url] = process.argv.slice(2);
  const config = previewConfig(readWranglerConfig(readFileSync(source, "utf8")), name, url);
  writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
}
