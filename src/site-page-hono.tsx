import { EventFormPage } from "./admin/pages/event-form";
import { OpsOverridesPage } from "./admin/ops-overrides-hono";
import { FeaturedFormPage } from "./admin/pages/featured-form";
import { ErrorPage } from "./admin/pages/shell";
import {
  BadRequestPage,
  ForbiddenPage,
  GonePage,
  InternalErrorPage,
  MaintenancePage,
  NotFoundPage,
  OwnProfileOnlyPage,
  PayloadTooLargePage,
  RateLimitedPage,
  renderErrorDocument,
} from "./error-pages";
import { renderRsvpRefusal } from "./events/rsvp-refusal-hono";
import { EventsSearchTooLongPage } from "./events/pages";
import { HotzoneBadSeasonPage, HotzoneSignalNotFoundPage } from "./hotzones/pages";
import { ProfilePage } from "./profiles/pages";
import { honoRecoveryRenderer } from "./recovery-hono";
import type { SiteErrorPage, SitePage } from "./site-page";

function errorPage({ code, supportReference, ...page }: SiteErrorPage) {
  if (page.ownProfileOnly) return <OwnProfileOnlyPage />;
  switch (code) {
    case 400:
    case 415:
      return <BadRequestPage code={`${code}`} />;
    case 403:
      return <ForbiddenPage supportReference={supportReference} />;
    case 404:
      return <NotFoundPage suggestions={page.suggestions} />;
    case 410:
      return <GonePage supportReference={supportReference} />;
    case 413:
      return (
        <PayloadTooLargePage
          returnHref={page.returnTo?.href}
          returnLabel={page.returnTo?.label}
          supportReference={supportReference}
        />
      );
    case 429:
      return <RateLimitedPage supportReference={supportReference} adminBack={page.adminBack} />;
    case 503:
      return <MaintenancePage supportReference={supportReference} />;
    default:
      return <InternalErrorPage supportReference={supportReference} />;
  }
}

/** Renders site pages in the local Hono Worker, which has no SvelteKit renderer. */
export function renderHonoSitePage(page: SitePage): Promise<string> {
  if (page.kind === "recovery") return renderErrorDocument(honoRecoveryRenderer(page.recovery));
  if (page.kind === "admin-error") {
    const { heading, detail, recovery } = page;
    return renderErrorDocument(<ErrorPage heading={heading} detail={detail} recovery={recovery} />);
  }
  if (page.kind === "admin-event-new") {
    const { values, errors } = page;
    return renderErrorDocument(<EventFormPage mode="new" values={values} errors={errors} />);
  }
  if (page.kind === "admin-event-edit") {
    const { kind: _kind, ...props } = page;
    return renderErrorDocument(<EventFormPage mode="edit" {...props} />);
  }
  if (page.kind === "featured-form") {
    const { kind, row, ...form } = page;
    return renderErrorDocument(
      <FeaturedFormPage {...form} mode={row ? "edit" : "new"} row={row} />,
    );
  }
  if (page.kind === "ops-overrides") {
    return renderErrorDocument(<OpsOverridesPage panel={page.panel} />);
  }
  if (page.kind === "error") return renderErrorDocument(errorPage(page));
  if (page.kind === "rsvp-refusal") return renderErrorDocument(renderRsvpRefusal(page));
  if (page.kind === "events-search-too-long") {
    return renderErrorDocument(<EventsSearchTooLongPage appUrl={page.appUrl} />);
  }
  if (page.kind === "profile-draft") {
    const { kind: _, ...draft } = page;
    return renderErrorDocument(<ProfilePage {...draft} isOwner statsDraftWarning />);
  }
  const Refusal = page.code === 400 ? HotzoneBadSeasonPage : HotzoneSignalNotFoundPage;
  return renderErrorDocument(<Refusal supportReference={page.supportReference} />);
}
