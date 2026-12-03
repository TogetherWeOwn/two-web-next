import { asc, eq, sql } from "drizzle-orm";
import type { Context, Next } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Db } from "../db";
import { storeAffiliateConfigs as stores } from "../db/catalog-schema";
import { utmParameters, validAffiliateTag, validUtmValue } from "../games/affiliate-options";
import { DEAL_STORES, type DealStore } from "../games/deal-prices";
import { jsonRefusal } from "../json-refusal";
import { bufferedMemberJson, nonSensitiveRead } from "../member-reads";
import { dbFor } from "./db";
import type { QueuePreviewVars } from "./queue-preview";
import { audit, boundModeratorWrite, dirty } from "./store-shared";

// The admin API keeps its 1044 projection so it reads a database through 1050.
const program = {
  storeKey: stores.storeKey,
  name: stores.name,
  network: stores.network,
  affiliateTag: stores.affiliateTag,
  utmTemplate: stores.utmTemplate,
  enabled: stores.enabled,
  updatedAt: stores.updatedAt,
};

type Patch = Partial<Pick<typeof stores.$inferSelect, "enabled" | "affiliateTag" | "utmTemplate">>;
type AffiliatePatch = { store: DealStore; patch: Patch };
export type AffiliateVars = QueuePreviewVars & { Variables: { affiliatePatch?: AffiliatePatch } };
export const capAffiliatePatch = requestBodyLimit<AffiliateVars>("action");

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parsePatch(input: unknown): Patch | null {
  if (!isObject(input)) return null;
  const patch: Patch = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "enabled" && typeof value === "boolean") patch.enabled = value;
    else if (key === "affiliate_tag" && (value === null || validAffiliateTag(value)))
      patch.affiliateTag = value;
    else if (key === "utm_template" && value === null) patch.utmTemplate = null;
    else if (key === "utm_template" && isObject(value)) {
      const utm: Record<string, string> = {};
      for (const [parameter, content] of Object.entries(value)) {
        if (!utmParameters.includes(parameter) || !validUtmValue(content)) return null;
        utm[parameter] = content;
      }
      patch.utmTemplate = utm;
    } else return null;
  }
  return Object.keys(patch).length ? patch : null;
}

function updateProgram(db: Db, store: DealStore, patch: Patch, actorId: string) {
  return db.transaction(async (tx) => {
    await boundModeratorWrite(tx);
    const [before] = await tx
      .select(program)
      .from(stores)
      .where(eq(stores.storeKey, store))
      .for("update");
    if (!before) return null;
    const changes = dirty(before, patch);
    if (
      before.utmTemplate &&
      patch.utmTemplate &&
      Object.keys(before.utmTemplate).length === Object.keys(patch.utmTemplate).length &&
      Object.entries(before.utmTemplate).every(([key, value]) => patch.utmTemplate?.[key] === value)
    )
      delete changes.utmTemplate;
    if (!Object.keys(changes).length) return before;
    const [updated] = await tx
      .update(stores)
      .set({ ...patch, updatedAt: sql`clock_timestamp()` })
      .where(eq(stores.storeKey, store))
      .returning(program);
    if (!updated) throw new Error("Affiliate program update lost its locked row");
    if (changes.affiliateTag)
      changes.affiliateTag = {
        before: before.affiliateTag !== null,
        after: updated.affiliateTag !== null,
      };
    await audit(tx, {
      subjectType: "StoreAffiliateConfig",
      subjectId: store,
      causerId: actorId,
      description: "admin.affiliate-programs.update",
      properties: changes,
    });
    return updated;
  });
}

export async function listAffiliatePrograms(c: Context<QueuePreviewVars>) {
  const db = await dbFor(c);
  c.set("access", {
    resource: "store_affiliate_configs",
    action: "list",
    route: "admin.affiliate-programs.index",
    ...(db && { auditWithoutSubjects: true }),
  });
  if (!db) return bufferedMemberJson(c, { error: "unavailable" }, 503);
  const programs = await nonSensitiveRead("affiliate-programs", () =>
    db.select(program).from(stores).orderBy(asc(stores.storeKey)).limit(20),
  );
  return bufferedMemberJson(c, { programs });
}

export async function admitPatch(
  c: Context<AffiliateVars>,
  next: Next,
  key = c.req.param("store"),
) {
  const store = DEAL_STORES.find((candidate) => candidate === key);
  if (!store) return jsonRefusal(c, "not_found", 404);
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return jsonRefusal(c, "unsupported_media_type", 415);
  const patch = parsePatch(await c.req.json<unknown>().catch(() => null));
  if (!patch) return jsonRefusal(c, "invalid", 400);
  c.set("affiliatePatch", { store, patch });
  await next();
}

export async function saveAffiliateProgram(c: Context<AffiliateVars>) {
  const db = await dbFor(c);
  if (!db) return c.json({ error: "unavailable" }, 503);
  const { store, patch } = c.get("affiliatePatch")!;
  const program = await updateProgram(db, store, patch, c.get("adminActor").id);
  return program ? c.json({ program }) : jsonRefusal(c, "not_found", 404);
}
