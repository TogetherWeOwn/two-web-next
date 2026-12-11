import { Context } from "hono";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import type { RecoveryRender } from "../recovery-outcome";
import { prepareRecoveryLanding, RECOVERY_LANDING_HEADERS } from "../write-recovery";

export async function dispatchKitRecovery(
  request: Request,
  env: Env,
  render: RecoveryRender,
  requestId: string,
): Promise<Response> {
  const path = "/auth/recover";
  const c = new Context<{ Bindings: Env }>(request, { env, path });
  c.set("requestId", requestId);

  async function serve(): Promise<Response> {
    const outcome = await prepareRecoveryLanding(c);
    if (outcome instanceof Response) return outcome;

    const response = await render(outcome);
    // The document can supply asset headers. Only admission signs a journey
    // cookie, and a private journey response has no cache validators.
    const headers = new Headers(response.headers);
    headers.delete("set-cookie");
    headers.delete("etag");
    headers.delete("last-modified");
    for (const cookie of c.res.headers.getSetCookie()) headers.append("set-cookie", cookie);
    for (const [name, value] of Object.entries(RECOVERY_LANDING_HEADERS)) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  }

  const response = await serve().catch((err: unknown) => internalErrorHandler(err, c, path));
  return request.method === "HEAD" ? new Response(null, response) : response;
}
