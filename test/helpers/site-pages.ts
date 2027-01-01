import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { svelteServerBundle } from "./kit-ssr-render";

const web = resolve(import.meta.dirname, "../../web/src");
const lib = join(web, "lib");
const admin = resolve(import.meta.dirname, "../../src/admin");

const entry = `
import { render } from "svelte/server";
import { siteContext } from "#lib/site-context.ts";
import AdminError from ${JSON.stringify(join(lib, "AdminError.svelte"))};
import AdminEventEdit from ${JSON.stringify(join(lib, "AdminEventEdit.svelte"))};
import AdminEventNew from ${JSON.stringify(join(lib, "AdminEventNew.svelte"))};
import { featuredFormView } from ${JSON.stringify(join(admin, "kit-featured-edit.ts"))};
import ErrorShell from ${JSON.stringify(join(lib, "ErrorShell.svelte"))};
import CalendarCard from ${JSON.stringify(join(lib, "CalendarCard.svelte"))};
import CalendarGrid from ${JSON.stringify(join(lib, "CalendarGrid.svelte"))};
import EventGone from ${JSON.stringify(join(lib, "EventGone.svelte"))};
import Home from ${JSON.stringify(join(web, "routes/+page.svelte"))};
import SiteMetadata from ${JSON.stringify(join(lib, "SiteMetadata.svelte"))};
import EventDetail from ${JSON.stringify(join(lib, "EventDetail.svelte"))};
import PastEvents from ${JSON.stringify(join(web, "routes/events/past/+page.svelte"))};
import EventMetadata from ${JSON.stringify(join(lib, "EventMetadata.svelte"))};
import EventReview from ${JSON.stringify(join(lib, "EventReview.svelte"))};
import EventRoster from ${JSON.stringify(join(lib, "EventRoster.svelte"))};
import EventRsvp from ${JSON.stringify(join(lib, "EventRsvp.svelte"))};
import EventShare from ${JSON.stringify(join(lib, "EventShare.svelte"))};
import EventsSearchTooLong from ${JSON.stringify(join(lib, "EventsSearchTooLong.svelte"))};
import FeaturedForm from ${JSON.stringify(join(lib, "FeaturedForm.svelte"))};
import HotzoneRefusal from ${JSON.stringify(join(lib, "HotzoneRefusal.svelte"))};
import OpsOverrides from ${JSON.stringify(join(lib, "OpsOverrides.svelte"))};
import ProfileView from ${JSON.stringify(join(lib, "ProfileView.svelte"))};
import Recovery from ${JSON.stringify(join(lib, "Recovery.svelte"))};
import RsvpRefusal from ${JSON.stringify(join(lib, "RsvpRefusal.svelte"))};
import { buildEventCreateView } from ${JSON.stringify(join(admin, "kit-event-create.ts"))};
import { refusedEventEditorView } from ${JSON.stringify(join(admin, "kit-event-edit.ts"))};

const template = ${JSON.stringify(readFileSync(join(web, "app.html"), "utf8"))};

export { renderEventsDocument, renderEventsFragment } from ${JSON.stringify(join(lib, "server/render-events-html.ts"))};

const document = (component, props, viewer = null) => {
  const { head, body } = render(component, { props, context: siteContext({ viewer }) });
  return template
    .replace("%sveltekit.head%", () => head)
    .replace("%sveltekit.body%", () => body);
};

const pages = {
  "admin-error": AdminError,
  error: ErrorShell,
  "events-search-too-long": EventsSearchTooLong,
  "hotzone-refusal": HotzoneRefusal,
  "ops-overrides": OpsOverrides,
  "rsvp-refusal": RsvpRefusal,
};

export function renderSitePage({ kind, ...page }) {
  if (kind === "recovery") return document(Recovery, page.recovery);
  if (kind === "admin-event-new")
    return document(AdminEventNew, buildEventCreateView(page.values, page.errors));
  if (kind === "admin-event-edit")
    return document(AdminEventEdit, { view: refusedEventEditorView(page) });
  if (kind === "featured-form") return document(FeaturedForm, featuredFormView(page));
  if (kind === "profile-draft") {
    return document(ProfileView, { ...page, isOwner: true, statsDraftWarning: true });
  }
  return document(pages[kind], page);
}

export const renderHome = (data) => document(Home, { data }, data.session);
export const renderEventGone = (model) => document(EventGone, { model });
export const renderSiteMetadata = (props) => document(SiteMetadata, props);
export const renderEventDetail = (model) => document(EventDetail, { model },
  model.viewerAuthenticated ? {
    username: model.viewerUsername,
    member: model.viewerMember,
    moderator: model.viewerModerator,
  } : null,
);
export const renderPastEvents = (data) => document(PastEvents, { data });
export const renderCalendarGrid = (props) => render(CalendarGrid, { props }).body;
export const renderCalendarCard = (props) => render(CalendarCard, { props }).body;
export const renderEventRsvp = (model) => render(EventRsvp, { props: { model } }).body;

export function renderEventReview(review, part) {
  return render(EventReview, { props: { review, part } }).body;
}

export function renderEventLeaves(model) {
  const leaf = (component) => render(component, { props: { model } }).body;
  return {
    metadata: leaf(EventMetadata),
    rsvp:
      model.viewerModerator && model.review
        ? renderEventReview(model.review, "rsvp")
        : leaf(EventRsvp),
    roster: leaf(EventRoster),
    share: leaf(EventShare),
  };
}
`;

/** Builds the Svelte pages behind web/src/routes/__site once for a test run. */
export async function buildSitePages(): Promise<{ url: string; cleanup: () => void }> {
  const scratch = mkdtempSync(join(tmpdir(), "site-pages-"));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  try {
    const source = join(scratch, "entry.mjs");
    const outfile = join(scratch, "bundle.mjs");
    writeFileSync(source, entry);
    await svelteServerBundle(source, outfile);
    return { url: pathToFileURL(outfile).href, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
