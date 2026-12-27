import { type Context, requestContext } from "../../src/http/context";
import { observeHttpRequest, requestReference } from "../../src/http/request-observation";
import { env as fixtureEnv } from "./member-data";

export type ResponseHandler = (c: Context) => Response | Promise<Response>;

/** Exercise one response handler, optionally inside the request observation boundary. */
export function errorFixture(handler: ResponseHandler, { logged = false } = {}) {
  return {
    async request(path: string, init?: RequestInit, env = fixtureEnv): Promise<Response> {
      const request = new Request(new URL(path, env.APP_URL), init);
      const c = requestContext(request, { env });
      if (!logged) return handler(c);
      const id = requestReference(request);
      c.set("requestId", id);
      c.header("x-request-id", id);
      return observeHttpRequest(request, env.CF_VERSION_METADATA, async () => handler(c));
    },
  };
}
