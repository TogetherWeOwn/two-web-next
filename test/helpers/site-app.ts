import { protectKitWorkerResponse } from "../../src/kit-worker-response";
import type { Env } from "../../src/env";
import { worker } from "./cloudflare-workers";

export const siteApp = {
  async fetch(
    request: Request,
    env: object = {},
    ctx?: Pick<ExecutionContext, "waitUntil"> &
      Partial<Pick<ExecutionContext, "passThroughOnException" | "props">>,
  ) {
    // Resolve the initialized server from Vitest's current module cache. After
    // resetModules, an older renderer would load layouts from a new Svelte runtime.
    const { server: kit } = await import("./kit-server");
    const response = await worker.run({ env: env as Env, ctx }, () =>
      kit.respond(request, { getClientAddress: () => "192.0.2.1" }),
    );
    return protectKitWorkerResponse(request, response, env as Env);
  },
  request(
    input: string | Request | URL,
    init?: RequestInit,
    env?: object,
    ctx?: Pick<ExecutionContext, "waitUntil"> &
      Partial<Pick<ExecutionContext, "passThroughOnException" | "props">>,
  ) {
    const url =
      typeof input === "string"
        ? new URL(input, (env as Env | undefined)?.APP_URL ?? "http://localhost")
        : input;
    return siteApp.fetch(url instanceof Request && !init ? url : new Request(url, init), env, ctx);
  },
};

export default siteApp;
