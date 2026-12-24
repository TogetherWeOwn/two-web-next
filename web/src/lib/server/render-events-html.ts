import { render } from "svelte/server";
import type { KitEventsLoadData } from "../../../../src/kit-events";
import EventsDocument from "../EventsDocument.svelte";
import EventsFragment from "../EventsFragment.svelte";
import { siteContext } from "../site-context";
import { projectEventsCalendar } from "./events-calendar";

export interface EventsHtmlOptions {
  restoredWrite?: boolean;
  dealsLinked?: boolean;
}

const screenProps = (data: KitEventsLoadData, island: boolean) => ({
  ...projectEventsCalendar(data),
  joinResult: data.joinResult,
  island,
});

/** Renders the calendar that the events-calendar island swaps into the page. */
export async function renderEventsFragment(data: KitEventsLoadData): Promise<string> {
  const { body } = await render(EventsFragment, {
    props: {
      canonical: data.canonical,
      session: data.session,
      screen: screenProps(data, true),
    },
  });
  return body;
}

// A Kit page also loads app.css and the shared layout styles, which change this page's look.
export async function renderEventsDocument(
  data: KitEventsLoadData,
  { restoredWrite = false, dealsLinked = false }: EventsHtmlOptions = {},
): Promise<string> {
  const { head, body } = await render(EventsDocument, {
    props: {
      canonical: data.canonical,
      robots: data.robots,
      screen: screenProps(data, false),
      restoredWrite,
    },
    context: siteContext({
      dealsLinked,
      viewer: data.session && { ...data.session, moderator: data.moderator },
    }),
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><meta name="theme-color" content="#15100f"/><link rel="manifest" href="/site.webmanifest"/><link rel="icon" href="/favicon.svg" type="image/svg+xml"/><link rel="icon" href="/icons/icon-192.png" type="image/png" sizes="192x192"/><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" sizes="180x180"/><link rel="stylesheet" href="/theme-tokens.css"/>${head}</head><body class="base-theme schedule-theme kit-events-document">${body}<script src="/islands/copy-link.js" defer></script><script src="/islands/events-calendar.js" defer></script></body></html>`;
}
