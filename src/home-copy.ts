import type { Rank } from "./counts";
import type { KitSession, KitSessionStatus } from "./kit-session";
import type { JoinResult } from "./return-journey";

export const HOME_NOTICES = {
  joined: "You're in. Welcome to the TWO Discord.",
  already_member: "Signed in. You're already in the TWO Discord.",
  join_failed:
    "Signed in, but we couldn't add you to the Discord automatically. Use the invite link below.",
  signin_failed: "Discord sign-in didn't complete. Please try again.",
  signin_denied:
    "You cancelled the Discord sign-in, so we didn't sign you in. Nothing changed — try again whenever you like.",
  signin_unavailable:
    "Discord did not answer just now, so we could not sign you in. This is on Discord, not you — please try again in a minute.",
  signout_incomplete:
    "This browser was already signed out, so we couldn't sign out your other devices. Sign in again to sign them out.",
} as const;

export type HomeNotice = keyof typeof HOME_NOTICES;

/** The `?n=` value the homepage accepts: exactly one of these keys, else no notice. */
export function parseHomeNotice(value: string | null): HomeNotice | null {
  if (!value || !Object.hasOwn(HOME_NOTICES, value)) return null;
  return value as HomeNotice;
}

const FLASH_SUPPRESSED_NOTICES: ReadonlySet<string> = new Set([
  "join_failed",
  "signin_failed",
  "signin_denied",
  "signin_unavailable",
  "signout_incomplete",
]);

export function resolveHomeFlash(
  notice: HomeNotice | null,
  flash: JoinResult | null,
): JoinResult | null {
  if (notice && FLASH_SUPPRESSED_NOTICES.has(notice)) return null;
  return flash;
}

export const HOME_JOIN_RESULT_COPY = {
  added: "You are in. Finish Discord's rules screening before you can post.",
  alreadyInServer: "You are already in the server.",
  reinvite: "Rejoin with the Discord invite",
} as const;

export const JOIN_INTRO = "Approve once with Discord and we will add you to the server.";

/** The whole community ladder, in order. Counts stay null until the bot supplies them. */
export const FALLBACK_RANKS: Rank[] = [
  { key: "prospect", label: "Prospect", memberCount: null },
  { key: "member", label: "Member", memberCount: null },
];

export type HomePageStateInput = {
  status: KitSessionStatus | undefined;
  noticeRaw: string | null;
  flash: JoinResult | null;
};

export type HomePageState = {
  sessionUnavailable: boolean;
  notice: HomeNotice | null;
  joinResult: JoinResult | null;
};

export function resolveHomePageState(input: HomePageStateInput): HomePageState {
  const sessionUnavailable = input.status === "unknown";
  const notice = parseHomeNotice(input.noticeRaw);
  return { sessionUnavailable, notice, joinResult: resolveHomeFlash(notice, input.flash) };
}

export type HomeFlashConsumptionInput = {
  method: string;
  flash: JoinResult | null;
  cookieName: string;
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
};

export function applyHomeFlashConsumption(input: HomeFlashConsumptionInput): void {
  if (input.method !== "GET" || !input.flash) return;
  input.cookies.delete(input.cookieName, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });
}

export type HomeResponsePolicyLocals = {
  status?: KitSessionStatus | undefined;
  session?: KitSession | null;
  joinResult?: JoinResult | null;
};

export type HomeResponsePolicyInput = {
  locals: HomeResponsePolicyLocals;
  noticeRaw: string | null;
  method: string;
  cookieName: string;
  cookies: HomeFlashConsumptionInput["cookies"];
  setHeaders: (headers: Record<string, string>) => void;
};

export type HomeResponsePolicyOutput = {
  session: KitSession | null;
  sessionUnavailable: boolean;
  notice: HomeNotice | null;
  joinResult: JoinResult | null;
};

export function homeSessionFor(locals: HomeResponsePolicyLocals): KitSession | null {
  return locals.status === "authenticated" ? (locals.session ?? null) : null;
}

export function applyHomeResponsePolicy(input: HomeResponsePolicyInput): HomeResponsePolicyOutput {
  const session = homeSessionFor(input.locals);
  const flash = input.locals.joinResult ?? null;
  const { sessionUnavailable, notice, joinResult } = resolveHomePageState({
    status: input.locals.status,
    noticeRaw: input.noticeRaw,
    flash,
  });
  applyHomeFlashConsumption({
    method: input.method,
    flash,
    cookieName: input.cookieName,
    cookies: input.cookies,
  });
  input.setHeaders({ "cache-control": "private, no-store" });
  return { session, sessionUnavailable, notice, joinResult };
}
