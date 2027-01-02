import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { auditDatabaseOptions, auditDatabaseUrl } from "./a11y-policy.mjs";
import { auditFixtureState, auditReadDatabase } from "./a11y-read-models";
import { A11Y_OPS_CONTROL_TOKEN } from "./a11y-cases.mjs";
import { withEnv } from "cloudflare:workers";
import worker from "../src/worker";
import type { JobsEnv } from "../src/env";
import { auditErrorPages } from "./a11y-errors";
import { requestContext } from "../src/http/context";
import { requestReference } from "../src/http/request-observation";
import { protectKitWorkerResponse } from "../src/kit-worker-response";
import { adminSchema, schema } from "../src/db/index";
import type { Env } from "../src/env";
import { createPostgresSessionStore, type Sql } from "../src/sessions";
import { noHiddenMembers } from "../test/helpers/bot-reads";

export default {
  async fetch(
    request: Request,
    env: Env & { A11Y_DATABASE_URL: string; A11Y_SCHEMA: string; A11Y_CI: string },
    ctx: ExecutionContext,
  ) {
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (
        url === "https://ops-audit.invalid/ops/config" &&
        init?.method === "GET" &&
        new Headers(init.headers).get("authorization") === `Bearer ${A11Y_OPS_CONTROL_TOKEN}`
      ) {
        const state = request.headers.get("x-a11y-ops-state");
        if (state === "unavailable") return new Response(null, { status: 503 });
        return Response.json({
          epoch: 98741,
          overrides: state === "empty" ? {} : { TWO_AUTOMOD_MENTION_LIMIT: "7" },
          baseline: state === "empty" ? {} : { TWO_AUTOMOD_MENTION_LIMIT: "5" },
          enforcement: "pending",
        });
      }
      throw new Error("Outbound HTTP is disabled in the local audit worker");
    };
    if (!/^w15_[a-f0-9]{32}$/.test(env.A11Y_SCHEMA))
      throw new Error("Invalid isolated fixture schema");
    const readState = auditFixtureState(request.headers.get("x-a11y-read-state"));
    const url = auditDatabaseUrl(env.A11Y_DATABASE_URL, env.A11Y_CI === "true");
    const options = auditDatabaseOptions(url, env.A11Y_SCHEMA);
    const client = postgres(url.href, options);
    const sessionClient = postgres(url.href, options);
    try {
      const bindings = {
        ...env,
        OPS_CONTROL_TOKEN: A11Y_OPS_CONTROL_TOKEN,
        BOT_ENDPOINT_URL: "https://ops-audit.invalid",
        FREEZE_BANNER_ENABLED:
          request.headers.get("x-a11y-freeze-banner") === "true" ? "true" : "false",
        A11Y_READ_STATE: readState,
        ADMIN_DB: auditReadDatabase(
          drizzle(client, { schema: { ...schema, ...adminSchema } }),
          readState,
        ),
        BOT_READS: noHiddenMembers(env.DISCORD_GUILD_ID),
        SESSION_STORE: createPostgresSessionStore(sessionClient as unknown as Sql),
        DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
      };
      return await withEnv(bindings, async () => {
        const render = auditErrorPages[new URL(request.url).pathname];
        if (request.method !== "GET" || !render)
          return worker.fetch(request, bindings as unknown as JobsEnv, ctx);
        // Initializing the adapter installs the shared Svelte renderer.
        await worker.fetch(
          new Request(new URL("/version", request.url)),
          bindings as unknown as JobsEnv,
          ctx,
        );
        const context = requestContext(request, { env: bindings });
        context.set("requestId", requestReference(request));
        return protectKitWorkerResponse(request, await render(context), bindings);
      });
    } finally {
      await Promise.all([client.end(), sessionClient.end()]);
    }
  },
};
