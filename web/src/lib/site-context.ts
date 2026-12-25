import { getContext, setContext } from "svelte";
import type { Session } from "../../../src/env";

export type Viewer = Pick<Session, "username" | "member" | "moderator">;

/** What the server knows about this request that the header and footer show. */
export type SiteContext = { dealsLinked: boolean; viewer: Viewer | null };

const key = Symbol("site");
const nothingKnown: SiteContext = { dealsLinked: false, viewer: null };

export function provideSite(site: () => SiteContext): void {
  setContext(key, site);
}

export function useSite(): () => SiteContext {
  return getContext<(() => SiteContext) | undefined>(key) ?? (() => nothingKnown);
}

export function siteContext(site: Partial<SiteContext>): Map<symbol, () => SiteContext> {
  return new Map([[key, () => ({ ...nothingKnown, ...site })]]);
}
