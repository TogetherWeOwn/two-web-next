import { Context } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import { dbFor } from "./db";
import { writeUnavailable } from "./error-pages";
import { adminFormPath, kitFeaturedAction } from "./kit-serving";
import { featuredNotFound } from "./legacy-bookmarks";
import type { QueuePreviewVars } from "./queue-preview";
import { parseRecordId } from "./record-id";
import { deleteFeatured, unpublishFeatured } from "./store-featured";
import { type Actor, NotFoundError } from "./store-shared";

export async function submitFeaturedAction(
  c: Context<QueuePreviewVars>,
  rawId: string,
  action: "delete" | "unpublish",
) {
  const id = parseRecordId(rawId);
  if (id === null) return featuredNotFound(c);
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  try {
    const actor = c.get("adminActor");
    if (action === "delete") await deleteFeatured(db, actor, id);
    else await unpublishFeatured(db, actor, id);
    return c.redirect("/admin/featured", 303);
  } catch (error) {
    if (error instanceof NotFoundError) return featuredNotFound(c);
    throw error;
  }
}

const capAction = requestBodyLimit<QueuePreviewVars>("action");

// The Kit hook has already admitted the origin and moderator.
export async function fetchKitFeaturedAction(
  request: Request,
  env: Env,
  actor: Actor,
  requestId: string,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const form = kitFeaturedAction(adminFormPath(pathname));
  if (request.method !== "POST" || !form) return new Response(null, { status: 404 });

  const c = new Context<QueuePreviewVars>(request, { env, path: pathname });
  c.set("requestId", requestId);
  c.set("adminActor", actor);
  try {
    const overCap = await capAction(c, async () => {});
    if (overCap) return overCap;
    const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
    if (limited) return limited;
    return await submitFeaturedAction(c, pathname.split("/")[3] ?? "", form.action);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return internalErrorHandler(error, c, form.path);
  }
}
