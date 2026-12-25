import { inject } from "vitest";
import {
  FALLBACK_RANKS,
  HOME_JOIN_RESULT_COPY,
  HOME_NOTICES,
  JOIN_INTRO,
} from "../../src/home-copy";
import { withoutSvelteMarkers } from "./html-text";

const pages = await import(/* @vite-ignore */ inject("sitePages"));
export const renderHome = (data: Record<string, unknown>) =>
  withoutSvelteMarkers(
    pages.renderHome({
      nowMs: Date.now(),
      homeCopy: { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO },
      ...data,
    }),
  );
