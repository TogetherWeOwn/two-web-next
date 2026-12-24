import { env } from "cloudflare:workers";
import type { RequestHandler } from "./$types";
import { dbFor } from "../../../../src/admin/db";
import { discordEventsSource } from "../../../../src/events/discord-transients";
import { endpointFailure } from "../../../../src/error-responses";
import { loadEventsPage } from "../../../../src/kit-events";
import { renderSitePage } from "../../../../src/site-page";
import { renderEventsDocument, renderEventsFragment } from "../../lib/server/render-events-html";
import { kitEventsJourneyFor, kitEventsSessionFor } from "../../../../src/kit-session";
import { JOIN_RESULT_COOKIE } from "../../../../src/return-journey";
import { serveEventWrite } from "#lib/server/event-write.ts";

export const trailingSlash = "ignore";
export const POST = serveEventWrite;

export const GET: RequestHandler = async ({ request, cookies, url, locals }) => {
  const collected: Record<string, string> = {};
  const island = request.headers.get("x-two-island") === "events-calendar";
  let consumeJoinFlash = false;
  try {
    const data = await loadEventsPage({
      env,
      url,
      method: request.method,
      island,
      request,
      setHeaders: (headers) => Object.assign(collected, headers),
      deleteJoinCookie: () => {
        consumeJoinFlash = true;
      },
      dbForFn: dbFor,
      sessionForFn: kitEventsSessionFor(env),
      journeyForFn: kitEventsJourneyFor(env),
      discordForFn: discordEventsSource,
      requestId: locals.requestId,
    });
    const body = data.queryTooLong
      ? await renderSitePage({ kind: "events-search-too-long", appUrl: data.appUrl })
      : island
        ? await renderEventsFragment(data)
        : await renderEventsDocument(data, {
            restoredWrite: locals.restoredWrite === true && !request.headers.has("x-two-island"),
            dealsLinked: locals.dealsLinked === true,
          });
    const response = new Response(body, {
      headers: { ...collected, "content-type": "text/html; charset=UTF-8" },
    });
    // Kit also sends cookie changes on errors: consume only once the HTML and
    // response are ready, so a render failure leaves the banner for a retry.
    if (consumeJoinFlash) {
      cookies.delete(JOIN_RESULT_COOKIE, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      });
    }
    return response;
  } catch {
    const headers = new Headers({ vary: "Cookie, X-Two-Island" });
    return endpointFailure(request, locals.requestId, headers, true);
  }
};
