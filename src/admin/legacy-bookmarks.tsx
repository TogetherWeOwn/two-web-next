import type { Context } from "hono";
import { isDatabaseUnavailable } from "../db/errors";
import { bufferedMemberHtml, bufferedMemberText } from "../member-reads";
import { dbFor } from "./db";
import { ErrorPage } from "./pages/shell";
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
  c.status(404);
  return bufferedMemberHtml(c, <ErrorPage heading="Featured content not found" />, 404);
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
  if (!/^[1-9]\d*$/.test(legacyId)) return featuredNotFound(c);
  try {
    const db = await dbFor(c);
    if (db) {
      const id = await getFeaturedIdByLegacyId(db, legacyId);
      if (id === null) return featuredNotFound(c);
      return legacyRedirect(c, `/admin/featured/${id}`, resource, route);
    }
  } catch (error) {
    // The guard's read boundary renders the shared outage envelope.
    if (isDatabaseUnavailable(error)) throw error;
  }
  return bufferedMemberText(c, "Admin temporarily unavailable", 503);
}
