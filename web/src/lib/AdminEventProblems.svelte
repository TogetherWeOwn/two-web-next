<script lang="ts">
import { eventValidationSummary } from "../../../src/admin/form-errors";
import type { EventEditorView } from "../../../src/admin/kit-event-edit";

let {
  errors,
  mode,
  stale,
}: {
  errors: Record<string, string>;
  mode: "new" | "edit";
  stale?: NonNullable<EventEditorView["saveRefused"]> & { action: string };
} = $props();

const entries = $derived(eventValidationSummary(errors, mode));
</script>

{#snippet problems()}
  <ul>
    {#each entries as entry (entry.key)}
      <li>
        {#if entry.target}
          <a href={`#${entry.target}`}>{entry.label}: {entry.message}</a>
        {:else}
          {entry.message}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if stale}
  <div class="notice" role="alert" tabindex="-1" data-testid="stale-save" data-admin-validation-summary="">
    <p>
      <strong>
        {stale.reason === "unverified"
          ? "This form’s saved version could not be verified."
          : "Someone else saved this event after you opened it."}
      </strong>
      Your changes were not saved. They are still in the form below.
    </p>
    {#if stale.savedAt}
      <p>Latest save: <time datetime={stale.savedAt}>{stale.savedAt}</time> (UTC).</p>
    {/if}
    {#if entries.length > 0}
      <p>Also fix before saving:</p>
      {@render problems()}
    {/if}
    <div class="actions">
      <a href={stale.action} target="_blank" rel="noopener" data-testid="stale-open-latest">Open the latest version in a new tab</a>
      <a href={stale.action} data-testid="stale-discard-draft">Discard my changes and load the latest version</a>
    </div>
    <p>
      To keep your changes, copy them into the latest version and save there. Saving this page again
      will be refused, because it is based on the older version.
    </p>
  </div>
{:else if entries.length > 0}
  <div class="notice" role="alert" tabindex="-1" data-testid="form-errors" data-admin-validation-summary="">
    <p>Check the highlighted fields and try again.</p>
    {@render problems()}
  </div>
{/if}
