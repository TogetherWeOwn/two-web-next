import { inject } from "vitest";
import type { SavedEventReview } from "../../src/admin/event-saved-review";
import type { KitEventDetailModel } from "../../src/events/kit-detail";
import type {} from "./site-pages-context";

interface EventLeafRenderers {
  renderEventLeaves: (model: KitEventDetailModel) => {
    metadata: string;
    rsvp: string;
    roster: string;
    share: string;
  };
  renderEventReview: (review: SavedEventReview, part: "banner" | "actions" | "rsvp") => string;
}

/** The shipped Svelte parts of the event page. */
export const { renderEventLeaves, renderEventReview } = (await import(
  /* @vite-ignore */ inject("sitePages")
)) as EventLeafRenderers;
