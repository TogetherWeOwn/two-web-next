import { siteApp } from "./site-app";
import type { Env } from "../../src/env";

export type AppFetch = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

type FetchTarget =
  | [ctx?: Parameters<typeof siteApp.fetch>[2]]
  | [ctx: ExecutionContext, candidate: AppFetch];

export async function fetchApp(
  request: Request,
  env: Env,
  ...target: FetchTarget
): Promise<Response> {
  if (target.length === 2) return target[1](request, env, target[0]);
  return siteApp.fetch(request, env, target[0]);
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
