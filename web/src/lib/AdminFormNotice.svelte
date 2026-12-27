<script lang="ts">
import { validationSummary } from "../../../src/admin/form-errors";

let {
  errors,
  kind,
  mode,
  refused,
}: {
  errors: Record<string, string>;
  kind: "event" | "featured";
  mode: "new" | "edit";
  /** Set when the save lost to a newer version, or its version could not be verified. */
  refused?: { reason: "stale" | "unverified"; savedAt: string | null; latestHref: string };
} = $props();

const problems = $derived(validationSummary(errors, kind, mode));
const subject = $derived(kind === "event" ? "event" : "featured slot");
</script>

{#snippet summary()}
  <ul>
    {#each problems as { key, message, label, target } (key)}
      <li>{#if target}<a href={`#${target}`}>{label}: {message}</a>{:else}{message}{/if}</li>
    {/each}
  </ul>
{/snippet}

{#if refused}
  <div class="notice" role="alert" tabindex="-1" data-testid="stale-save" data-admin-validation-summary="">
    <p>
      <strong>{refused.reason === "unverified"
        ? "This form’s saved version could not be verified."
        : `Someone else saved this ${subject} after you opened it.`}</strong>
      Your changes were not saved. They are still in the form below.
    </p>
    {#if refused.savedAt}
      <p>Latest save: <time datetime={refused.savedAt}>{refused.savedAt}</time> (UTC).</p>
    {/if}
    {#if problems.length}
      <p>Also fix before saving:</p>
      {@render summary()}
    {/if}
    <div class="actions">
      <a href={refused.latestHref} target="_blank" rel="noopener" data-testid="stale-open-latest">Open the latest version in a new tab</a>
      <a href={refused.latestHref} data-testid="stale-discard-draft">Discard my changes and load the latest version</a>
    </div>
    <p>
      To keep your changes, copy them into the latest version and save there. Saving this page
      again will be refused, because it is based on the older version.
    </p>
  </div>
{:else if problems.length}
  <div class="notice" role="alert" tabindex="-1" data-testid="form-errors" data-admin-validation-summary="">
    <p>Check the highlighted fields and try again.</p>
    {@render summary()}
  </div>
{/if}
