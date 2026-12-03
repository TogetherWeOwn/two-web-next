import { Context } from "hono";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { payloadTooLarge } from "../error-responses";
import { internalErrorHandler } from "../errors";
import { gameReviewsEnabled } from "../games/review-handler";
import { gameReviewStore } from "../games/reviews";
import { jsonRefusal } from "../json-refusal";
import { bufferedMemberJson } from "../member-reads";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import { dbFor } from "./db";
import { adminGuard } from "./guard";
import type { QueuePreviewVars } from "./queue-preview";

const index = "/admin/game-reviews";
const decide = "/admin/game-reviews/:id";
const decidePath =
  /^\/admin\/game-reviews\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const DECISION_BYTES = 1_024;
const revision = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// The moderator queue for member game reviews. Both endpoints own moderator
// admission and the read-audit boundary, and answer 404 while the flag is off.
export const KIT_GAME_REVIEW_ADMIN_ROUTES = [
  { method: "GET", path: index, enabled: true, reads: "public" },
  {
    method: "POST",
    path: decide,
    enabled: true,
    reads: "public",
    dynamic: { id: "/admin/game-reviews/[id]", matches: (path: string) => decidePath.test(path) },
  },
] as const;

const admitModerator = adminGuard(undefined, index);

/** `{ status: "visible" | "hidden", revision }`, where revision is the queue's ISO timestamp. */
function parseDecision(value: unknown) {
  if (typeof value !== "object" || value === null) return null;
  const { status, revision: seen, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || (status !== "visible" && status !== "hidden")) return null;
  if (typeof seen !== "string" || !revision.test(seen)) return null;
  const at = new Date(seen);
  return Number.isNaN(at.getTime()) || at.toISOString() !== seen
    ? null
    : { status: status as "visible" | "hidden", at };
}

async function readDecision(request: Request) {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return "unsupported" as const;
  // A declared or streamed overflow is refused before the throttle, as on the affiliate route.
  const body = await readCappedBody(request, DECISION_BYTES);
  if (body.truncated) return "too_large";
  try {
    return parseDecision(JSON.parse(body.text));
  } catch {
    return null;
  }
}

// The dispatcher checked origin and path. Both owners use the same moderator guard.
export async function fetchKitGameReviewQueue(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const read = path === index && (request.method === "GET" || request.method === "HEAD");
  const id = request.method === "POST" ? decidePath.exec(path)?.[1] : undefined;
  if (!gameReviewsEnabled(env) || (!read && !id)) return new Response(null, { status: 404 });

  const c = new Context<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  try {
    const denied = await admitModerator(c, async () => {
      const db = await dbFor(c);
      if (read) {
        c.set("access", {
          resource: "game_reviews",
          action: "list",
          route: "admin.game-reviews.index",
        });
        if (!db) return void bufferedMemberJson(c, { error: "unavailable" }, 503);
        const reviews = await gameReviewStore(db).moderationQueue();
        return void bufferedMemberJson(c, { reviews });
      }
      const decision = await readDecision(request);
      if (decision === "too_large") return void (c.res = await payloadTooLarge(c));
      if (decision === "unsupported")
        return void (c.res = jsonRefusal(c, "unsupported_media_type", 415));
      if (!decision) return void (c.res = jsonRefusal(c, "invalid", 400));
      const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
      if (limited) return void (c.res = limited);
      if (!db) return void (c.res = c.json({ error: "unavailable" }, 503));
      const store = gameReviewStore(db);
      const landed = await store.setStatus(
        id!,
        decision.at,
        decision.status,
        c.get("adminActor").id,
      );
      // 409: a newer edit or a removed review. Reload the queue and decide again.
      c.res = new Response(null, { status: landed ? 204 : 409 });
    });
    return denied ?? c.res;
  } catch (error) {
    return internalErrorHandler(error, c, read ? index : decide);
  }
}
