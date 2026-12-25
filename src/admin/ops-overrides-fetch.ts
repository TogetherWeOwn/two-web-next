import { requestContext } from "../http/context";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { opsOverridesHandler, opsOverridesMethodRefused } from "./ops-overrides";

const limitRefusedMethodBody = requestBodyLimit("action");

export async function fetchOpsOverrides(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  switch (request.method) {
    case "GET":
    case "HEAD": {
      const response = await opsOverridesHandler(
        requestContext<{ Bindings: Env }>(request, { env }),
      );
      return request.method === "HEAD" ? new Response(null, response) : response;
    }
    case "POST":
    case "PUT":
    case "PATCH":
    case "DELETE":
    case "OPTIONS": {
      const context = requestContext<{ Bindings: Env }>(request, {
        env,
        path: new URL(request.url).pathname,
      });
      if (requestId) context.set("requestId", requestId);
      const refused = await limitRefusedMethodBody(context, () => Promise.resolve());
      return refused ?? opsOverridesMethodRefused(context);
    }
    default:
      return null;
  }
}
