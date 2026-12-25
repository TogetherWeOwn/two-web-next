import { protectKitWorkerResponse } from "../../src/kit-worker-response";
import { inject } from "vitest";
import type {} from "./site-pages-context";
import type { Env } from "../../src/env";
import { worker } from "./cloudflare-workers";

interface KitServer {
  init(options: { env: object }): Promise<void>;
  respond(request: Request, options: object): Promise<Response>;
}

let started: Promise<KitServer> | undefined;

const server = () =>
  (started ??= (async () => {
    const { server } = (await import(/* @vite-ignore */ inject("kitApp"))) as { server: KitServer };
    await server.init({ env: {} });
    return server;
  })());

export const siteApp = {
  async fetch(
    request: Request,
    env: object = {},
    ctx?: Pick<ExecutionContext, "waitUntil"> &
      Partial<Pick<ExecutionContext, "passThroughOnException" | "props">>,
  ) {
    const kit = await server();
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
