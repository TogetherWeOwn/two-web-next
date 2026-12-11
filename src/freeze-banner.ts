import type { Context, Next } from "hono";

type Ctx = Context<any>;

export const FREEZE_BANNER_TESTID = "freeze-banner";

export function freezeBannerEnabled(env: { FREEZE_BANNER_ENABLED?: string }): boolean {
  return env.FREEZE_BANNER_ENABLED === "true" || env.FREEZE_BANNER_ENABLED === "1";
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function freezeBannerHtml(env: {
  FREEZE_BANNER_ENABLED?: string;
  FREEZE_BANNER_DATES?: string;
}): string | null {
  if (!freezeBannerEnabled(env)) return null;
  const dates = (env.FREEZE_BANNER_DATES ?? "").trim();
  if (!dates) return null;
  return (
    `<p class="notice" role="status" data-testid="${FREEZE_BANNER_TESTID}">` +
    `Moving to our new site soon — edits frozen ${escapeHtml(dates)}. ` +
    `<a href="/privacy">Privacy page</a> updated to version 2; details in Discord.</p>`
  );
}

export async function withFreezeBanner(
  request: Request,
  path: string,
  env: { FREEZE_BANNER_ENABLED?: string; FREEZE_BANNER_DATES?: string },
  response: Response,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    path.startsWith("/auth/") ||
    response.status !== 200 ||
    !response.headers.get("content-type")?.includes("text/html")
  )
    return response;
  const banner = freezeBannerHtml(env);
  if (!banner) return response;
  const html = await response.clone().text();
  if (!html.includes("</body>") || !/<main\b[^>]*>/.test(html)) return response;
  return new Response(
    html.replace(/<main\b[^>]*>/, (main) => main + banner),
    {
      status: response.status,
      headers: response.headers,
    },
  );
}

/** Hono middleware over withFreezeBanner. */
export async function freezeBanner(c: Ctx, next: Next): Promise<void> {
  await next();
  const res = await withFreezeBanner(c.req.raw, c.req.path, c.env, c.res);
  if (res === c.res) return;
  c.res = undefined;
  c.res = res;
}
