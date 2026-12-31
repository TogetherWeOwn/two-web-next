import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readResponseJson } from "../lib/response-body.mjs";
import { JOBS_SCRIPT } from "./check-production-triggers.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

function releaseClasses() {
  const config = readWranglerConfig(readFileSync("wrangler.jobs.jsonc", "utf8"));
  const jobs = config.env?.production;
  if (jobs?.name !== JOBS_SCRIPT)
    throw new Error(`expected env.production.name to be ${JOBS_SCRIPT}`);
  // Wrangler inherits exports when the environment omits them. Renamed, deleted
  // and transferred classes can still have entries but no longer belong to Jobs.
  const exports = jobs.exports ?? config.exports ?? {};
  return Object.entries(exports)
    .filter(
      ([, entry]) =>
        entry.type === "durable-object" &&
        ["created", "expecting-transfer"].includes(entry.state ?? "created"),
    )
    .map(([name]) => name)
    .sort();
}

async function readNamespaces() {
  const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
  const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/durable_objects/namespaces`;
  const classes = [];
  const namespaceIds = new Set();
  let total;
  for (let page = 1; ; page++) {
    const response = await fetch(`${url}?per_page=1000&page=${page}`, {
      headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Cloudflare namespace list returned HTTP ${response.status}`);
    const data = await readResponseJson(response).catch(() => {
      throw new Error("unreadable Cloudflare namespace response");
    });
    if (data?.success !== true || !Array.isArray(data.result))
      throw new Error("Cloudflare did not return a namespace list");

    // A repeated row from another Worker can hide a Jobs namespace in the total.
    for (const ns of data.result) {
      if (typeof ns?.id !== "string" || !/^[0-9a-f]{32}$/i.test(ns.id))
        throw new Error(`missing or invalid Cloudflare namespace ID at page ${page}`);
      const id = ns.id.toLowerCase();
      if (namespaceIds.has(id)) throw new Error(`repeated Cloudflare namespace ID at page ${page}`);
      namespaceIds.add(id);
    }

    const info = data.result_info;
    total ??= info?.total_count;
    const seen = namespaceIds.size;
    if (
      !Number.isSafeInteger(total) ||
      info?.page !== page ||
      info.total_count !== total ||
      (info.count !== undefined && info.count !== data.result.length) ||
      seen > total ||
      (seen < total && !data.result.length) ||
      (info.total_pages !== undefined &&
        (seen === total ? page !== info.total_pages : page >= info.total_pages))
    )
      throw new Error(`incomplete Cloudflare namespace list at page ${page}`);

    for (const ns of data.result) {
      if (typeof ns?.script !== "string" || !ns.script.trim())
        throw new Error("Cloudflare namespace missing its script");
      if (
        ns.script !== JOBS_SCRIPT ||
        ns.preview !== undefined ||
        ns.dispatch_namespace !== undefined
      )
        continue;
      if (typeof ns.class !== "string" || !ns.class.trim())
        throw new Error("Cloudflare namespace missing its Jobs class");
      classes.push(ns.class);
    }
    if (seen === total) return { classes: classes.sort(), namespaceIds, pages: page };
  }
}

try {
  const release = releaseClasses();
  const first = await readNamespaces();
  const live = first.classes;
  if (!isDeepStrictEqual(release, live))
    throw new Error(
      `production has ${JSON.stringify(live)}, release declares ${JSON.stringify(release)}. Jobs rollback would be unsafe.`,
    );
  // Cloudflare paginates without a snapshot token. A replacement between pages
  // can leave the total unchanged and all IDs unique.
  if (first.pages > 1 && !isDeepStrictEqual(first, await readNamespaces()))
    throw new Error("Cloudflare namespace list changed between reads");
  console.log(`Jobs Durable Object classes match production: ${JSON.stringify(live)}`);
} catch (error) {
  console.error(`::error::Cannot verify Jobs Durable Object classes: ${error.message}`);
  process.exitCode = 1;
}
