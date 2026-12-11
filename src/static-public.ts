import {
  llmsTxt,
  mdAbout,
  mdCrossplay,
  mdFaq,
  mdJoin,
  mdPrivacy,
  mdRules,
  mdTimezonePlanner,
  STATIC_MD_CACHE,
} from "./ai-friendly/md";
import { markdownOk } from "./ai-friendly/response";
import { mdTerms } from "./ai-friendly/terms";
import { AlertRateLimit, alertRequestError } from "./alerts";
import { discordRedirectLocationFor } from "./auth/discord-redirect";
import { CROSSPLAY_MARKDOWN } from "./crossplay";
import type { Env } from "./env";
import { unhandledEndpointError } from "./error-responses";
import { dealsHubLinked, gamesIndexLinked } from "./games/routes";
import { safeRequestId } from "./http/request-log";
import { InviteConfigError, inviteDestination, isInviteConfigUsable } from "./invite";
import { rulesLastUpdated } from "./rules-last-updated";
import { PLANNER_MARKDOWN } from "./timezone-planner";

function staticMarkdownOk(request: Request, env: Env, body: string): Promise<Response> {
  return markdownOk(request, env.APP_URL, body, STATIC_MD_CACHE);
}

export const staticMarkdown = {
  "/llms.txt": (request: Request, env: Env) => staticMarkdownOk(request, env, llmsTxt(env.APP_URL)),
  "/about.md": (request: Request, env: Env) => staticMarkdownOk(request, env, mdAbout(env.APP_URL)),
  "/faq.md": (request: Request, env: Env) => staticMarkdownOk(request, env, mdFaq(env.APP_URL)),
  "/rules.md": (request: Request, env: Env) =>
    staticMarkdownOk(request, env, mdRules(env.APP_URL, rulesLastUpdated(env.RULES_LAST_UPDATED))),
  "/privacy.md": (request: Request, env: Env) =>
    staticMarkdownOk(request, env, mdPrivacy(env.APP_URL)),
  "/terms.md": (request: Request, env: Env) => staticMarkdownOk(request, env, mdTerms(env.APP_URL)),
  "/join.md": (request: Request, env: Env) =>
    staticMarkdownOk(request, env, mdJoin(env.APP_URL, inviteDestination(env.DISCORD_INVITE_URL))),
  [CROSSPLAY_MARKDOWN]: (request: Request, env: Env) =>
    staticMarkdownOk(request, env, mdCrossplay()),
  [PLANNER_MARKDOWN]: (request: Request, env: Env) =>
    staticMarkdownOk(request, env, mdTimezonePlanner(env.APP_URL)),
};

function privateRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store, private" },
  });
}

// A broken invite has its own mute window so its alerts cannot compete
// with unrelated request errors. The dynamic clock also supports time control.
const inviteAlerts = new AlertRateLimit(undefined, () => Date.now());

export const vanityRedirects = {
  "/discord": (request: Request, env: Env, requestId?: string) => {
    const configured = env.DISCORD_INVITE_URL;
    const destination = inviteDestination(configured);
    if (!isInviteConfigUsable(configured)) {
      alertRequestError(
        new InviteConfigError(),
        { method: request.method, route: "/discord", requestId },
        { limiter: inviteAlerts },
      );
    }
    return privateRedirect(destination);
  },
  // Only the OAuth entry point starts a sign-in journey and issues cookies.
  "/login": (request: Request) => privateRedirect(discordRedirectLocationFor(request)),
  "/community": () => privateRedirect("/"),
};

const handlers = new Map(Object.entries({ ...staticMarkdown, ...vanityRedirects }));

export const KIT_STATIC_TEXT_ROUTES = [...handlers.keys()].map(
  (path) => ({ method: "GET", path, enabled: true, reads: "public" }) as const,
);

function catalogDiscovery(env: Env) {
  return {
    games: gamesIndexLinked(env.IGDB_GAMES_ENABLED, env.GAMES_INDEX_ENABLED),
    deals: dealsHubLinked(env.DEALS_HUB_ENABLED),
  };
}

export function kitStaticTextFamily(env: Env) {
  if (env.KIT_ROUTE_STATIC_TEXT === "true") {
    return { flag: "true", routes: KIT_STATIC_TEXT_ROUTES };
  }
  const { games, deals } = catalogDiscovery(env);
  return {
    flag: games || deals ? "true" : undefined,
    routes: KIT_STATIC_TEXT_ROUTES.filter(({ path }) => path === "/llms.txt"),
  };
}

// The public endpoint selector owns ingress and the global response headers.
export async function fetchKitStaticText(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  const handler = handlers.get(pathname);
  if (!handler) return null;
  const id = safeRequestId(requestId);
  let response: Response;
  try {
    response =
      pathname === "/llms.txt"
        ? await staticMarkdownOk(request, env, llmsTxt(env.APP_URL, catalogDiscovery(env)))
        : await handler(request, env, id);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    response = await unhandledEndpointError(error, request, pathname, env.DISCORD_INVITE_URL, id);
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
