// Admin featured-form screen: new and edit (split from pages.tsx; zero behavior change).

import { raw } from "hono/html";
import type { FC } from "hono/jsx";
import { safeStoredLink } from "../../featured";
import {
  FEATURED_OPEN_END_COPY,
  FEATURED_OPEN_START_COPY,
  FEATURED_WINDOW_RULES_COPY,
  featuredBoundDisplay,
  featuredEligibilityReasonFor,
  featuredEligibilityStatus,
  type FeaturedBoundDisplay,
} from "../../featured-eligibility";
import { FeaturedContentItem } from "../../pages";
import { adminSaveStatus } from "../save-status";
import type { FeaturedRow } from "../store";
import { Field, Shell, val } from "./shell";
import { ValidationSummary } from "./validation-summary";
import { StaleSaveNotice } from "./stale-save-notice";
import { SAVE_BASELINE_FIELD } from "../save-baseline";

function savedBoundView(display: FeaturedBoundDisplay | null, openCopy: string) {
  if (display?.kind === "instant") return <time datetime={display.iso}>{display.iso}</time>;
  if (display?.kind === "text") return display.text;
  return openCopy;
}

export const FeaturedFormPage: FC<{
  mode: "new" | "edit";
  row?: FeaturedRow & { startsAtText?: string | null; endsAtText?: string | null };
  values: Record<string, unknown>;
  errors: Record<string, string>;
  now?: Date;
  appUrl: string;
  imageHosts?: string;
  theme?: "ember";
  saveRefused?: "stale" | "unverified";
}> = ({ mode, row, values, errors, now = new Date(), appUrl, imageHosts, theme, saveRefused }) => {
  const ember = theme === "ember";
  const action = mode === "new" ? "/admin/featured" : `/admin/featured/${row!.id}`;
  const checked =
    values.is_published === "on" || values.is_published === true || values.is_published === "true";
  const startBound = row ? featuredBoundDisplay(row.startsAt, row.startsAtText) : null;
  const endBound = row ? featuredBoundDisplay(row.endsAt, row.endsAtText) : null;
  const status = row ? featuredEligibilityStatus(row, now) : null;
  return (
    <Shell
      title={mode === "new" ? "New featured slot" : `Edit ${row!.title}`}
      stylesheet={ember ? "/featured-editor.css" : undefined}
      tokens={ember}
      bodyClass={ember ? "base-theme featured-editor-response" : undefined}
    >
      <section class={ember ? "featured-form featured-editor" : "featured-form"}>
        <h1 id={ember ? "featured-editor-heading" : undefined}>
          {mode === "new" ? "New featured slot" : `Edit ${row!.title}`}
        </h1>
        {mode === "edit" && row ? (
          <section
            class="featured-preview"
            aria-labelledby="featured-preview-heading"
            data-testid="featured-preview"
          >
            <h2 id="featured-preview-heading">Homepage preview</h2>
            <p>
              Last saved content, checked at{" "}
              <time datetime={now.toISOString()}>{now.toISOString()}</time> (UTC). Save changes to
              refresh this preview.
            </p>
            {saveRefused ? (
              <p>
                The form below holds your submitted draft. The card and eligibility show the latest
                saved version, which changed after you opened this page.
              </p>
            ) : Object.keys(errors).length > 0 ? (
              <p>
                The form below holds your submitted draft — the card and eligibility still show the
                last saved row.
              </p>
            ) : null}
            <div class="featured-preview-grid">
              <div>
                <h3>Saved content preview</h3>
                <FeaturedContentItem
                  row={safeStoredLink(row)}
                  appUrl={appUrl}
                  imageHosts={imageHosts}
                />
              </div>
              <div class="featured-eligibility">
                <h3>Homepage eligibility at this check time</h3>
                <p>
                  Status:{" "}
                  <span class={`featured-status featured-status-${status}`} data-status={status}>
                    {status}
                  </span>
                </p>
                <p>{featuredEligibilityReasonFor(status!)}</p>
                {ember ? (
                  <>
                    <p>
                      <strong>Saved window (UTC)</strong>
                      <span class="featured-window-value">
                        Show from {savedBoundView(startBound, FEATURED_OPEN_START_COPY)}
                      </span>
                      <span class="featured-window-value">
                        Show until {savedBoundView(endBound, FEATURED_OPEN_END_COPY)}
                      </span>
                    </p>
                    <p>{FEATURED_WINDOW_RULES_COPY}</p>
                  </>
                ) : (
                  <p>
                    Saved window (UTC): show from{" "}
                    {savedBoundView(startBound, FEATURED_OPEN_START_COPY)}
                    {", "}
                    show until {savedBoundView(endBound, FEATURED_OPEN_END_COPY)}
                    {". "}
                    {FEATURED_WINDOW_RULES_COPY}
                  </p>
                )}
              </div>
            </div>
          </section>
        ) : null}
        {saveRefused ? (
          <StaleSaveNotice
            kind="featured"
            action={action}
            updatedAt={row?.updatedAt}
            unverified={saveRefused === "unverified"}
            errors={errors}
          />
        ) : (
          <ValidationSummary errors={errors} kind="featured" mode={mode} />
        )}
        <form
          method="post"
          action={action}
          aria-labelledby={ember ? "featured-editor-heading" : undefined}
          data-event-editor=""
          data-event-draft={saveRefused || Object.keys(errors).length > 0 ? "" : undefined}
        >
          {mode === "edit" ? (
            <input
              type="hidden"
              name={SAVE_BASELINE_FIELD}
              value={val(values, SAVE_BASELINE_FIELD)}
            />
          ) : null}
          {/* Native maxlength counts UTF-16 units and truncates supplementary
              characters early; the 255-code-point limits belong to the server
              validator so valid headlines and image descriptions survive. */}
          <Field name="title" label="Headline" errors={errors}>
            {(id) => (
              <input id={id} name="title" type="text" value={val(values, "title")} required />
            )}
          </Field>
          <Field name="body" label="Body" errors={errors}>
            {(id) => (
              <textarea id={id} name="body" rows={4}>
                {val(values, "body")}
              </textarea>
            )}
          </Field>
          <Field
            name="url"
            label="Link (full http(s) URL, or empty)"
            errors={errors}
            hint="No credentials, backslashes, whitespace or control characters."
          >
            {(id) => <input id={id} name="url" type="url" value={val(values, "url")} />}
          </Field>
          <Field
            name="image_url"
            label="Image URL"
            errors={errors}
            hint="HTTPS URL on cdn.discordapp.com or a configured approved public host. Other image hosts are blocked by the site's security policy."
          >
            {(id) => <input id={id} name="image_url" type="url" value={val(values, "image_url")} />}
          </Field>
          <Field
            name="image_alt"
            label="Image description"
            errors={errors}
            hint="Required when an image URL is set — one plain sentence for screen-reader visitors."
          >
            {(id) => (
              <input id={id} name="image_alt" type="text" value={val(values, "image_alt")} />
            )}
          </Field>
          <div class="field">
            {!ember ? <label for="f-is-published">Published</label> : null}
            <input id="f-is-published" name="is_published" type="checkbox" checked={checked} />
            {ember ? <label for="f-is-published">Published</label> : null}
          </div>
          <Field name="position" label="Position (lower appears first)" errors={errors}>
            {(id) => (
              <input
                id={id}
                name="position"
                type="text"
                inputmode="numeric"
                value={val(values, "position") || "0"}
              />
            )}
          </Field>
          <div
            class="featured-window-fields"
            role={ember ? "group" : undefined}
            aria-label={ember ? "Publication window (UTC)" : undefined}
          >
            <Field
              name="starts_at"
              label="Show from (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)"
              errors={errors}
            >
              {(id) => (
                <input id={id} name="starts_at" type="text" value={val(values, "starts_at")} />
              )}
            </Field>
            <Field
              name="ends_at"
              label="Show until (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)"
              errors={errors}
            >
              {(id) => <input id={id} name="ends_at" type="text" value={val(values, "ends_at")} />}
            </Field>
          </div>
          <div class="actions">
            <button type="submit" class="btn" data-testid="save-featured">
              {mode === "new" ? "Create" : "Save"}
            </button>
            <a href="/admin/featured">Cancel</a>
          </div>
        </form>
        {raw(adminSaveStatus)}
        {mode === "edit" ? (
          <form
            method="post"
            action={`/admin/featured/${row!.id}/delete`}
            class={ember ? "featured-delete" : undefined}
            aria-labelledby={ember ? "featured-delete-button" : undefined}
          >
            {ember ? (
              <p id="featured-delete-hint">Deleting permanently removes this slot from Featured.</p>
            ) : null}
            <div class="actions">
              <button
                type="submit"
                class="link"
                id={ember ? "featured-delete-button" : undefined}
                aria-describedby={ember ? "featured-delete-hint" : undefined}
                data-testid="delete-featured"
              >
                Delete this slot
              </button>
            </div>
          </form>
        ) : null}
      </section>
      {mode === "edit" ? <script src="/islands/admin-save-baseline.js" defer /> : null}
      <script src="/islands/admin-event-editor.js" defer />
      {saveRefused ? (
        <script src="/islands/auth-status.js" defer data-testid="auth-tab-sync" />
      ) : null}
    </Shell>
  );
};
