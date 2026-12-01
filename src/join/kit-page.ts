// Kit GET /join shared core (SvelteKit migration).
//
// The Kit load (web/src/routes/join/+page.server.ts) is a thin env binding;
// the cache contract lives here so the root suite pins it. Every /join
// variant answers private, no-store, the same as the Hono joinPage render in
// src/index.tsx: a join-result flash is viewer-specific, a presence snapshot
// says "now", and the page must never be reused under another referrer once
// the edge injects the speed-only Web Analytics beacon (docs/rum-web-vitals.md).
// Vary: Cookie stays on every variant because the representation depends on
// the flash cookie even when the view has nothing to consume.
import { readReturnJourney } from "../kit-session";
import type { JOIN_START_FAILED_NOTICE } from "./route-shared";
import { JOIN_RESULT_COOKIE, type JoinResult } from "../return-journey";

/**
 * The `?notice=` value Kit accepts: exactly the store-down bounce value, else
 * no notice. Same exact-match rule as the Hono GET /join handler
 * (`./route-page.ts` against `JOIN_START_FAILED_NOTICE`): a hostile, mistyped
 * or empty value renders the plain page and leaves no trace in the HTML or
 * the load data. Type-only import keeps this module free of the journey
 * store's runtime graph for the Kit worker.
 */
export function parseJoinNotice(value: string | null): typeof JOIN_START_FAILED_NOTICE | null {
  return value === "start-failed" ? value : null;
}

export const JOIN_PAGE_CACHE_CONTROL = "private, no-store";

type JoinPagePolicyInput = {
  request: Request;
  sessionSecret: string;
  cookies: {
    delete: (
      name: string,
      options: {
        path: string;
        secure: boolean;
        httpOnly: boolean;
        sameSite: "lax";
      },
    ) => void;
  };
  setHeaders: (headers: Record<string, string>) => void;
};

/** Apply the Kit /join flash-consumption and cache policy for a response. */
export async function applyJoinPageResponsePolicy({
  request,
  sessionSecret,
  cookies,
  setHeaders,
}: JoinPagePolicyInput): Promise<{ joinResult: JoinResult | null }> {
  const { joinResult } = await readReturnJourney(request, sessionSecret);
  if (joinResult) {
    cookies.delete(JOIN_RESULT_COOKIE, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
  }
  setHeaders({
    "cache-control": JOIN_PAGE_CACHE_CONTROL,
    vary: "Cookie",
  });
  return { joinResult };
}
