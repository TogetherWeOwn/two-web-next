import { captureRefusal, captureResponse } from "../../src/render-clock";
import { redirect } from "@sveltejs/kit";
import { alertRequestError } from "../../src/alerts";
import { withErrorReference } from "../../src/http/error-reference";
import * as observation from "../../src/http/request-observation";
import { type Handle, type HandleServerError, sequence } from "@sveltejs/kit/hooks";
import { env, waitUntil } from "cloudflare:workers";
import { kitQueueRedispatchFamily } from "../../src/admin/kit-queue-redispatch";
import { KIT_SOURCE_EVIDENCE_ROUTES } from "../../src/admin/kit-source-evidence-route";
import { refuseSourceEvidenceOrigin } from "../../src/admin/source-evidence";
import { renderNotFoundDocument } from "../../src/error-pages";
import { recordBoardView, recordQueuedBoardView } from "../../src/hotzones/board-log";
import { KIT_HOTZONE_SIGNAL_ROUTE } from "../../src/hotzones/kit-signal-route";
import { prepareKitHomePanels } from "../../src/kit-home-panels";
import { KIT_SECURITY_TXT_ROUTE } from "../../src/kit-security-txt-route";
import { KIT_SEO_ROUTES } from "../../src/kit-seo-routes";
import { KIT_STATIC_TEXT_ROUTES } from "../../src/static-public";
import { kitAccessSink } from "../../src/kit-access-sink";
import { preserveHonoDataResponse } from "../../src/kit-worker-facade";
import { cachedNotFoundSuggestions } from "../../src/not-found-suggestions";
import {
  kitAdminRenewalFor,
  kitAuthStatusCookieFor,
  kitDocumentRotationFor,
  kitEventsJourneyFor,
  kitEventsSessionFor,
  kitSessionBridge,
} from "../../src/kit-session";
import {
  dispatchHookRequest,
  kitPublicToolsFamily,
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
import { KIT_EVENT_WRITE_ROUTES } from "../../src/events/kit-event-write-routes";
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
import { plannerEdgeCache } from "../../src/timezone-planner-edge";
import { kitAgentEventsFamily } from "#lib/server/agent-events.ts";
import { authOriginRefusal, kitAuthRoutes } from "#lib/server/auth.ts";
import { kitEventMarkdownFamily } from "#lib/server/event-markdown.ts";
import { opsOriginRefusal } from "#lib/server/ops.ts";
import { kitMcpFamily } from "#lib/server/mcp.ts";
import { honoFetch } from "#lib/server/hono.ts";
import { resolveProfileWrite } from "#lib/server/profile-write.ts";

// Pure env binding: trust, ownership, decoration, the read-only session
// bridge and the archive/list/detail/hot-zone guard branches live in the tested core
// (src/route-ownership.ts owns the one loopback-fixture route choice; it
// dispatches deps.pastArchive for the archive route
// and deps.eventDetail for the detail route, pinned through
// dispatchHookRequest), so this file carries no route, owner
// or session logic to mutate — only env, honoFetch, resolve and the tested
// bridges. The events-list binding adds the list's read-only session peek and
// join-flash peek (no rotation, no consumption at the hook layer) for the
// dispatch's shared-cache eligibility. Renewal stays route-specific: the
// bridge never issues, rotates, revokes, or sets cookies, and the event
// detail, home and admin reads renew only through the post-release bindings below,
// after the member-read boundary releases a successful GET. Auth endpoints
// own their session effects behind a default-off family binding. A missing
// secret in the preview Worker resolves to "unknown".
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
  const response = await dispatchHookRequest(event, {
    appUrl: env.APP_URL,
    catalog: {
      games: env.IGDB_GAMES_ENABLED,
      deals: env.DEALS_HUB_ENABLED,
      index: env.GAMES_INDEX_ENABLED,
    },
    sessionSecret: env.SESSION_SECRET,
    kitRouteArchive: env.KIT_ROUTE_ARCHIVE,
    kitRouteStatic: env.KIT_ROUTE_STATIC,
    kitRouteEvents: env.KIT_ROUTE_EVENTS,
    kitRouteHome: env.KIT_ROUTE_HOME,
    kitRouteJoin: env.KIT_ROUTE_JOIN,
    kitRouteEmberPages: env.KIT_ROUTE_EMBER_PAGES,
    steamLinkingEnabled:
      steamLinkingOrigin(env) === event.url.origin &&
      new URL(event.request.url).origin === event.url.origin,
    membersNotFound: {
      flag: env.KIT_ROUTE_MEMBERS_NOT_FOUND,
      render: async (path) => renderNotFoundDocument(await cachedNotFoundSuggestions(env, path)),
    },
    // End Kit's action before it starts another layout or page load. The
    // dispatcher returns the controller's native HTTP response in its place.
    admin: { env, completeForm: () => redirect(303, "/admin") },
    apiFamilies: [
      {
        flag: env.IGDB_GAMES_ENABLED === "true" ? "true" : env.DEALS_HUB_ENABLED,
        routes: [KIT_IGDB_IMAGE_ROUTE],
      },
      kitPublicToolsFamily(env.APP_URL, env.KIT_ROUTE_STATIC),
      kitSteamSyncFamily(env),
      kitAccountGameListFamily(env),
      kitAlertStopFamily(env),
      {
        flag: env.KIT_ROUTE_AUTH,
        routes: kitAuthRoutes(env.APP_URL),
        crossOriginRefusal: authOriginRefusal,
      },
      {
        flag: steamLinkingOrigin(env) ? "true" : undefined,
        routes: KIT_STEAM_ROUTES,
      },
      { flag: gameReviewsEnabled(env) ? "true" : undefined, routes: KIT_GAME_REVIEW_ROUTES },
      {
        flag: env.KIT_ROUTE_FEEDS,
        routes: [...KIT_STATIC_FEED_ROUTES, KIT_EVENT_CALENDAR_ROUTE, KIT_EVENT_COLLECTION_ROUTE],
        legacySuffix: {
          path: EVENT_CALENDAR_ROUTE,
          keyFor: kitLegacyEventCalendarKey,
          read: (request, key, requestId) =>
            fetchKitFeed(request, env, { kind: "event-calendar", key }, requestId),
        },
      },
      { flag: env.KIT_ROUTE_STATIC_TEXT, routes: KIT_STATIC_TEXT_ROUTES },
      { flag: env.KIT_ROUTE_EVENT_JSON, routes: [KIT_EVENT_JSON_ROUTE] },
      { flag: env.KIT_ROUTE_PUBLIC_API, routes: KIT_PUBLIC_API_ROUTES },
      { flag: env.KIT_ROUTE_HOTZONE_SIGNAL, routes: [KIT_HOTZONE_SIGNAL_ROUTE] },
      kitMcpFamily(),
      kitEventMarkdownFamily(),
      { flag: env.KIT_ROUTE_SEO, routes: KIT_SEO_ROUTES },
      { flag: env.KIT_ROUTE_SECURITY_TXT, routes: [KIT_SECURITY_TXT_ROUTE] },
      {
        flag: env.KIT_ROUTE_ADMIN_SOURCE_EVIDENCE,
        routes: KIT_SOURCE_EVIDENCE_ROUTES,
        crossOriginRefusal: (request, requestId) =>
          refuseSourceEvidenceOrigin(request, env, requestId),
      },
      {
        flag: env.KIT_ROUTE_PROFILE_WRITES,
        routes: KIT_PROFILE_WRITE_ROUTES,
        crossOriginRefusal: authOriginRefusal,
      },
      {
        ...kitCoreOpsFamily(env.APP_URL, env.KIT_ROUTE_EMBER_PAGES, env.KIT_ROUTE_OPS),
        crossOriginRefusal: opsOriginRefusal,
      },
      kitAgentEventsFamily(),
      kitQueueRedispatchFamily(env),
      {
        flag: env.KIT_ROUTE_EVENT_WRITES,
        routes: KIT_EVENT_WRITE_ROUTES,
        crossOriginRefusal: (request, requestId) =>
          refuseKitEventWriteOrigin(request, env, requestId),
      },
    ],
    versionMetadata: env.CF_VERSION_METADATA,
    plannerEdgeCache: plannerEdgeCache(event.request, waitUntil),
    featuredImageHosts: env.FEATURED_IMAGE_HOSTS,
    honoFetch: (request) => {
      honoOwned = true;
      return honoFetch(request);
    },
    // Forwards the core's resolve options untouched: content-leaf renders
    // pass transformPageChunk here (the zero-stylesheet strip), every other
    // route passes none. The hook carries no route logic of its own — the
    // core alone decides when the option is set.
    resolve: (hookEvent, opts) => {
      const owned = hookEvent as Parameters<typeof resolve>[0];
      const render = () => resolve(owned, opts as Parameters<typeof resolve>[1]);
      return env.KIT_ROUTE_PROFILE_WRITES === "true"
        ? resolveProfileWrite(owned, render, env)
        : render();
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
    homePanelsFor: (request) => prepareKitHomePanels(env, request),
    homeRenewalFor: kitDocumentRotationFor(env),
    eventDetailRotationFor: kitDocumentRotationFor(env),
    adminRenewalFor: kitAdminRenewalFor(env),
    accessSink: kitAccessSink(env),
    // Loopback Kit parity fixture flags only: the core turns these booleans
    // plus a loopback appUrl into the fixture route choice, so the member
    // board's and the live event detail's executed journeys run the Kit loads
    // on the fixture worker. Production now serves the board from Kit too, so
    // that flag is redundant for the entry; the detail entry stays on Hono in
    // the shipped list and the fixture alone turns it to Kit. Flipping either
    // entry back restores Hono.
    fixtureMemberBoard: env.KIT_PARITY_FIXTURE_MEMBER_BOARD === "true",
    fixtureEventDetail: env.KIT_PARITY_FIXTURE_EVENT_DETAIL === "true",
    fixtureJoin: env.KIT_PARITY_FIXTURE_JOIN === "true",
    fixtureAdminDashboard: env.KIT_PARITY_FIXTURE_ADMIN_DASHBOARD === "true",
    fixtureAdminAttendance: env.KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE === "true",
    // The member board's anonymous view log, written only after the
    // member-read boundary released a 200 (no-op for every other route).
    afterMemberRead: (event, response) =>
      recordQueuedBoardView(event.locals, response.status, recordBoardView),
  }).then((result) =>
    event.isDataRequest && !honoOwned
      ? result
      : withErrorReference(event.request, result, observation.requestReference(event.request)),
  );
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

export const handle: Handle = sequence(admitCapture, observeResponse, dispatchWithSecurity);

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
