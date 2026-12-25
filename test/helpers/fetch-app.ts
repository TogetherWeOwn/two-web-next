import { decideRoute, KIT_PUBLIC_TOOLS_FAMILY } from "../../src/route-ownership";
import { siteApp } from "./site-app";
import type { Env } from "../../src/env";
import app from "../../src/index";

export type AppFetch = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

type FetchTarget =
  | [ctx?: Parameters<typeof app.fetch>[2]]
  | [ctx: ExecutionContext, candidate: AppFetch];

// A built Worker needs a context; Hono fixtures can keep their context-free path.
export async function fetchApp(
  request: Request,
  env: Env,
  ...target: FetchTarget
): Promise<Response> {
  if (target.length === 2) return target[1](request, env, target[0]);
  if (isPageRequest(request)) return siteApp.fetch(request, env, target[0]);
  return app.fetch(request, env, target[0]);
}

export function requestApp(
  input: string | Request,
  init: RequestInit | undefined,
  env: Env,
  ...target: FetchTarget
): Promise<Response> {
  const url =
    typeof input === "string" && input.startsWith("/") ? new URL(input, env.APP_URL) : input;
  const request = url instanceof Request && !init ? url : new Request(url, init);
  return fetchApp(request, env, ...target);
}

const fixtureContext = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

export function fetchAppPath(path: string, init: RequestInit | undefined, env: Env) {
  const url = path.startsWith("/") ? new URL(path, env.APP_URL) : path;
  return fetchApp(new Request(url, init), env, fixtureContext);
}

export function isPageRequest(request: Request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const path = new URL(request.url).pathname;
  return (
    !!decideRoute(request) ||
    path.startsWith("/hotzones/") ||
    KIT_PUBLIC_TOOLS_FAMILY.routes.some((route) => route.path === path)
  );
}
