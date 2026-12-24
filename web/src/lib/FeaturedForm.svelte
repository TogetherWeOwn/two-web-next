<script lang="ts">
import type { FeaturedSavedView } from "../../../src/admin/kit-featured-edit";
import AdminFormNotice from "./AdminFormNotice.svelte";
import AdminShell from "./AdminShell.svelte";

let {
  saved,
  values = {},
  errors = {},
  saveRefused,
  restoredWrite,
}: {
  saved?: FeaturedSavedView;
  values?: Record<string, unknown>;
  errors?: Record<string, string>;
  saveRefused?: "stale" | "unverified";
  restoredWrite?: boolean;
} = $props();

const title = $derived(saved ? `Edit ${saved.title}` : "New featured slot");
const action = $derived(saved ? `/admin/featured/${saved.id}` : "/admin/featured");
const invalid = $derived(Object.keys(errors).length > 0);
const draft = $derived(saveRefused !== undefined || invalid);
const published = $derived(["on", "true"].includes(value("is_published")));
const islands = $derived(
  [...(saved ? ["admin-save-baseline"] : []), "admin-event-editor"]
    .map((name) => `<script src="/islands/${name}.js" defer></` + "script>")
    .join(""),
);

function value(name: string): string {
  const submitted = values[name];
  return typeof submitted === "string" ? submitted : "";
}

function described(name: string, id: string, hint = false) {
  const notes = [hint ? `${id}-hint` : "", errors[name] ? `${id}-error` : ""].filter(Boolean);
  return {
    "aria-invalid": errors[name] ? ("true" as const) : undefined,
    "aria-describedby": notes.length ? notes.join(" ") : undefined,
  };
}
</script>

{#snippet fieldError(name: string, id: string)}
  {#if errors[name]}
    <p id={`${id}-error`} class="error" role="alert" data-testid={`error-${name}`}>{errors[name]}</p>
  {/if}
{/snippet}

<svelte:head>
  <link rel="stylesheet" href="/featured-editor.css" />
</svelte:head>

<AdminShell {title} {restoredWrite} watchAuth={saveRefused !== undefined || !invalid}>
<section class="base-theme featured-form featured-editor">
  <h1 id="featured-editor-heading">{title}</h1>
  {#if saved}
    <section
      class="featured-preview"
      aria-labelledby="featured-preview-heading"
      data-testid="featured-preview"
    >
      <h2 id="featured-preview-heading">Homepage preview</h2>
      <p>
        Last saved content, checked at
        <time datetime={saved.checkedAt}>{saved.checkedAt}</time> (UTC). Save changes to
        refresh this preview.
      </p>
      {#if saveRefused}
        <p>
          The form below holds your submitted draft. The card and eligibility show the latest
          saved version, which changed after you opened this page.
        </p>
      {:else if invalid}
        <p>
          The form below holds your submitted draft — the card and eligibility still show the
          last saved row.
        </p>
      {/if}
      <div class="featured-preview-grid">
        <div>
          <h3>Saved content preview</h3>
          <article class="card" data-testid="featured-item">
            <h3>{#if saved.previewUrl}<a href={saved.previewUrl}>{saved.title}</a>{:else}{saved.title}{/if}</h3>
            {#if saved.body}<p>{saved.body}</p>{/if}
            {#if saved.imageSrc}<img
              class="featured-image"
              src={saved.imageSrc}
              alt={saved.imageAlt}
              width="640"
              height="360"
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
            />{/if}
          </article>
        </div>
        <div class="featured-eligibility">
          <h3>Homepage eligibility at this check time</h3>
          <p>
            Status: <span
              class={`featured-status featured-status-${saved.status}`}
              data-status={saved.status}
            >{saved.status}</span>
          </p>
          <p>{saved.eligibilityReason}</p>
          <p>
            <strong>Saved window (UTC)</strong>
            <span class="featured-window-value">
              Show from {#if saved.startsAt}<time datetime={saved.startsAt}>{saved.startsAt}</time>{:else}{saved.startsAtLabel}{/if}
            </span>
            <span class="featured-window-value">
              Show until {#if saved.endsAt}<time datetime={saved.endsAt}>{saved.endsAt}</time>{:else}{saved.endsAtLabel}{/if}
            </span>
          </p>
          <p>
            {saved.windowRules}
          </p>
        </div>
      </div>
    </section>
  {/if}
  <AdminFormNotice
    {errors}
    kind="featured"
    mode={saved ? "edit" : "new"}
    refused={saveRefused && saved && { reason: saveRefused, savedAt: saved.updatedAt || null, latestHref: action }}
  />
  <form
    method="post"
    {action}
    data-event-editor=""
    data-event-draft={draft ? "" : undefined}
    aria-labelledby="featured-editor-heading"
  >
    {#if saved}
      <input type="hidden" name="saved_baseline" value={value("saved_baseline")} />
    {/if}
    <!-- Native maxlength counts UTF-16 units and truncates supplementary
        characters early; the 255-code-point limits belong to the server
        validator so valid headlines and image descriptions survive. -->
    <div class="field">
      <label for="f-title">Headline</label>
      <input id="f-title" name="title" type="text" value={value("title")} required {...described("title", "f-title")} />
      {@render fieldError("title", "f-title")}
    </div>
    <div class="field">
      <label for="f-body">Body</label>
      <textarea id="f-body" name="body" rows={4} {...described("body", "f-body")}>{value("body")}</textarea>
      {@render fieldError("body", "f-body")}
    </div>
    <div class="field">
      <label for="f-url">Link (full http(s) URL, or empty)</label>
      <input id="f-url" name="url" type="url" value={value("url")} {...described("url", "f-url", true)} />
      <p id="f-url-hint" class="hint">
        No credentials, backslashes, whitespace or control characters.
      </p>
      {@render fieldError("url", "f-url")}
    </div>
    <div class="field">
      <label for="f-image-url">Image URL</label>
      <input id="f-image-url" name="image_url" type="url" value={value("image_url")} {...described("image_url", "f-image-url", true)} />
      <p id="f-image-url-hint" class="hint">
        HTTPS URL on cdn.discordapp.com or a configured approved public host. Other image
        hosts are blocked by the site's security policy.
      </p>
      {@render fieldError("image_url", "f-image-url")}
    </div>
    <div class="field">
      <label for="f-image-alt">Image description</label>
      <input id="f-image-alt" name="image_alt" type="text" value={value("image_alt")} {...described("image_alt", "f-image-alt", true)} />
      <p id="f-image-alt-hint" class="hint">
        Required when an image URL is set — one plain sentence for screen-reader visitors.
      </p>
      {@render fieldError("image_alt", "f-image-alt")}
    </div>
    <div class="field">
      <input id="f-is-published" name="is_published" type="checkbox" checked={published} />
      <label for="f-is-published">Published</label>
    </div>
    <div class="field">
      <label for="f-position">Position (lower appears first)</label>
      <input
        id="f-position"
        name="position"
        type="text"
        inputmode="numeric"
        value={value("position") || "0"}
        {...described("position", "f-position")}
      />
      {@render fieldError("position", "f-position")}
    </div>
    <div class="featured-window-fields" role="group" aria-label="Publication window (UTC)">
      <div class="field">
        <label for="f-starts-at">Show from (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)</label>
        <input id="f-starts-at" name="starts_at" type="text" value={value("starts_at")} {...described("starts_at", "f-starts-at")} />
        {@render fieldError("starts_at", "f-starts-at")}
      </div>
      <div class="field">
        <label for="f-ends-at">Show until (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)</label>
        <input id="f-ends-at" name="ends_at" type="text" value={value("ends_at")} {...described("ends_at", "f-ends-at")} />
        {@render fieldError("ends_at", "f-ends-at")}
      </div>
    </div>
    <div class="actions">
      <button type="submit" class="btn" data-testid="save-featured">{saved ? "Save" : "Create"}</button>
      <a href="/admin/featured">Cancel</a>
    </div>
  </form>
  <p data-admin-save-status="" role="status" aria-live="polite" aria-atomic="true"></p>
  {#if saved}
    <form
      class="featured-delete"
      method="post"
      action={`/admin/featured/${saved.id}/delete`}
      aria-labelledby="featured-delete-button"
    >
      <p id="featured-delete-hint">Deleting permanently removes this slot from Featured.</p>
      <button
        type="submit"
        class="link"
        id="featured-delete-button"
        aria-describedby="featured-delete-hint"
        data-testid="delete-featured"
      >
        Delete this slot
      </button>
    </form>
  {/if}
</section>
{@html islands}
</AdminShell>
