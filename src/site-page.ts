import type { SuggestedEvent } from "./events/suggestions";
import type { KitErrorStatus } from "./kit-errors";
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

export type SitePage = SiteErrorPage | AdminErrorPage | HotzoneRefusalPage | SiteRecoveryPage;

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
