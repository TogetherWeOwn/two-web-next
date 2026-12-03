import { asc, eq, sql } from "drizzle-orm";
import type { Context, Next } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Db } from "../db";
import { affiliateLinkMethods, storeAffiliateConfigs as stores } from "../db/catalog-schema";
import { affiliateProductUrl, HUMBLE_STORE_KEY, networkLink } from "../games/affiliate";
import { merchantHttpsUrl } from "../games/deal-links";
import { DEAL_STORES } from "../games/deal-prices";
import {
  utmParameters,
  validAffiliateTag,
  validParamName,
  validUtmValue,
} from "../games/affiliate-options";
import { jsonRefusal } from "../json-refusal";
import { bufferedMemberJson, nonSensitiveRead } from "../member-reads";
import { dbFor } from "./db";
import type { QueuePreviewVars } from "./queue-preview";
import { audit, boundModeratorWrite, dirty } from "./store-shared";

type Program = typeof stores.$inferSelect;
type Patch = Partial<
  Pick<
    Program,
    | "name"
    | "enabled"
    | "affiliateTag"
    | "utmTemplate"
    | "linkMethod"
    | "paramName"
    | "linkTemplate"
    | "productHosts"
  >
>;
type AffiliatePatch = { store: string; patch: Patch };
export type AffiliateVars = QueuePreviewVars & { Variables: { affiliatePatch?: AffiliatePatch } };
export const capAffiliatePatch = requestBodyLimit<AffiliateVars>("action");

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const STORE_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// A host must already be in the canonical form the resolver's URL parser yields.
// DNS names only (no IP literals), already in the URL parser's canonical form.
const DNS_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const validHost = (host: unknown) =>
  typeof host === "string" &&
  DNS_NAME.test(host) &&
  URL.parse(`https://${host}/`)?.hostname === host;
// Every stored template must render onto a code-listed network host, with one
// destination, at most one sub ID, and room for the longest tag.
const validTemplate = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 1024 &&
  !/\p{C}/u.test(value) &&
  (value.match(/\{sub_id\}/g)?.length ?? 0) <= 1 &&
  !!networkLink(value, `https://store.example/p/${"g".repeat(500)}`, "t".repeat(100));
type LinkFields =
  | "storeKey"
  | "enabled"
  | "affiliateTag"
  | "utmTemplate"
  | "linkMethod"
  | "paramName"
  | "linkTemplate"
  | "productHosts";
const validHosts = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 16 &&
  new Set(value).size === value.length &&
  value.every(validHost);

// A row's method must be complete: a parameter name (and, once enabled, a tag
// outside Humble's feed links), or a template that renders onto an affiliate
// network host listed in code.
function validLink(row: Pick<Program, LinkFields>) {
  const { storeKey, enabled, affiliateTag, linkMethod, productHosts } = row;
  if (linkMethod === "network_template" && !validTemplate(row.linkTemplate)) return false;
  if (enabled) {
    // An enabled feed store must still accept its own merchant pages.
    const feed = DEAL_STORES.find((key) => key === storeKey);
    if (feed && !productHosts.some((host) => merchantHttpsUrl(feed, `https://${host}/`)))
      return false;
    if (!feed && !productHosts.length) return false;
  }
  // Build a long sample link with the row's own tag and UTM values. A staged
  // row, or Humble with its feed links, may have no tag yet.
  const staged = !enabled || storeKey === HUMBLE_STORE_KEY;
  const tag = affiliateTag ?? (staged ? "t".repeat(100) : null);
  const sample = { ...row, storeKey: "sample", network: "direct" as const, enabled: true };
  const product = `https://store.example/p/${"g".repeat(500)}`;
  return !!affiliateProductUrl(product, {
    ...sample,
    affiliateTag: linkMethod === "none" ? affiliateTag : tag,
    productHosts: ["store.example"],
  });
}

function parsePatch(input: unknown): Patch | null {
  if (!isObject(input)) return null;
  const patch: Patch = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "enabled" && typeof value === "boolean") patch.enabled = value;
    else if (key === "affiliate_tag" && (value === null || validAffiliateTag(value)))
      patch.affiliateTag = value;
    else if (key === "name" && typeof value === "string" && /^[^\p{C}]{1,80}$/u.test(value))
      patch.name = value;
    else if (key === "link_method" && affiliateLinkMethods.some((method) => method === value))
      patch.linkMethod = value as Program["linkMethod"];
    else if (key === "param_name" && (value === null || validParamName(value)))
      patch.paramName = value;
    else if (key === "link_template" && (value === null || validTemplate(value)))
      patch.linkTemplate = value;
    else if (key === "product_hosts" && validHosts(value)) patch.productHosts = value;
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

function updateProgram(db: Db, store: string, patch: Patch, actorId: string) {
  return db.transaction(async (tx) => {
    await boundModeratorWrite(tx);
    let [before] = await tx.select().from(stores).where(eq(stores.storeKey, store)).for("update");
    // A PATCH with a name adds a missing store, then applies the rest.
    let created = false;
    if (!before) {
      // A PATCH with a name adds a missing store, disabled until a later PATCH.
      if (!patch.name) return null;
      const blank: Pick<Program, LinkFields> = {
        storeKey: store,
        enabled: false,
        affiliateTag: null,
        utmTemplate: null,
        linkMethod: "none",
        paramName: null,
        linkTemplate: null,
        productHosts: [],
      };
      if (patch.enabled || !validLink({ ...blank, ...patch })) return "invalid";
      [before] = await tx
        .insert(stores)
        .values({ storeKey: store, name: patch.name, network: "direct" })
        .onConflictDoNothing()
        .returning();
      created = !!before;
      // A concurrent create won: apply this PATCH to its row instead.
      before ??= (
        await tx.select().from(stores).where(eq(stores.storeKey, store)).for("update")
      )[0];
      if (!before) throw new Error("Affiliate program create lost its row");
    }
    // Names are create-only; the runtime role cannot update them.
    if (patch.name !== undefined && patch.name !== before.name) return "invalid";
    if (!validLink({ ...before, ...patch })) return "invalid";
    const { name: _name, ...fields } = patch;
    const changes = dirty(before, patch);
    if (created) changes.storeKey = { before: null, after: store };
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
      .set({ ...fields, updatedAt: sql`clock_timestamp()` })
      .where(eq(stores.storeKey, store))
      .returning();
    if (!updated) throw new Error("Affiliate program update lost its locked row");
    // Audit whether a tag or template is set, never its publisher IDs.
    for (const key of ["affiliateTag", "linkTemplate"] as const)
      if (changes[key])
        changes[key] = { before: before[key] !== null, after: updated[key] !== null };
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
    db.select().from(stores).orderBy(asc(stores.storeKey)).limit(100),
  );
  return bufferedMemberJson(c, { programs });
}

export async function admitPatch(
  c: Context<AffiliateVars>,
  next: Next,
  key = c.req.param("store"),
) {
  const store = key && key.length <= 32 && STORE_KEY.test(key) ? key : null;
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
  if (program === "invalid") return jsonRefusal(c, "invalid", 400);
  return program ? c.json({ program }) : jsonRefusal(c, "not_found", 404);
}
