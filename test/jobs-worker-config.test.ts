import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import { STAGING_APP_URL, qaEnabled } from "../src/qa";

const PRODUCTION_APP_URL = "https://togetherweown.com";

const read = (path: string) => readFileSync(path, "utf8");
const jobs = readWranglerConfig(read("wrangler.jobs.jsonc"));
const kit = readWranglerConfig(read("web/wrangler.jsonc"));
const stagingKit = readWranglerConfig(read("web/wrangler.staging.jsonc"));
const main = readWranglerConfig(read("wrangler.jsonc"));
const jobsEntry = read("src/jobs-worker.ts");

const queueNames = (
  config: { queues?: { producers?: { queue: string }[]; consumers?: { queue: string }[] } },
  key: "producers" | "consumers",
) => (config.queues?.[key] ?? []).map((entry) => entry.queue);
const bindings = (config: { queues?: { producers?: { binding: string }[] } }) =>
  (config.queues?.producers ?? []).map((entry) => entry.binding);
const hyperdriveId = (config: { hyperdrive?: { binding: string; id: string }[] }) => {
  const databases = config.hyperdrive?.filter((entry) => entry.binding === "DB");
  expect(databases).toHaveLength(1);
  return databases?.[0]?.id;
};

describe("jobs Worker config (wrangler.jobs.jsonc)", () => {
  it("is the jobs-only entry with no fetch handler", () => {
    expect(jobs.name).toBe("two-web-jobs");
    expect(jobs.main).toBe("src/jobs-worker.ts");
    expect(jobsEntry).toMatch(
      /observeJobsHandler\("queue", env\.CF_VERSION_METADATA, \(\) => handleQueue\(batch, env, ctx\)\)/,
    );
    expect(jobsEntry).toMatch(
      /observeJobsHandler\("scheduled", env\.CF_VERSION_METADATA, \(\) =>\s+handleScheduled\(controller, env\)/,
    );
    expect(jobsEntry).toMatch(
      /ctx\.waitUntil\(catalogJob\("igdb", handleIgdbScheduled\(controller, env\)\)\)/,
    );
    expect(jobsEntry).toMatch(
      /ctx\.waitUntil\(catalogJob\("deals", handleDealsScheduled\(controller, env\)\)\)/,
    );
    expect(jobsEntry).not.toMatch(/^\s*fetch\s*:/m);
  });

  it("owns both staging consumers and both crons; the web Worker only produces", () => {
    expect(main.name).toBe(stagingKit.name);
    expect(jobs.workers_dev).toBe(false);
    expect(jobs.routes).toBeUndefined();
    expect(jobs.triggers?.crons).toEqual([RECONCILE_CRON, PRUNE_CRON]);
    expect(queueNames(jobs, "producers")).toEqual(queueNames(main, "producers"));
    expect(bindings(jobs)).toEqual(["SYNC_EVENT_QUEUE", "INTERNAL_ACTION_QUEUE"]);
    expect(queueNames(jobs, "consumers")).toEqual(["two-sync-event", "two-internal-action"]);
    expect(queueNames(main, "consumers")).toEqual([]);
    expect(queueNames(stagingKit, "producers")).toEqual(queueNames(main, "producers"));
    expect(queueNames(stagingKit, "consumers")).toEqual([]);
    expect(main.triggers?.crons).toEqual([]);
    expect(stagingKit.triggers?.crons).toEqual([]);
  });

  it("keeps staging placement, tail paging and consumer backstops on the jobs Worker", () => {
    expect(jobs.placement).toMatchObject({ region: "aws:us-east-1" });
    expect(jobs.tail_consumers).toEqual([{ service: "two-web-next-alerts" }]);
    expect(jobs.queues?.consumers).toEqual([
      { queue: "two-sync-event", max_retries: 10, max_batch_size: 10, max_batch_timeout: 5 },
      {
        queue: "two-internal-action",
        max_retries: 10,
        max_batch_size: 10,
        max_batch_timeout: 5,
      },
    ]);
    expect(jobs.vars?.APP_URL).toBe(STAGING_APP_URL);
    expect(jobs.vars?.GAME_EXTRAS_ENABLED).toBe("true");
    expect(stagingKit.vars?.GAME_EXTRAS_ENABLED).toBe("true");
    expect(jobs.vars?.DISCORD_GUILD_ID).toBe(stagingKit.vars?.DISCORD_GUILD_ID);
    expect(jobs.vars?.GDA_ENABLED).toBe("false");
    expect(jobs.vars).not.toHaveProperty("DISCORD_MODERATOR_ROLE_IDS");
    for (const secret of ["DISCORD_BOT_TOKEN", "GDA_API_URL", "GDA_API_KEY"]) {
      expect(jobs.vars).not.toHaveProperty(secret);
    }
    expect(hyperdriveId(jobs)).toBe(hyperdriveId(main));
  });

  it("preview env consumes its own queues on the staging Hyperdrive, paging nothing", () => {
    const preview = jobs.env?.preview;
    expect(preview?.name).toBe("two-web-jobs-preview");
    expect(preview?.workers_dev).toBe(false);
    expect(preview?.preview_urls).toBe(false);
    expect(preview?.routes).toBeUndefined();
    expect(preview?.triggers?.crons).toEqual([RECONCILE_CRON]);
    const produced = queueNames(preview ?? {}, "producers");
    expect(produced).toEqual(queueNames(preview ?? {}, "consumers"));
    expect(produced).toHaveLength(2);
    for (const queue of produced) expect(queueNames(jobs, "consumers")).not.toContain(queue);
    expect(hyperdriveId(preview ?? {})).toBe(hyperdriveId(main));
    expect(String(preview?.vars?.APP_URL)).toMatch(/\.invalid$/);
    expect(qaEnabled(String(preview?.vars?.APP_URL), "any-token")).toBe(false);
    expect(preview?.vars).not.toHaveProperty("DISCORD_GUILD_ID");
    expect(preview?.vars?.APP_URL).not.toBe(STAGING_APP_URL);
  });
});

describe("production jobs split (wrangler.jobs.jsonc env.production)", () => {
  const production = jobs.env?.production;
  const webProduction = main.env?.production;
  const productionKit = readWranglerConfig(read("web/wrangler.production.jsonc"));

  it("refreshes the verified Steam launch catalog on the production cron owner", () => {
    expect(production?.vars?.IGDB_GAMES_ENABLED).toBe("true");
    expect(production?.vars?.DEALS_HUB_ENABLED).toBe("true");
    const stagingSteam = JSON.parse(jobs.vars.DEALS_PRODUCT_MAP).steam;
    const productionMap = JSON.parse(production?.vars?.DEALS_PRODUCT_MAP ?? "{}");
    expect(stagingSteam["1091500"]).toBe(1877);
    expect(productionMap.steam).toEqual(stagingSteam);
    expect(Object.keys(productionMap).sort()).toEqual(["indiegala", "steam"]);
  });

  it("is a routeless production Worker that owns both production crons", () => {
    expect(production?.name).toBe("two-web-jobs-production");
    expect(webProduction?.name).toBe("two-web-next-production");
    expect(productionKit.name).toBe(webProduction?.name);
    expect(production?.workers_dev).toBe(false);
    expect(production?.preview_urls).toBe(false);
    expect(production?.routes).toBeUndefined();
    expect(production?.triggers?.crons).toEqual([RECONCILE_CRON, PRUNE_CRON]);
    expect(webProduction?.triggers?.crons).toEqual([]);
  });

  it("consumes exactly the production queues with the staging backstops", () => {
    const produced = queueNames(production ?? {}, "producers");
    expect(produced).toEqual(queueNames(production ?? {}, "consumers"));
    expect([...produced].sort()).toEqual([
      "two-web-next-production-internal-action",
      "two-web-next-production-sync-event",
    ]);
    expect(bindings(production ?? {})).toEqual(["SYNC_EVENT_QUEUE", "INTERNAL_ACTION_QUEUE"]);
    expect(production?.queues?.consumers).toEqual([
      {
        queue: "two-web-next-production-sync-event",
        max_retries: 10,
        max_batch_size: 10,
        max_batch_timeout: 5,
      },
      {
        queue: "two-web-next-production-internal-action",
        max_retries: 10,
        max_batch_size: 10,
        max_batch_timeout: 5,
      },
    ]);
    expect(queueNames(webProduction ?? {}, "consumers")).toEqual([]);
    for (const web of [webProduction, productionKit]) {
      expect(web.queues?.producers).toHaveLength(produced.length);
      expect(web.queues?.producers).toEqual(expect.arrayContaining(production.queues.producers));
    }
  });

  it("keeps production queues, database and paging disjoint from staging", () => {
    const produced = queueNames(production ?? {}, "consumers");
    for (const queue of produced) {
      expect(queueNames(jobs, "consumers")).not.toContain(queue);
      expect(queueNames(jobs.env?.preview ?? {}, "consumers")).not.toContain(queue);
    }
    expect(production?.hyperdrive).toHaveLength(1);
    expect(productionKit.hyperdrive).toEqual(webProduction?.hyperdrive);
    expect(hyperdriveId(production ?? {})).toBe(hyperdriveId(webProduction ?? {}));
    expect(hyperdriveId(production ?? {})).not.toBe(hyperdriveId(main));
    expect(production?.tail_consumers).toEqual([{ service: "two-web-next-alerts-production" }]);
    expect(production?.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
  });

  it("carries only the production APP_URL, so QA stays off and secrets stay out", () => {
    expect(webProduction?.vars?.APP_URL).toBe(PRODUCTION_APP_URL);
    expect(production?.vars?.APP_URL).toBe(PRODUCTION_APP_URL);
    expect(production?.vars?.GAME_EXTRAS_ENABLED).toBe("true");
    expect(qaEnabled(String(production?.vars?.APP_URL), "any-token")).toBe(false);
    expect(production?.vars?.DISCORD_GUILD_ID).toBe(webProduction?.vars?.DISCORD_GUILD_ID);
    expect(production?.vars?.DISCORD_GUILD_ID).not.toBe(jobs.vars?.DISCORD_GUILD_ID);
    expect(production?.vars?.GDA_ENABLED).toBe("false");
    // Removing the var would keep the deployed value (keep_vars), not turn cleanup off.
    expect(production?.vars?.ACCOUNT_GAME_RETENTION_ENABLED).toBe("false");
    expect(production?.vars).not.toHaveProperty("DISCORD_BOT_TOKEN");
    expect(production?.vars).not.toHaveProperty("GDA_API_URL");
    expect(production?.vars).not.toHaveProperty("GDA_API_KEY");
    expect(production?.vars).not.toHaveProperty("DISCORD_MODERATOR_ROLE_IDS");
    expect(production?.vars).not.toHaveProperty("BOT_ENDPOINT_URL");
    expect(production?.vars).not.toHaveProperty("BOT_KEY_ID");
    expect(production?.vars).not.toHaveProperty("BOT_SHARED_SECRET");
    expect(production?.vars).not.toHaveProperty("QA_AUTH_TOKEN");
  });

  it("leaves every web-family config produce-only, including future Kit production", () => {
    const files = readdirSync("web").filter((name) => /^wrangler.*\.jsonc$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const config = readWranglerConfig(read(`web/${name}`));
      expect(queueNames(config, "consumers"), name).toEqual([]);
      expect(config.triggers?.crons ?? [], name).toEqual([]);
      const envs: Record<
        string,
        { queues?: { consumers?: { queue: string }[] }; triggers?: { crons?: string[] } }
      > = config.env ?? {};
      for (const [envName, environment] of Object.entries(envs)) {
        expect(queueNames(environment, "consumers"), `${name} env.${envName}`).toEqual([]);
        expect(environment.triggers?.crons ?? [], `${name} env.${envName}`).toEqual([]);
      }
    }
  });
});

describe("Kit preview Worker config (web/wrangler.jsonc)", () => {
  it("is a workers.dev preview with no route, consumer or cron", () => {
    expect(kit.name).toBe("two-web-next-kit-preview");
    expect(kit.main).toBeUndefined();
    expect(kit.assets?.directory).toBeUndefined();
    expect(kit.workers_dev).toBe(true);
    expect(kit.preview_urls).toBe(false);
    expect(kit.routes).toBeUndefined();
    expect(kit.triggers).toBeUndefined();
    expect(kit.queues?.consumers).toBeUndefined();
    expect(kit.tail_consumers).toBeUndefined();
    expect(queueNames(kit, "producers")).toEqual(queueNames(jobs.env?.preview ?? {}, "producers"));
    expect(bindings(kit)).toEqual(["SYNC_EVENT_QUEUE", "INTERNAL_ACTION_QUEUE"]);
    expect(kit.assets).toMatchObject({ binding: "ASSETS", run_worker_first: true });
  });

  it("reads staging data without secrets, so sign-in fails closed and QA stays off", () => {
    expect(hyperdriveId(kit)).toBe(hyperdriveId(main));
    const host = new URL(String(kit.vars?.APP_URL)).hostname;
    expect(host).toMatch(/\.workers\.dev$/);
    expect(String(kit.vars?.APP_URL)).not.toBe(STAGING_APP_URL);
    expect(qaEnabled(String(kit.vars?.APP_URL), "any-token")).toBe(false);
  });
});
