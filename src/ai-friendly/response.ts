import { etagFor, matchesIfNoneMatch } from "../http/conditional";
import { robotsTagFor } from "../http/robots";
import { MARKDOWN_MIME } from "./md";

// Static and event Markdown share a strong byte validator. A 304 retains
// the cache policy, robots tag and validator and carries no media type.
export async function markdownOk(
  request: Request,
  appUrl: string,
  body: string,
  cache: string,
  robots?: string,
): Promise<Response> {
  const etag = await etagFor(body, "SHA-1");
  const headers = new Headers({ "cache-control": cache, etag });
  const tag = robots ?? robotsTagFor(appUrl, new URL(request.url).hostname);
  if (tag) headers.set("x-robots-tag", tag);
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  headers.set("content-type", MARKDOWN_MIME);
  return new Response(body, { headers });
}
