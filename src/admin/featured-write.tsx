import type { Context } from "hono";
import { badRequest } from "../errors";
import { dbFor } from "./db";
import { writeUnavailable } from "./error-pages";
import { parsedForm } from "./form";
import { featuredNotFound } from "./legacy-bookmarks";
import { FeaturedFormPage } from "./pages";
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
import { parseFeaturedForm, ValidationError } from "./validation";

type EditorTheme = "ember" | undefined;

export async function submitFeaturedCreate(c: Context<QueuePreviewVars>, theme?: EditorTheme) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);
  let input;
  try {
    input = parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (err instanceof ValidationError) return featuredDraft(c, values, err.fields, 422, theme);
    throw err;
  }
  const row = await createFeatured(db, c.get("adminActor"), input);
  return c.redirect(`/admin/featured/${row.id}`, 303);
}

export async function submitFeaturedUpdate(
  c: Context<QueuePreviewVars>,
  rawId: string,
  theme?: EditorTheme,
) {
  const id = parseRecordId(rawId);
  if (id === null) return featuredNotFound(c);
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  const existing = await getFeatured(db, id);
  if (!existing) return featuredNotFound(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);
  const baseline = values[SAVE_BASELINE_FIELD];
  if (!isSaveBaseline(baseline)) return refusedFeaturedSave(c, existing, values, 400, theme);
  if (baseline !== (await featuredSaveBaseline(existing))) {
    return refusedFeaturedSave(c, existing, values, 409, theme);
  }
  let input;
  try {
    input = parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (err instanceof ValidationError)
      return featuredDraft(c, values, err.fields, 422, theme, existing);
    throw err;
  }
  try {
    const row = await updateFeatured(db, c.get("adminActor"), id, input, baseline);
    return c.redirect(`/admin/featured/${row.id}`, 303);
  } catch (err) {
    if (err instanceof NotFoundError) return featuredNotFound(c);
    if (err instanceof StaleSaveError) {
      return refusedFeaturedSave(c, err.current as FeaturedEditRow, values, 409, theme);
    }
    throw err;
  }
}

function refusedFeaturedSave(
  c: Context<QueuePreviewVars>,
  row: FeaturedEditRow,
  values: Record<string, unknown>,
  status: 400 | 409,
  theme: EditorTheme,
) {
  let errors: Record<string, string> = {};
  try {
    parseFeaturedForm(values, c.env.FEATURED_IMAGE_HOSTS);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    errors = err.fields;
  }
  return featuredDraft(c, values, errors, status, theme, row);
}

function featuredDraft(
  c: Context<QueuePreviewVars>,
  values: Record<string, unknown>,
  errors: Record<string, string>,
  status: 400 | 409 | 422,
  theme: EditorTheme,
  row?: FeaturedEditRow,
) {
  c.status(status);
  return c.html(
    <FeaturedFormPage
      appUrl={c.env.APP_URL}
      imageHosts={c.env.FEATURED_IMAGE_HOSTS}
      mode={row ? "edit" : "new"}
      row={row}
      values={values}
      errors={errors}
      theme={theme}
      saveRefused={status === 422 ? undefined : status === 409 ? "stale" : "unverified"}
    />,
  );
}
