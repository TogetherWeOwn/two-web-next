import { type Context } from "../http/context";
import { badRequest } from "../errors";
import { renderSitePage } from "../site-page";
import { dbFor } from "./db";
import { writeUnavailable } from "./error-pages";
import { parsedForm } from "./form";
import { featuredNotFound } from "./legacy-bookmarks";
import type { QueuePreviewVars } from "./queue-preview";
import { parseRecordId } from "./record-id";
import {
  featuredSaveBaseline,
  isSaveBaseline,
  SAVE_BASELINE_FIELD,
  StaleSaveError,
} from "./save-baseline";
import {
  createFeatured,
  type FeaturedEditRow,
  getFeatured,
  NotFoundError,
  updateFeatured,
} from "./store";
import { dirty } from "./store-shared";
import { parseFeaturedForm, ValidationError } from "./validation";

export async function submitFeaturedCreate(c: Context<QueuePreviewVars>) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);
  let input;
  try {
    input = parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (err instanceof ValidationError) return featuredDraft(c, values, err.fields, 422);
    throw err;
  }
  const row = await createFeatured(db, c.get("adminActor"), input);
  return c.redirect(`/admin/featured/${row.id}`, 303);
}

export async function submitFeaturedUpdate(c: Context<QueuePreviewVars>, rawId: string) {
  const id = parseRecordId(rawId);
  if (id === null) return featuredNotFound(c);
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  const existing = await getFeatured(db, id);
  if (!existing) return featuredNotFound(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);
  const baseline = values[SAVE_BASELINE_FIELD];
  if (!isSaveBaseline(baseline)) return refusedFeaturedSave(c, existing, values, 400);
  if (baseline !== (await featuredSaveBaseline(existing))) {
    return refusedFeaturedSave(c, existing, values, 409);
  }
  let input;
  try {
    input = parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (err instanceof ValidationError) return featuredDraft(c, values, err.fields, 422, existing);
    throw err;
  }
  try {
    const row = await updateFeatured(db, c.get("adminActor"), id, input, baseline);
    return c.redirect(`/admin/featured/${row.id}`, 303);
  } catch (err) {
    if (err instanceof NotFoundError) return featuredNotFound(c);
    if (err instanceof StaleSaveError) {
      return refusedFeaturedSave(c, err.current as FeaturedEditRow, values, 409);
    }
    throw err;
  }
}

/** The same save sent again after its answer was lost: the slot already holds every value. */
function alreadySaved(
  c: Context<QueuePreviewVars>,
  row: FeaturedEditRow,
  values: Record<string, unknown>,
): boolean {
  const utcText = (saved: string | null) => saved && `${saved.replace(" ", "T")}Z`;
  try {
    const {
      startsAtUtc: _start,
      endsAtUtc: _end,
      ...submitted
    } = parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
    const saved = {
      ...row,
      startsAtUtcText: utcText(row.startsAtText),
      endsAtUtcText: utcText(row.endsAtText),
    };
    return Object.keys(dirty<Record<string, unknown>>(saved, submitted)).length === 0;
  } catch (err) {
    if (err instanceof ValidationError) return false;
    throw err;
  }
}

function refusedFeaturedSave(
  c: Context<QueuePreviewVars>,
  row: FeaturedEditRow,
  values: Record<string, unknown>,
  status: 400 | 409,
) {
  if (status === 409 && alreadySaved(c, row, values))
    return c.redirect(`/admin/featured/${row.id}`, 303);
  let errors: Record<string, string> = {};
  try {
    parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    errors = err.fields;
  }
  return featuredDraft(c, values, errors, status, row);
}

async function featuredDraft(
  c: Context<QueuePreviewVars>,
  values: Record<string, unknown>,
  errors: Record<string, string>,
  status: 400 | 409 | 422,
  row?: FeaturedEditRow,
) {
  const page = await renderSitePage({
    kind: "featured-form",
    row,
    values,
    errors,
    saveRefused: status === 422 ? undefined : status === 409 ? "stale" : "unverified",
    appUrl: c.env.APP_URL,
    imageHosts: c.env.FEATURED_IMAGE_HOSTS,
  });
  return c.html(page, status);
}
