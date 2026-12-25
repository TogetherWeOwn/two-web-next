import type { Env } from "../env";
import { unhandledEndpointError } from "../error-responses";
import type { RecoveryRender } from "../recovery-outcome";
import { loginIntendedCookie } from "../return-journey";
import { prepareRecoveryLanding, RECOVERY_LANDING_HEADERS } from "../write-recovery";

export async function dispatchKitRecovery(
  request: Request,
  env: Env,
  render: RecoveryRender,
  requestId: string,
): Promise<Response> {
  const pending = new Headers();
  async function serve(): Promise<Response> {
    const outcome = await prepareRecoveryLanding(request, env, requestId);
    if (outcome instanceof Response) return outcome;

    const cookie = await loginIntendedCookie(outcome.next, env.SESSION_SECRET);
    pending.set("set-cookie", cookie);
    const response = await render(outcome.model);
    const headers = new Headers(response.headers);
    headers.set("set-cookie", cookie);
    headers.delete("etag");
    headers.delete("last-modified");
    for (const [name, value] of Object.entries(RECOVERY_LANDING_HEADERS)) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  }

  const response = await serve().catch((err: unknown) =>
    unhandledEndpointError(err, request, "/auth/recover", requestId, pending),
  );
  return request.method === "HEAD" ? new Response(null, response) : response;
}
