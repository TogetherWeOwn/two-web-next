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

// Both endpoints own moderator admission and the read-audit boundary; 404 while the flag is off.
export const KIT_GAME_REVIEW_ADMIN_ROUTES = [
  { method: "GET", path: index, enabled: true, reads: "public" },
  { method: "POST", path: index, enabled: true, reads: "public" },
  {
    method: "POST",
    path: decide,
    enabled: true,
    reads: "public",
    dynamic: { id: "/admin/game-reviews/[id]", matches: (path: string) => decidePath.test(path) },
  },
] as const;

const admitModerator = adminGuard(undefined, index);

function parseTimestamp(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-/.test(value)) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) || at.toISOString() !== value ? null : at;
}

/** `{ status: "visible" | "hidden", revision }`, where revision is the queue's ISO timestamp. */
function parseDecision(value: unknown): { status: "visible" | "hidden"; at: Date } | null {
  if (typeof value !== "object" || value === null) return null;
  const { status, revision, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || (status !== "visible" && status !== "hidden")) return null;
  const at = parseTimestamp(revision);
  return at && { status, at };
}

function parseRemoval(value: unknown) {
  if (typeof value !== "object" || value === null) return null;
  const { member, game, requestedAt, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    typeof member !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(member) ||
    typeof game !== "string" ||
    game.length > 55 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(game)
  )
    return null;
  const at = parseTimestamp(requestedAt);
  return at && at.getTime() <= Date.now() ? { member, game, at } : null;
}

async function readWrite<T>(request: Request, parse: (value: unknown) => T | null) {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return "unsupported" as const;
  // A declared or streamed overflow is refused before the throttle, as on the affiliate route.
  const body = await readCappedBody(request, 1_024);
  if (body.truncated) return "too_large";
  try {
    return parse(JSON.parse(body.text));
  } catch {
    return null;
  }
}

export async function fetchKitGameReviewQueue(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const read = path === index && (request.method === "GET" || request.method === "HEAD");
  const remove = path === index && request.method === "POST";
  const id = request.method === "POST" ? decidePath.exec(path)?.[1] : undefined;
  if (!gameReviewsEnabled(env) || (!read && !remove && !id))
    return new Response(null, { status: 404 });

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
      const input = await readWrite(request, (value) =>
        remove ? parseRemoval(value) : parseDecision(value),
      );
      if (input === "too_large") return void (c.res = await payloadTooLarge(c));
      if (input === "unsupported")
        return void (c.res = jsonRefusal(c, "unsupported_media_type", 415));
      if (!input) return void (c.res = jsonRefusal(c, "invalid", 400));
      const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
      if (limited) return void (c.res = limited);
      if (!db) return void (c.res = c.json({ error: "unavailable" }, 503));
      const actor = c.get("adminActor").id;
      const store = gameReviewStore(db);
      if ("member" in input) {
        await store.removeForSupport(input.member, input.game, input.at, actor);
        c.res = new Response(null, { status: 204 });
        return;
      }
      const landed = await store.setStatus(id!, input.at, input.status, actor);
      // 409: a newer edit, report or decision, or a removed review. Reload and decide again.
      c.res = new Response(null, { status: landed ? 204 : 409 });
    });
    return denied ?? c.res;
  } catch (error) {
    return internalErrorHandler(error, c, path === index ? index : decide);
  }
}
