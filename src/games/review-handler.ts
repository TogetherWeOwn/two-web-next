import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import {
  type gameReviewStore,
  parseReviewInput,
  REVIEW_REPORT_REASONS,
  type ReviewReportReason,
} from "./reviews";
import { dealsHubLinked } from "./routes";

/** Exact `true` for both flags; the 1033 compat packet (maybe without migration 1049) stays off. */
export const gameReviewsEnabled = (env: Pick<Env, "GAME_REVIEWS_ENABLED" | "IGDB_GAMES_ENABLED">) =>
  dealsHubLinked(env.GAME_REVIEWS_ENABLED) && env.IGDB_GAMES_ENABLED === "true";

const reviewPath = /^\/game-reviews\/([a-z0-9]+(?:-[a-z0-9]+)*)(\/reports|\/form)?$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function route(method: string, path: string, id: string) {
  return {
    method,
    path,
    enabled: true,
    reads: "public", // The handler checks Origin and the body before resolving the session.
    dynamic: {
      id,
      matches: (raw: string, decoded: string) => {
        const match = raw === decoded ? reviewPath.exec(raw) : null;
        return match !== null && (match[2] ?? "") === id.slice("/game-reviews/[slug]".length);
      },
    },
  } as const;
}

export const KIT_GAME_REVIEW_ROUTES = [
  ...["GET", "PUT", "DELETE"].map((method) =>
    route(method, "/game-reviews/:slug", "/game-reviews/[slug]"),
  ),
  route("POST", "/game-reviews/:slug/reports", "/game-reviews/[slug]/reports"),
  route("POST", "/game-reviews/:slug/form", "/game-reviews/[slug]/form"),
];

type Dependencies = {
  principal: () => Promise<string | 401 | 403 | 503>;
  store: () => Promise<ReturnType<typeof gameReviewStore>>;
  limitRequest: () => Promise<Response | null>;
};

/** Only a current-bearer member writes; `lineage` is null for a grace-window predecessor cookie. */
export async function reviewWriter(auth: {
  session: { userId: string; member: boolean };
  lineage: () => Promise<string | null>;
}) {
  if (!auth.session.member) return 403;
  return (await auth.lineage()) ? auth.session.userId : 401;
}

const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
const reply = (status: number) => new Response(null, { status, headers });

async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    return null;
  const body = await readCappedBody(request, 8_192);
  try {
    return body.truncated ? null : (JSON.parse(body.text) as unknown);
  } catch {
    return null;
  }
}

function parseReport(value: unknown): { review: string; reason: ReviewReportReason } | null {
  if (typeof value !== "object" || value === null) return null;
  const { review, reason, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || typeof review !== "string" || !uuid.test(review)) return null;
  return REVIEW_REPORT_REASONS.includes(reason as ReviewReportReason)
    ? { review, reason: reason as ReviewReportReason }
    : null;
}

const FORM_BYTES = 32_768; // Fits 2,000 percent-encoded four-byte code points.
const FORM_OUTCOMES = { save: "saved", delete: "deleted", report: "reported" } as const;
const FORM_WRITES: Record<
  keyof typeof FORM_OUTCOMES,
  (form: URLSearchParams) => [method: string, path: string, body?: object]
> = {
  save: (f: URLSearchParams) => [
    "PUT",
    "",
    {
      rating: Number(f.get("rating")),
      // Textareas submit CRLF; count line breaks once, as the browser's maxlength does.
      body: f.get("body")?.replace(/\r\n?/g, "\n") ?? null,
      consent: f.get("consent") === "yes",
    },
  ],
  delete: () => ["DELETE", ""],
  report: (f: URLSearchParams) => [
    "POST",
    "/reports",
    { review: f.get("review"), reason: f.get("reason") },
  ],
};

/**
 * The no-JavaScript form on /games/<slug>. Each action replays as the JSON write
 * above, so the same Origin, input, session and throttle checks run, then it
 * redirects back to the page with the outcome.
 */
async function handleForm(request: Request, slug: string, env: ReviewEnv, deps: Dependencies) {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const raw =
    type === "application/x-www-form-urlencoded" ? await readCappedBody(request, FORM_BYTES) : null;
  const form = new URLSearchParams(raw && !raw.truncated ? raw.text : "");
  const action = form.get("action") ?? "";
  let outcome: string | number = 400;
  if (Object.hasOwn(FORM_WRITES, action)) {
    const [method, path, body] = FORM_WRITES[action as keyof typeof FORM_OUTCOMES](form);
    const write = new Request(new URL(`/game-reviews/${slug}${path}`, request.url), {
      method,
      body: body && JSON.stringify(body),
      headers: { origin: request.headers.get("origin") ?? "", "content-type": "application/json" },
    });
    const { status } = await handleGameReviewRequest(write, env, deps);
    outcome = status < 300 ? FORM_OUTCOMES[action as keyof typeof FORM_OUTCOMES] : status;
  }
  const location = `/games/${slug}?review=${outcome}#reviews`;
  return new Response(null, { status: 303, headers: { ...headers, location } });
}

type ReviewEnv = Pick<Env, "APP_URL" | "GAME_REVIEWS_ENABLED" | "IGDB_GAMES_ENABLED">;

/** The public review read and member writes for one game. */
export async function handleGameReviewRequest(
  request: Request,
  env: ReviewEnv,
  deps: Dependencies,
): Promise<Response> {
  if (!gameReviewsEnabled(env)) return reply(404);
  const match = reviewPath.exec(new URL(request.url).pathname);
  const slug = match?.[1];
  if (!slug || slug.length > 55) return reply(404);
  if (match[2] === "/form")
    return request.method === "POST" ? handleForm(request, slug, env, deps) : reply(405);
  const reporting = match[2] === "/reports";
  const method = request.method;
  if (!(reporting ? ["POST"] : ["GET", "HEAD", "PUT", "DELETE"]).includes(method))
    return reply(405);
  // The public read: visible reviews and the score only, with no author or session lookup.
  if (method === "GET" || method === "HEAD") {
    const read = Response.json(await (await deps.store()).publicReviews(slug), { headers });
    return method === "HEAD" ? new Response(null, read) : read;
  }
  if (request.headers.get("origin") !== new URL(env.APP_URL).origin) return reply(403);

  const input = method === "DELETE" ? null : await readJson(request);
  const review = method === "PUT" ? parseReviewInput(input) : null;
  const report = reporting ? parseReport(input) : null;
  if ((method === "PUT" && !review) || (reporting && !report)) return reply(400);

  const memberId = await deps.principal();
  if (typeof memberId === "number") return reply(memberId);
  const limited = await deps.limitRequest();
  if (limited) return limited;
  const store = await deps.store();
  // Always 204: the answer must not reveal a review's status beyond the public feed.
  if (report)
    return store.report(memberId, slug, report.review, report.reason).then(() => reply(204));
  if (review) {
    if (!(await store.save(memberId, slug, review))) return reply(404);
    return Response.json({ status: "pending" }, { headers });
  }
  return reply((await store.remove(memberId, slug)) ? 204 : 404);
}
