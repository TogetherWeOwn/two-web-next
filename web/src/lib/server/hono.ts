import { env, waitUntil } from "cloudflare:workers";
import app from "../../../../src/index";

const ctx: ExecutionContext = {
  waitUntil,
  passThroughOnException() {},
  props: {},
} as ExecutionContext;

export function honoFetch(request: Request): Promise<Response> {
  return Promise.resolve(app.fetch(request, env, ctx));
}
