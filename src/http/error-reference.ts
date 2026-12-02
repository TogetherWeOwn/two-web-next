import { readCappedBody } from "../csp-report-body";
import { safeRequestId } from "./request-log";

const MAX_JSON_ERROR_BYTES = 64 * 1024;

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function jsonErrorWithReference(response: Response, id: string): Promise<string | undefined> {
  try {
    const { text } = await readCappedBody(response.clone(), MAX_JSON_ERROR_BYTES);
    const body = jsonObject(JSON.parse(text));
    if (!body) return undefined;
    // The session-status probe uses one fixed Boolean field even during an outage.
    if (body.authenticated === false && Object.keys(body).length === 1) return undefined;
    const error = jsonObject(body.error);
    // Preserve the public API's nested error envelope and JSON-RPC's data slot.
    const target =
      body.jsonrpc === "2.0" && error
        ? jsonObject(error.data ?? (error.data = {}))
        : (error ?? body);
    if (!target) return undefined;
    const existingId = safeRequestId(target.request_id);
    if (existingId === id) return undefined;
    if (existingId) target.request_reference = id;
    else target.request_id = id;
    return JSON.stringify(body);
  } catch {
    // Malformed or unreadable bodies still retain the header reference.
    return undefined;
  }
}

/** Apply per-request references after cache lookup and response selection. */
export async function withErrorReference(
  request: Request,
  response: Response,
  id: string,
): Promise<Response> {
  const { status, statusText } = response;
  if (status < 400 || !safeRequestId(id)) return response;
  const headers = new Headers(response.headers);
  headers.set("x-request-id", id);
  // The reference is unique to this response and must never be replayed by a cache.
  if (!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(headers.get("cache-control") ?? ""))
    headers.set("cache-control", "private, no-store");
  headers.delete("etag");
  headers.delete("last-modified");
  const type = headers.get("content-type")?.split(";")[0]?.toLowerCase();
  let replacement: string | undefined;
  if (
    response.body &&
    request.method !== "HEAD" &&
    (type === "application/json" || type === "application/problem+json")
  ) {
    replacement = await jsonErrorWithReference(response, id);
    if (replacement !== undefined) {
      void response.body?.cancel().catch(() => undefined);
      headers.delete("content-length");
    }
  }
  const body = replacement ?? response.body;
  const rewriteHtml =
    body &&
    request.method !== "HEAD" &&
    type === "text/html" &&
    typeof HTMLRewriter !== "undefined";
  if (rewriteHtml) headers.delete("content-length");
  const output = new Response(body, { headers, status, statusText });
  if (!rewriteHtml) return output;
  let found = false;
  const insert = (element: Element) =>
    element.onEndTag((tag) => {
      if (found) return;
      found = true;
      // `id` is a validated Ray ID or a generated ULID.
      tag.before(
        `<p class="support-reference">Reference: <code data-testid="error-support-reference">${id}</code></p>`,
        { html: true },
      );
    });
  return new HTMLRewriter()
    .on('[data-testid="event-cancelled"]', {
      element() {
        if (status === 410) found = true;
      },
    })
    .on('[data-testid="error-support-reference"]', {
      element(element) {
        found = true;
        element.setInnerContent(id);
      },
    })
    .on("main", { element: insert })
    .on("body", { element: insert })
    .transform(output);
}
