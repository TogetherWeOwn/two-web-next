import { captureRefusal, captureResponse } from "../../src/render-clock";
import { redirect } from "@sveltejs/kit";
import { alertRequestError } from "../../src/alerts";
import { withErrorReference } from "../../src/http/error-reference";
import * as observation from "../../src/http/request-observation";
import { type Handle, type HandleServerError, sequence } from "@sveltejs/kit/hooks";
import { env } from "cloudflare:workers";
import { kitQueueRedispatchFamily } from "../../src/admin/kit-queue-redispatch";
import { KIT_SOURCE_EVIDENCE_ROUTES } from "../../src/admin/kit-source-evidence-route";
import { refuseSourceEvidenceOrigin } from "../../src/admin/source-evidence";
import { renderNotFoundDocument } from "../../src/error-responses";
import { announceSiteChange } from "../../src/discord-live/reader";
import { handleLiveRequest } from "../../src/discord-live/route";
import { onCommittedChange } from "../../src/home-cache";
import { recordBoardView, recordQueuedBoardView } from "../../src/hotzones/board-log";
import { prepareKitHomePanels } from "../../src/kit-home-panels";
import { KIT_SECURITY_TXT_ROUTE } from "../../src/kit-security-txt-route";
import { KIT_SEO_ROUTES } from "../../src/kit-seo-routes";
import { kitStaticTextFamily } from "../../src/static-public";
import { kitAccessSink } from "../../src/kit-access-sink";
import { preserveHonoDataResponse } from "../../src/kit-worker-facade";
import { cachedNotFoundSuggestions } from "../../src/not-found-suggestions";
import {
  kitAdminRenewalFor,
  kitAuthStatusCookieFor,
  kitDocumentRotationFor,
  kitEventsJourneyFor,
  kitEventsRenewalFor,
  kitEventsSessionFor,
  kitSessionBridge,
} from "../../src/kit-session";
import {
  dispatchHookRequest,
  KIT_PUBLIC_TOOLS_FAMILY,
  kitCoreOpsFamily,
} from "../../src/route-ownership";
import { dispatchEventDetailRequest } from "../../src/events/kit-detail";
import { KIT_IGDB_IMAGE_ROUTE } from "../../src/games/igdb-images";
import { gameReviewsEnabled, KIT_GAME_REVIEW_ROUTES } from "../../src/games/review-handler";
import { dealsHubLinked } from "../../src/games/routes";
import {
  EVENT_CALENDAR_ROUTE,
  KIT_EVENT_CALENDAR_ROUTE,
  kitLegacyEventCalendarKey,
} from "../../src/events/kit-event-calendar-route";
import { fetchKitFeed } from "../../src/events/kit-feed-fetch";
import { KIT_EVENT_COLLECTION_ROUTE, KIT_EVENT_JSON_ROUTE } from "../../src/events/kit-json-routes";
import { KIT_STATIC_FEED_ROUTES } from "../../src/events/kit-static-feed-routes";
import {
  KIT_MODERATOR_EVENT_ROUTES,
  KIT_RSVP_ROUTES,
} from "../../src/events/kit-event-write-routes";
import { refuseKitEventWriteOrigin } from "../../src/events/kit-event-write-fetch";
import { KIT_PUBLIC_API_ROUTES } from "../../src/public-data/kit-routes";
import { dispatchEventsRequest } from "../../src/kit-events";
import { dispatchHotzonesRequest } from "../../src/kit-hotzones";
import { dispatchPastArchiveRequest } from "../../src/kit-past-events";
import { KIT_PROFILE_WRITE_ROUTES } from "../../src/profiles/kit-write-route";
import { KIT_STEAM_ROUTES, steamLinkingOrigin } from "../../src/steam/routes";
import { dispatchKitRecovery } from "../../src/auth/kit-recovery";
import { kitSteamSyncFamily } from "../../src/steam/sync";
import { kitAccountGameListFamily } from "../../src/games/account-list-route";
import { kitAlertStopFamily } from "../../src/games/alert-stop";
import { kitAgentEventsFamily } from "#lib/server/agent-events.ts";
import { authOriginRefusal, KIT_AUTH_ROUTES } from "#lib/server/auth.ts";
import { kitEventMarkdownFamily } from "#lib/server/event-markdown.ts";
import { opsOriginRefusal } from "#lib/server/ops.ts";
import { kitMcpFamily } from "#lib/server/mcp.ts";
import { honoFetch } from "#lib/server/hono.ts";
import { resolveProfileWrite } from "#lib/server/profile-write.ts";
import { pendingSitePage, renderKitSitePage } from "#lib/server/site-page.ts";
import { webmcpPilotEnabled, withWebmcpPilot } from "../../src/webmcp-pilot";
import { installSitePageRenderer } from "../../src/site-page";

installSitePageRenderer(renderKitSitePage);

onCommittedChange(() => announceSiteChange(env));

const admitCapture: Handle = ({ event, resolve }) => {
  if (typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true) {
    const refusal = captureRefusal(event.request, env);
    if (refusal) return refusal;
  }
  return resolve(event);
};

const dispatchWithSecurity: Handle = async ({ event, resolve }) => {
  let honoOwned = false;
  if (dealsHubLinked(env.DEALS_HUB_ENABLED)) event.locals.dealsLinked = true;
  const profileWrites = env.KIT_ROUTE_PROFILE_WRITES ?? "true";
  const eventOriginRefusal = (request: Request, requestId: string) =>
    refuseKitEventWriteOrigin(request, env, requestId);
  const response = await dispatchHookRequest(event, {
    appUrl: env.APP_URL,
    catalog: {
      games: env.IGDB_GAMES_ENABLED,
      deals: env.DEALS_HUB_ENABLED,
      index: env.GAMES_INDEX_ENABLED,
    },
    sessionSecret: env.SESSION_SECRET,
    publicEnv: env,
    notFoundPage: async (path) =>
      renderNotFoundDocument(await cachedNotFoundSuggestions(env, path)),
    admin: { env, completeForm: () => redirect(303, "/admin") },
    apiFamilies: [
      {
        flag: env.IGDB_GAMES_ENABLED === "true" ? "true" : env.DEALS_HUB_ENABLED,
        routes: [KIT_IGDB_IMAGE_ROUTE],
      },
      KIT_PUBLIC_TOOLS_FAMILY,
      kitSteamSyncFamily(env),
      kitAccountGameListFamily(env),
      kitAlertStopFamily(env),
      {
        flag: env.KIT_ROUTE_AUTH ?? "true",
        routes: KIT_AUTH_ROUTES,
        crossOriginRefusal: authOriginRefusal,
      },
      {
        flag: steamLinkingOrigin(env) ? "true" : undefined,
        routes: KIT_STEAM_ROUTES,
      },
      { flag: gameReviewsEnabled(env) ? "true" : undefined, routes: KIT_GAME_REVIEW_ROUTES },
      {
        flag: env.KIT_ROUTE_FEEDS ?? "true",
        routes: [...KIT_STATIC_FEED_ROUTES, KIT_EVENT_CALENDAR_ROUTE, KIT_EVENT_COLLECTION_ROUTE],
        legacySuffix: {
          path: EVENT_CALENDAR_ROUTE,
          keyFor: kitLegacyEventCalendarKey,
          read: (request, key, requestId) =>
            fetchKitFeed(request, env, { kind: "event-calendar", key }, requestId),
        },
      },
      kitStaticTextFamily(env),
      { flag: env.KIT_ROUTE_EVENT_JSON ?? "true", routes: [KIT_EVENT_JSON_ROUTE] },
      { flag: env.KIT_ROUTE_PUBLIC_API ?? "true", routes: KIT_PUBLIC_API_ROUTES },
      kitMcpFamily(),
      kitEventMarkdownFamily(),
      { flag: env.KIT_ROUTE_SEO ?? "true", routes: KIT_SEO_ROUTES },
      { flag: env.KIT_ROUTE_SECURITY_TXT ?? "true", routes: [KIT_SECURITY_TXT_ROUTE] },
      {
        flag: env.KIT_ROUTE_ADMIN_SOURCE_EVIDENCE ?? "true",
        routes: KIT_SOURCE_EVIDENCE_ROUTES,
        crossOriginRefusal: (request, requestId) =>
          refuseSourceEvidenceOrigin(request, env, requestId),
      },
      {
        flag: profileWrites,
        routes: KIT_PROFILE_WRITE_ROUTES,
        crossOriginRefusal: authOriginRefusal,
      },
      {
        ...kitCoreOpsFamily(env.APP_URL),
        crossOriginRefusal: opsOriginRefusal,
      },
      kitAgentEventsFamily(),
      kitQueueRedispatchFamily(env),
      {
        flag: env.KIT_ROUTE_RSVP_WRITES ?? env.KIT_ROUTE_EVENT_WRITES ?? "true",
        routes: KIT_RSVP_ROUTES,
        eventWrites: { kind: "rsvp", env },
        crossOriginRefusal: eventOriginRefusal,
      },
      {
        flag: env.KIT_ROUTE_EVENT_WRITES ?? "true",
        routes: KIT_MODERATOR_EVENT_ROUTES,
        eventWrites: { kind: "event", env },
        crossOriginRefusal: eventOriginRefusal,
      },
    ],
    versionMetadata: env.CF_VERSION_METADATA,
    featuredImageHosts: env.FEATURED_IMAGE_HOSTS,
    honoFetch: (request) => {
      honoOwned = true;
      return honoFetch(request);
    },
    resolve: (hookEvent, opts) => {
      const owned = hookEvent as Parameters<typeof resolve>[0];
      const render = () => resolve(owned, opts as Parameters<typeof resolve>[1]);
      return profileWrites === "true" ? resolveProfileWrite(owned, render, env) : render();
    },
    recoveryPage: (request, render, requestId) =>
      dispatchKitRecovery(request, env, render, requestId),
    pastArchive: (request, render, requestId) =>
      dispatchPastArchiveRequest(request, env, render, undefined, undefined, requestId),
    eventsPage: (request, render, requestId) =>
      dispatchEventsRequest(request, env, render, {
        sessionFor: kitEventsSessionFor(env),
        journeyFor: kitEventsJourneyFor(env),
        requestId,
      }),
    eventDetail: (request, render, requestId) =>
      dispatchEventDetailRequest(request, env, render, undefined, requestId),
    hotzones: (request, render, requestId) =>
      dispatchHotzonesRequest(request, env, render, undefined, requestId),
    sessionFor: kitSessionBridge(env),
    authStatusCookieFor: kitAuthStatusCookieFor(env),
    homePanelsFor: (request, viewer) => prepareKitHomePanels(env, request, viewer),
    homeRenewalFor: kitDocumentRotationFor(env),
    eventsRenewalFor: kitEventsRenewalFor(env),
    eventDetailRotationFor: kitDocumentRotationFor(env),
    adminRenewalFor: kitAdminRenewalFor(env),
    accessSink: kitAccessSink(env),
    fixtureAdminDashboard: env.KIT_PARITY_FIXTURE_ADMIN_DASHBOARD === "true",
    fixtureAdminAttendance: env.KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE === "true",
    afterMemberRead: (event, response) =>
      recordQueuedBoardView(event.locals, response.status, recordBoardView),
  }).then(async (result) => {
    if (event.isDataRequest && !honoOwned) return result;
    const referenced = withErrorReference(
      event.request,
      result,
      observation.requestReference(event.request),
    );
    if (honoOwned || !webmcpPilotEnabled(env)) return referenced;
    return withWebmcpPilot(event.request, await referenced);
  });
  const result =
    typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true
      ? captureResponse(event.request, env, response)
      : response;
  if (!honoOwned || !event.isDataRequest) return result;
  const carried = preserveHonoDataResponse(event.request, result);
  return observation.withObservedStatus(carried, result.status);
};

const observeResponse: Handle = ({ event, resolve }) =>
  observation.observeHttpRequest(
    event.request,
    env.CF_VERSION_METADATA,
    () => resolve(event),
    observation.kitLogRoute(event.route),
  );

/** Later handlers rebuild the response, which would drop an accepted WebSocket. */
const serveLive: Handle = async ({ event, resolve }) =>
  (await handleLiveRequest(event.request, env)) ?? resolve(event);

const serveVisitor = sequence(admitCapture, serveLive, observeResponse, dispatchWithSecurity);

export const handle: Handle = ({ event, resolve }) => {
  const site = pendingSitePage(event.request);
  if (!site) return serveVisitor({ event, resolve });
  Object.assign(event.locals, site.locals, { sitePage: site.page });
  return resolve(event);
};

declare global {
  namespace App {
    interface Error {
      request_id?: string;
    }
  }
}

export const handleError: HandleServerError = ({ error, event, kind }) => {
  const requestId = observation.requestReference(event.request);
  if (kind === "unknown") {
    alertRequestError(error, {
      method: event.request.method,
      route: observation.kitLogRoute(event.route),
      request: event.request,
      requestId,
    });
  }
  return { request_id: requestId };
};
