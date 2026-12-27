import type { EventRow } from "./admin/store";
import type { OpsOverridesPanel } from "./admin/ops-overrides";
import type { FeaturedEditRow } from "./admin/store-featured";
import type { SuggestedEvent } from "./events/suggestions";
import type { RsvpRefusalModel } from "./events/rsvp-refusal";
import type { KitErrorStatus } from "./kit-errors";
import type { KitProfileWriteDraft } from "./profiles/kit-write";
import type { RecoveryModel } from "./recovery-outcome";

export interface SiteErrorPage {
  kind: "error";
  code: KitErrorStatus;
  supportReference?: string;
  adminBack?: { href: string; label: string };
  returnTo?: { href: string; label: string };
  suggestions?: SuggestedEvent[];
  ownProfileOnly?: boolean;
}

export interface HotzoneRefusalPage {
  kind: "hotzone-refusal";
  code: 400 | 404;
  supportReference?: string;
}

export interface SiteRecoveryPage {
  kind: "recovery";
  recovery: RecoveryModel;
}

export interface AdminErrorPage {
  kind: "admin-error";
  heading: string;
  detail?: string;
  recovery?: { href: string; label: string }[];
}

export interface AdminEventNewPage {
  kind: "admin-event-new";
  values: Record<string, unknown>;
  errors: Record<string, string>;
}

export interface AdminEventEditPage {
  kind: "admin-event-edit";
  row: EventRow;
  values: Record<string, unknown>;
  errors: Record<string, string>;
  saveRefused?: "stale" | "unverified";
  rosterHiddenNotice?: boolean;
}

/** The featured editor holding a refused draft. `row` is the saved slot, absent for a new one. */
export interface FeaturedFormPage {
  kind: "featured-form";
  row?: FeaturedEditRow;
  values: Record<string, unknown>;
  errors: Record<string, string>;
  saveRefused?: "stale" | "unverified";
  appUrl: string;
  imageHosts?: string;
}

/** `panel` is absent when the request carries no accepted control bearer. */
export interface OpsOverridesPage {
  kind: "ops-overrides";
  panel?: OpsOverridesPanel;
}

export type RsvpRefusalPage = { kind: "rsvp-refusal" } & RsvpRefusalModel;

export type ProfileDraftPage = { kind: "profile-draft"; appUrl: string } & Omit<
  KitProfileWriteDraft,
  "status"
>;

export interface EventsSearchTooLongSitePage {
  kind: "events-search-too-long";
  appUrl: string;
}

export type SitePage =
  | SiteErrorPage
  | AdminErrorPage
  | AdminEventNewPage
  | AdminEventEditPage
  | EventsSearchTooLongSitePage
  | FeaturedFormPage
  | HotzoneRefusalPage
  | OpsOverridesPage
  | ProfileDraftPage
  | RsvpRefusalPage
  | SiteRecoveryPage;

export type SitePageRenderer = (page: SitePage) => Promise<string>;

let renderer: SitePageRenderer | undefined;

export function installSitePageRenderer(next: SitePageRenderer): void {
  renderer = next;
}

/** Renders a page that a handler answers with, instead of a route's own page. */
export function renderSitePage(page: SitePage): Promise<string> {
  if (!renderer) throw new Error("No site page renderer is installed.");
  return renderer(page);
}
