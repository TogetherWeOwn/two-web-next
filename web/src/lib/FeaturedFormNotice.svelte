<script lang="ts">
import { validationSummary } from "../../../src/admin/form-errors";
import type { FeaturedSavedView } from "../../../src/admin/kit-featured-edit";

let {
  errors,
  saveRefused,
  saved,
}: {
  errors: Record<string, string>;
  saveRefused?: "stale" | "unverified";
  saved?: FeaturedSavedView;
} = $props();

const entries = $derived(validationSummary(errors, "featured", saved ? "edit" : "new"));
</script>

{#snippet summary()}
  <ul>
    {#each entries as { key, message, label, target } (key)}
      <li>{#if target}<a href={`#${target}`}>{label}: {message}</a>{:else}{message}{/if}</li>
    {/each}
  </ul>
{/snippet}

{#if saveRefused && saved}
  <div
    class="notice"
    role="alert"
    tabindex="-1"
    data-testid="stale-save"
    data-admin-validation-summary=""
  >
    <p>
      <strong>{saveRefused === "unverified"
        ? "This form’s saved version could not be verified."
        : "Someone else saved this featured slot after you opened it."}</strong>
      Your changes were not saved. They are still in the form below.
    </p>
    {#if saved.updatedAt}
      <p>Latest save: <time datetime={saved.updatedAt}>{saved.updatedAt}</time> (UTC).</p>
    {/if}
    {#if entries.length}
      <p>Also fix before saving:</p>
      {@render summary()}
    {/if}
    <div class="actions">
      <a href={`/admin/featured/${saved.id}`} target="_blank" rel="noopener" data-testid="stale-open-latest">Open the latest version in a new tab</a>
      <a href={`/admin/featured/${saved.id}`} data-testid="stale-discard-draft">Discard my changes and load the latest version</a>
    </div>
    <p>
      To keep your changes, copy them into the latest version and save there. Saving this page
      again will be refused, because it is based on the older version.
    </p>
  </div>
{:else if entries.length}
  <div
    class="notice"
    role="alert"
    tabindex="-1"
    data-testid="form-errors"
    data-admin-validation-summary=""
  >
    <p>Check the highlighted fields and try again.</p>
    {@render summary()}
  </div>
{/if}
