import { afterAll, inject } from "vitest";
import { parseEventListQuery } from "../../src/admin/event-list";
import { buildEventListView } from "../../src/admin/kit-events";
import { resolveKitEventEdit } from "../../src/admin/kit-event-edit";
import { resolveKitFeaturedList } from "../../src/admin/kit-featured";
import {
  JOIN_RETENTION_DAYS,
  type ActivityLogViewerRow,
  type JoinAttemptRow,
  type RosterEntry,
} from "../../src/admin/reads";
import type { EventListRow, FeaturedRow } from "../../src/admin/store";
import {
  joinAttemptsUrl,
  parseActivityLogQuery,
  parseJoinAttemptsQuery,
  type ListParams,
} from "../../src/admin/table-list";
import { formatAdminTime } from "../../src/admin/chronology";
import { JOIN_OUTCOMES } from "../../src/join/service";
import type { Db } from "../../src/db/index";
import type { SitePage } from "../../src/site-page";
import { eventRow } from "./admin-validation-correction";
import { withoutSvelteMarkers } from "./html-text";
import { createKitSsrRenderer } from "./kit-ssr-render";
import type {} from "./site-pages-context";

const { renderSitePage } = (await import(/* @vite-ignore */ inject("sitePages"))) as {
  renderSitePage: (page: SitePage) => string;
};

export function renderAdminPage(page: SitePage) {
  return withoutSvelteMarkers(renderSitePage(page));
}

const pages = new Map<string, ReturnType<typeof createKitSsrRenderer>>();
afterAll(async () => {
  for (const page of pages.values()) (await page).cleanup();
});

export async function renderAdminRoute(route: string, data: Record<string, unknown>) {
  let page = pages.get(route);
  if (!page) {
    page = createKitSsrRenderer(`web/src/routes/admin/${route}/+page.svelte`);
    pages.set(route, page);
  }
  return withoutSvelteMarkers((await page).renderPage(data));
}

export function renderEvents(rows: EventListRow[], query = parseEventListQuery({})) {
  return renderAdminRoute("events", buildEventListView(query, rows));
}

export async function renderRoster(rows: RosterEntry[], params: ListParams = {}) {
  const result = await resolveKitEventEdit(eventRow.eventKey, params, {
    db: {} as Db,
    get: async () => eventRow,
    list: async () => ({ rows, total: rows.length }),
  });
  if (result.kind !== "ok") throw new Error(result.kind);
  return renderAdminRoute("events/[key]", { view: result.view });
}

export async function renderFeatured(rows: FeaturedRow[], params: ListParams = {}, now?: Date) {
  const result = await resolveKitFeaturedList(params, {
    db: {} as Db,
    list: async () => rows,
    now,
  });
  if (result.kind !== "ok") throw new Error(result.kind);
  return renderAdminRoute("featured", {
    ...result,
    positionHeader: { text: "Position" },
    updatedHeader: { text: "Last changed" },
  });
}

export function renderActivity(rows: ActivityLogViewerRow[]) {
  return renderAdminRoute("activity-log", {
    rows: rows.map((row) => ({ ...row, createdAt: formatAdminTime(row.createdAt).iso })),
    query: parseActivityLogQuery({}),
    hasNext: false,
  });
}

export function renderAttempts(rows: JoinAttemptRow[], page = 1, hasNext = false) {
  const query = parseJoinAttemptsQuery({ page: String(page) });
  return renderAdminRoute("join-attempts", {
    rows: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    query,
    hasNext,
    prevUrl: page > 1 ? joinAttemptsUrl(query, page - 1) : null,
    nextUrl: hasNext ? joinAttemptsUrl(query, page + 1) : null,
    outcomes: JOIN_OUTCOMES,
    retentionDays: JOIN_RETENTION_DAYS,
  });
}
