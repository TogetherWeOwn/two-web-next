import { type Context } from "../http/context";
import type { Env } from "../env";
import { isDatabaseUnavailable } from "../db/errors";
import { bufferedMemberText } from "../member-reads";
import { dbFor } from "./db";
import { errorPage } from "./error-pages";
import type { QueuePreviewVars } from "./queue-preview";
import { getFeaturedIdByLegacyId } from "./store-featured";

export function legacyRedirect(
  c: Context<QueuePreviewVars>,
  location: string,
  resource: string,
  route: string,
) {
  c.set("access", { resource, action: "view", route });
  c.header("location", location);
  return bufferedMemberText(c, "", 301);
}

export function featuredNotFound(c: Context<QueuePreviewVars>) {
  return errorPage(c, 404, { heading: "Featured content not found" });
}

export function featuredLegacyIndex(c: Context<QueuePreviewVars>) {
  return legacyRedirect(c, "/admin/featured", "featured_contents", "admin.featured.legacy-index");
}

export function featuredLegacyCreate(c: Context<QueuePreviewVars>) {
  return legacyRedirect(
    c,
    "/admin/featured/new",
    "featured_contents",
    "admin.featured.legacy-create",
  );
}

export async function featuredLegacyEdit(c: Context<QueuePreviewVars>, legacyId: string) {
  const resource = "featured_contents";
  const route = "admin.featured.legacy-edit";
  c.set("access", { resource, action: "view", route });
  const target = await featuredBookmarkTarget(c.env, legacyId);
  if (target === "missing") return featuredNotFound(c);
  if (target === "unavailable") return bufferedMemberText(c, "Admin temporarily unavailable", 503);
  return legacyRedirect(c, target.location, resource, route);
}

export async function featuredBookmarkTarget(
  env: Env,
  legacyId: string,
): Promise<"missing" | "unavailable" | { location: string }> {
  if (!/^[1-9]\d*$/.test(legacyId)) return "missing";
  try {
    const db = await dbFor({ env });
    if (db) {
      const id = await getFeaturedIdByLegacyId(db, legacyId);
      return id === null ? "missing" : { location: `/admin/featured/${id}` };
    }
  } catch (error) {
    if (isDatabaseUnavailable(error)) throw error;
  }
  return "unavailable";
}
