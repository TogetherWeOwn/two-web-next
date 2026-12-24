import { WRITE_THROTTLE_PER_MINUTE, throttle } from "../throttle";
import { requestBodyLimit } from "../body-limit";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { queuePreviewAdmission, queuePreviewHandler, type QueuePreviewVars } from "./queue-preview";
import {
  QUEUE_REDISPATCH_PATH,
  queueRedispatchHandler,
  queueRedispatchPreThrottleRefusal,
} from "./queue-redispatch";
import {
  SOURCE_EVIDENCE_REFUSED_METHODS,
  sourceEvidenceBodyLimit,
  sourceEvidenceHandler,
  sourceEvidenceMethodRefused,
} from "./source-evidence";
import { opsOverridesHandler, opsOverridesMethodRefused } from "./ops-overrides";
import { dbFor, type EnvWithAdminDb } from "./db";
import { bufferedMemberHtml, bufferedMemberText } from "../member-reads";
import {
  admitPatch,
  capAffiliatePatch,
  listAffiliatePrograms,
  saveAffiliateProgram,
} from "./affiliate-programs";
import { errorPage, eventNotFound } from "./error-pages";
import { submitEventCancel } from "./event-cancel";
import { submitEventDuplicate } from "./event-duplicate";
import { submitEventCreate } from "./event-form";
import { submitEventPublish } from "./event-publish";
import { submitEventRsvp } from "./event-rsvp";
import { eventValues, submitEventUpdate } from "./event-update";
import { submitFeaturedAction } from "./featured-actions";
import { submitFeaturedCreate, submitFeaturedUpdate } from "./featured-write";
import { EVENT_PAGE_SIZE, parseEventListQuery } from "./event-list";
import { eventEditUrl } from "./event-edit-url";
import { eventKeyAllowed } from "../events/keys";
import {
  ACTIVITY_LOG_PAGE_SIZE,
  FEATURED_PAGE_SIZE,
  JOIN_ATTEMPT_PAGE_SIZE,
  parseActivityLogQuery,
  parseFeaturedListQuery,
  parseJoinAttemptsQuery,
  parseRosterQuery,
} from "./table-list";
import { type AccessDecl, type AdminOverrides, adminGuard } from "./guard";
import {
  featuredLegacyCreate,
  featuredLegacyEdit,
  featuredLegacyIndex,
  featuredNotFound,
  legacyRedirect,
} from "./legacy-bookmarks";
import type { SessionStore } from "../sessions";
import { type FeaturedEditRow, getEvent, getFeatured, listEvents, listFeatured } from "./store";
import { topZeroResultSearches } from "../events/search-log";
import { JOIN_OUTCOMES } from "../join/service";
import { databaseUrl } from "../db/connection";
import { isDatabaseQueryCancellation } from "../db/errors";
import { safeRequestId } from "../request-log";
import { dashboardJoinFunnel, FUNNEL_READ_DEADLINE_MS } from "./join-funnel";
import { getJoinAttempt, listActivityLog, listJoinAttempts, listRoster } from "./reads";
import { parseRecordId } from "./record-id";
import { featuredSaveBaseline, SAVE_BASELINE_FIELD } from "./save-baseline";
import {
  ActivityLogPage,
  AdminDashboard,
  EventFormPage,
  EventsPage,
  FeaturedFormPage,
  FeaturedPage,
  JoinAttemptPage,
  JoinAttemptsPage,
} from "./pages";

type Vars = QueuePreviewVars;

const SESSION_GUEST_REDIRECT = "/auth/discord";

function declareAccess(c: Context<Vars>, decl: AccessDecl): void {
  c.set("access", decl);
}

async function dbOr503(c: Context<Vars>) {
  const db = await dbFor(c);
  if (!db) return null;
  return db;
}

function adminUnavailable(c: Context<Vars>) {
  return bufferedMemberText(c, "Admin temporarily unavailable", 503);
}

const queueRedispatchAction = [
  requestBodyLimit("action"),
  queueRedispatchPreThrottleRefusal,
  throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
  queueRedispatchHandler,
] as const;

export function adminApp(overrides?: AdminOverrides | SessionStore) {
  return buildAdminApp(adminGuard(overrides));
}

export function buildAdminApp(admit: MiddlewareHandler<Vars>) {
  const admin = new Hono<Vars>();
  admin.get("/ops-overrides", opsOverridesHandler);
  admin.on(
    ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    "/ops-overrides",
    requestBodyLimit("action"),
    opsOverridesMethodRefused,
  );
  admin.get("/queue/source-evidence/:id", sourceEvidenceHandler);
  // HEAD keeps standard GET-without-body semantics; it is safe here because
  // the handler has no side effects (read-only snapshot, no audit write).
  admin.on(
    SOURCE_EVIDENCE_REFUSED_METHODS,
    "/queue/source-evidence/:id",
    sourceEvidenceBodyLimit,
    sourceEvidenceMethodRefused,
  );
  admin.use("/queue/*", queuePreviewAdmission);
  admin.use("/*", admit);
  mountDealProgramRoutes(admin);
  admin.get("/queue/failed/:id/preview", queuePreviewHandler);
  admin.post(QUEUE_REDISPATCH_PATH, ...queueRedispatchAction);

  admin.get("/events/create", (c) =>
    legacyRedirect(c, "/admin/events/new", "events", "admin.events.legacy-create"),
  );
  admin.get("/events/:key/edit", (c) =>
    legacyRedirect(c, eventEditUrl(c.req.param("key")), "events", "admin.events.legacy-edit"),
  );
  admin.get("/featured-contents", featuredLegacyIndex);
  admin.get("/featured-contents/create", featuredLegacyCreate);
  admin.get("/featured-contents/:id/edit", (c) => featuredLegacyEdit(c, c.req.param("id")));

  admin.get("/", async (c) => {
    declareAccess(c, { resource: "dashboard", action: "view", route: "admin.dashboard" });
    const db = await dbFor(c);
    const identity = (c.env as EnvWithAdminDb).ADMIN_DB || databaseUrl(c.env) || db;
    let funnel: Awaited<ReturnType<typeof dashboardJoinFunnel>>;
    let zeroSearches: Awaited<ReturnType<typeof topZeroResultSearches>>;
    if (db) {
      const [funnelResult, zeroSearchesResult] = await Promise.allSettled([
        dashboardJoinFunnel(db, identity),
        topZeroResultSearches(db, 10, FUNNEL_READ_DEADLINE_MS),
      ]);
      for (const result of [funnelResult, zeroSearchesResult]) {
        if (result.status === "rejected" && !isDatabaseQueryCancellation(result.reason)) {
          throw result.reason;
        }
      }
      const requestId = safeRequestId(c.get("requestId"));
      if (funnelResult.status !== "fulfilled" || funnelResult.value === undefined) {
        console.warn("dashboard widget degraded", { widget: "funnel", request_id: requestId });
      }
      if (zeroSearchesResult.status !== "fulfilled" || zeroSearchesResult.value === undefined) {
        console.warn("dashboard widget degraded", {
          widget: "zero_searches",
          request_id: requestId,
        });
      }
      funnel = funnelResult.status === "fulfilled" ? funnelResult.value : undefined;
      zeroSearches =
        zeroSearchesResult.status === "fulfilled" ? zeroSearchesResult.value : undefined;
    } else {
      funnel = undefined;
      zeroSearches = undefined;
    }
    return bufferedMemberHtml(
      c,
      <AdminDashboard actor={c.get("adminActor")} funnel={funnel} zeroSearches={zeroSearches} />,
    );
  });

  admin.get("/join-attempts", async (c) => {
    declareAccess(c, {
      resource: "join_attempts",
      action: "list",
      route: "admin.join-attempts.index",
    });
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const query = parseJoinAttemptsQuery(c.req.query());
    const fetched = await listJoinAttempts(db, query);
    const rows = fetched.slice(0, JOIN_ATTEMPT_PAGE_SIZE);
    return bufferedMemberHtml(
      c,
      <JoinAttemptsPage
        rows={rows}
        query={query}
        hasNext={fetched.length > JOIN_ATTEMPT_PAGE_SIZE}
        outcomes={JOIN_OUTCOMES}
      />,
    );
  });

  admin.get("/join-attempts/:id", async (c) => {
    declareAccess(c, {
      resource: "join_attempts",
      action: "view",
      route: "admin.join-attempts.show",
    });
    const rawId = c.req.param("id");
    const id = Number(rawId);
    if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id)) {
      return errorPage(c, 404, { heading: "Join attempt not found" });
    }
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const result = await getJoinAttempt(db, id);
    if (!result) return errorPage(c, 404, { heading: "Join attempt not found" });
    return bufferedMemberHtml(c, <JoinAttemptPage row={result.attempt} />);
  });

  admin.get("/activity-log", async (c) => {
    declareAccess(c, {
      resource: "activity_log",
      action: "list",
      route: "admin.activity-log.index",
    });
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const query = parseActivityLogQuery(c.req.query());
    const fetched = await listActivityLog(db, query);
    const rows = fetched.slice(0, ACTIVITY_LOG_PAGE_SIZE);
    return bufferedMemberHtml(
      c,
      <ActivityLogPage
        rows={rows}
        query={query}
        hasNext={fetched.length > ACTIVITY_LOG_PAGE_SIZE}
      />,
    );
  });

  admin.get("/events", async (c) => {
    declareAccess(c, { resource: "events", action: "list", route: "admin.events.index" });
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const params = c.req.query();
    const query = parseEventListQuery(params);
    const fetched = await listEvents(db, params);
    const rows = fetched.slice(0, EVENT_PAGE_SIZE);
    return bufferedMemberHtml(
      c,
      <EventsPage rows={rows} query={query} hasNext={fetched.length > EVENT_PAGE_SIZE} />,
    );
  });

  admin.get("/events/new", (c) => {
    declareAccess(c, { resource: "events", action: "view", route: "admin.events.create" });
    return bufferedMemberHtml(c, <EventFormPage mode="new" values={{}} errors={{}} />);
  });

  admin.post(
    "/events",
    requestBodyLimit("form"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    submitEventCreate,
  );

  admin.get("/events/:key", async (c) => {
    declareAccess(c, { resource: "events", action: "view", route: "admin.events.edit" });
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const key = c.req.param("key");
    if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
    const row = await getEvent(db, key);
    if (!row) return eventNotFound(c);
    const rosterQuery = parseRosterQuery(c.req.query());
    const { rows: roster, total: rosterTotal } = await listRoster(db, row.eventKey, rosterQuery);
    return bufferedMemberHtml(
      c,
      <EventFormPage
        mode="edit"
        row={row}
        values={await eventValues(row)}
        errors={{}}
        roster={roster}
        rosterTotal={rosterTotal}
        rosterQuery={rosterQuery}
        saved={c.req.query("saved") === "1"}
      />,
    );
  });

  admin.post(
    "/events/:key",
    requestBodyLimit("form"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitEventUpdate(c, c.req.param("key")),
  );

  admin.post(
    "/events/:key/publish",
    requestBodyLimit("action"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitEventPublish(c, c.req.param("key")),
  );

  admin.post(
    "/events/:key/cancel",
    requestBodyLimit("action"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitEventCancel(c, c.req.param("key")),
  );

  for (const action of ["rsvp-pause", "rsvp-reopen"] as const) {
    admin.post(
      `/events/:key/${action}`,
      requestBodyLimit("action"),
      throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
      (c) => submitEventRsvp(c, c.req.param("key"), action === "rsvp-reopen"),
    );
  }

  admin.post(
    "/events/:key/duplicate",
    requestBodyLimit("action"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitEventDuplicate(c, c.req.param("key")),
  );

  admin.get("/featured", async (c) => {
    declareAccess(c, {
      resource: "featured_contents",
      action: "list",
      route: "admin.featured.index",
    });
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const query = parseFeaturedListQuery(c.req.query());
    const fetched = await listFeatured(db, {
      ...query,
      published: query.published ? query.published === "1" : undefined,
    });
    const rows = fetched.slice(0, FEATURED_PAGE_SIZE);
    return bufferedMemberHtml(
      c,
      <FeaturedPage rows={rows} query={query} hasNext={fetched.length > FEATURED_PAGE_SIZE} />,
    );
  });

  admin.get("/featured/new", (c) => {
    declareAccess(c, {
      resource: "featured_contents",
      action: "view",
      route: "admin.featured.create",
    });
    return bufferedMemberHtml(
      c,
      <FeaturedFormPage
        appUrl={c.env.APP_URL}
        imageHosts={c.env.FEATURED_IMAGE_HOSTS}
        mode="new"
        values={{}}
        errors={{}}
      />,
    );
  });

  admin.post(
    "/featured",
    requestBodyLimit("featured"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitFeaturedCreate(c),
  );

  admin.get("/featured/:id", async (c) => {
    declareAccess(c, {
      resource: "featured_contents",
      action: "view",
      route: "admin.featured.edit",
    });
    const id = parseRecordId(c.req.param("id"));
    if (id === null) return featuredNotFound(c);
    const db = await dbOr503(c);
    if (!db) return adminUnavailable(c);
    const row = await getFeatured(db, id);
    if (!row) return featuredNotFound(c);
    return bufferedMemberHtml(
      c,
      <FeaturedFormPage
        appUrl={c.env.APP_URL}
        imageHosts={c.env.FEATURED_IMAGE_HOSTS}
        mode="edit"
        row={row}
        values={await featuredValues(row)}
        errors={{}}
      />,
    );
  });

  admin.post(
    "/featured/:id",
    requestBodyLimit("featured"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitFeaturedUpdate(c, c.req.param("id")),
  );

  admin.post(
    "/featured/:id/unpublish",
    requestBodyLimit("action"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitFeaturedAction(c, c.req.param("id"), "unpublish"),
  );

  admin.post(
    "/featured/:id/delete",
    requestBodyLimit("action"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitFeaturedAction(c, c.req.param("id"), "delete"),
  );

  return admin;
}

async function featuredValues(row: FeaturedEditRow): Promise<Record<string, unknown>> {
  return {
    [SAVE_BASELINE_FIELD]: await featuredSaveBaseline(row),
    title: row.title,
    body: row.body ?? "",
    url: row.url ?? "",
    image_url: row.imageUrl ?? "",
    image_alt: row.imageAlt ?? "",
    is_published: row.isPublished ? "on" : "",
    position: String(row.position),
    starts_at: row.startsAtText ?? "",
    ends_at: row.endsAtText ?? "",
  };
}

function mountDealProgramRoutes(admin: Hono<Vars>) {
  admin.get("/affiliate-programs", listAffiliatePrograms);
  admin.patch(
    "/affiliate-programs/:store",
    capAffiliatePatch,
    admitPatch,
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    saveAffiliateProgram,
  );
}

export { SESSION_GUEST_REDIRECT };
