import type { DiscordWidgetSnapshot } from "../discord-widget";
import { readReturnJourney } from "../kit-session";
import type { JOIN_START_FAILED_NOTICE } from "./route-shared";
import { JOIN_RESULT_COOKIE, type JoinResult } from "../return-journey";

export type JoinPageCacheControl = "private, no-store" | "no-store" | "public, max-age=3600";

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

export function joinPageCacheControl(
  joinResult: JoinResult | null,
  snapshot: DiscordWidgetSnapshot | null | undefined,
  live = false,
): JoinPageCacheControl {
  if (joinResult) return "private, no-store";
  if (snapshot || live) return "no-store";
  return "public, max-age=3600";
}

type JoinPagePolicyInput = {
  request: Request;
  sessionSecret: string;
  snapshot: DiscordWidgetSnapshot | null | undefined;
  /** The page shows live Discord data, which a stored copy would get wrong. */
  live?: boolean;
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

export async function applyJoinPageResponsePolicy({
  request,
  sessionSecret,
  snapshot,
  live,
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
    "cache-control": joinPageCacheControl(joinResult, snapshot, live),
    vary: "Cookie",
  });
  return { joinResult };
}
