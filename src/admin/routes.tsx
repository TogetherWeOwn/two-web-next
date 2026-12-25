import { WRITE_THROTTLE_PER_MINUTE, throttle } from "../throttle";
import { requestBodyLimit } from "../body-limit";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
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
import {
  admitPatch,
  capAffiliatePatch,
  listAffiliatePrograms,
  saveAffiliateProgram,
} from "./affiliate-programs";
import { submitEventCancel } from "./event-cancel";
import { submitEventDuplicate } from "./event-duplicate";
import { submitEventCreate } from "./event-form";
import { submitEventPublish } from "./event-publish";
import { submitEventRsvp } from "./event-rsvp";
import { submitEventUpdate } from "./event-update";
import { submitFeaturedAction } from "./featured-actions";
import { submitFeaturedCreate, submitFeaturedUpdate } from "./featured-write";
import { eventEditUrl } from "./event-edit-url";
import { type AdminOverrides, adminGuard } from "./guard";
import {
  featuredLegacyCreate,
  featuredLegacyEdit,
  featuredLegacyIndex,
  legacyRedirect,
} from "./legacy-bookmarks";
import type { SessionStore } from "../sessions";
type Vars = QueuePreviewVars;

const SESSION_GUEST_REDIRECT = "/auth/discord";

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

  admin.post(
    "/events",
    requestBodyLimit("form"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    submitEventCreate,
  );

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

  admin.post(
    "/featured",
    requestBodyLimit("featured"),
    throttle("admin-write", WRITE_THROTTLE_PER_MINUTE),
    (c) => submitFeaturedCreate(c),
  );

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
