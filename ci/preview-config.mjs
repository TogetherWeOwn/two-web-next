// Writes the config for a PR preview: the staging Kit config as its own Worker on
// workers.dev. No custom domain and no Tail consumer, so a preview never takes the
// staging host or pages anyone. It shares the staging database and queues.
import { readFileSync, writeFileSync } from "node:fs";
import { readWranglerConfig } from "./wrangler-config.mjs";

export function previewConfig(config, name, url) {
  const { routes, tail_consumers, ...rest } = config;
  return { ...rest, name, workers_dev: true, vars: { ...config.vars, APP_URL: url } };
}

if (process.argv[1]?.endsWith("preview-config.mjs")) {
  const [source, target, name, url] = process.argv.slice(2);
  const config = previewConfig(readWranglerConfig(readFileSync(source, "utf8")), name, url);
  writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
}
