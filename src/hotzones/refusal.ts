import { safeRequestId } from "../http/request-log";
import { renderSitePage } from "../site-page";

export async function refuseHotzone(
  request: Request,
  status: 400 | 404,
  requestId: string,
): Promise<Response> {
  const body =
    request.method === "HEAD"
      ? null
      : await renderSitePage({
          kind: "hotzone-refusal",
          code: status,
          supportReference: safeRequestId(requestId),
        });
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "text/html; charset=UTF-8",
    },
  });
}
