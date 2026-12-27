import { inject } from "vitest";
import type { KitEventsLoadData } from "../../src/kit-events";
import type {} from "./site-pages-context";

type EventsRenderers = typeof import("../../web/src/lib/server/render-events-html") & {
  renderSitePage: (page: { kind: string; appUrl: string }) => string;
};

/** Renders /events as web/src/routes/events/+server.ts does, with the shipped Svelte components. */
export async function renderEventsHtml(
  data: KitEventsLoadData | { queryTooLong: true; appUrl: string },
  headers: Record<string, string>,
  restoredWrite = false,
  island = false,
) {
  const pages = (await import(/* @vite-ignore */ inject("sitePages"))) as EventsRenderers;
  const body = data.queryTooLong
    ? pages.renderSitePage({ kind: "events-search-too-long", appUrl: data.appUrl })
    : island
      ? await pages.renderEventsFragment(data)
      : await pages.renderEventsDocument(data, { restoredWrite });
  return {
    status: 200,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" } as Record<string, string>,
    body,
  };
}

export async function renderEventsPage(data: KitEventsLoadData): Promise<string> {
  return (await renderEventsHtml(data, {})).body;
}
