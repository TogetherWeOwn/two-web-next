<script lang="ts">
import type { Snippet } from "svelte";

let {
  name,
  label,
  hint,
  error,
  control,
}: {
  name: string;
  label: string;
  hint?: string;
  error?: string;
  control: Snippet<
    [
      {
        id: string;
        name: string;
        "aria-invalid": "true" | undefined;
        "aria-describedby": string | undefined;
      },
    ]
  >;
} = $props();

const id = $derived(`f-${name.replaceAll("_", "-")}`);
const describedBy = $derived(
  [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined,
);
</script>

<div class="field">
  <label for={id}>{label}</label>
  {@render control({
    id,
    name,
    "aria-invalid": error ? "true" : undefined,
    "aria-describedby": describedBy,
  })}
  {#if hint}<p id={`${id}-hint`} class="hint">{hint}</p>{/if}
  {#if error}
    <p id={`${id}-error`} class="error" role="alert" data-testid={`error-${name}`}>{error}</p>
  {/if}
</div>
