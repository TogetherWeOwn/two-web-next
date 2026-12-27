<script lang="ts">
import { eventTextHasLineBreak, textareaInitialText } from "../../../src/admin/event-text";
import { DEFAULT_EVENT_TIMEZONE } from "../../../src/admin/event-timezone";
import AdminEventField from "./AdminEventField.svelte";

let { values, errors }: { values: Record<string, string>; errors: Record<string, string> } =
  $props();
const val = (name: string) => values[name] ?? "";
</script>

{#snippet text(name: string, label: string, limit: number, hint?: string, required?: boolean)}
  <AdminEventField {name} {label} {hint} error={errors[name]}>
    {#snippet control(field)}
      {#if eventTextHasLineBreak(val(name))}
        <textarea {...field} rows={2} data-event-text-limit={limit} {required}>{textareaInitialText(val(name))}</textarea>
      {:else}
        <input {...field} type="text" value={val(name)} data-event-text-limit={limit} {required} />
      {/if}
    {/snippet}
  </AdminEventField>
{/snippet}

{#snippet longText(name: string, label: string, limit: number, hint?: string)}
  <AdminEventField {name} {label} {hint} error={errors[name]}>
    {#snippet control(field)}
      <textarea {...field} rows={4} data-event-text-limit={limit}>{val(name)}</textarea>
    {/snippet}
  </AdminEventField>
{/snippet}

{#snippet wallTime(name: string, label: string)}
  <AdminEventField {name} {label} error={errors[name]}>
    {#snippet control(field)}
      <input {...field} type="text" value={val(name)} required />
    {/snippet}
  </AdminEventField>
{/snippet}

{@render text("title", "Title", 100, undefined, true)}
{@render text("game", "Game", 100)}
{@render longText("description", "Description", 1000)}
{@render longText("accessibility_notes", "Accessibility notes", 1000, "Optional; include only confirmed details, not personal contact information.")}
{@render wallTime("starts_at", "Starts (local wall time, YYYY-MM-DD HH:mm)")}
{@render wallTime("ends_at", "Ends (local wall time, YYYY-MM-DD HH:mm)")}
<AdminEventField
  name="timezone"
  label="Timezone"
  hint="The IANA zone the wall time above is typed in. Storage is UTC."
  error={errors.timezone}
>
  {#snippet control(field)}
    <input {...field} type="text" value={val("timezone") || DEFAULT_EVENT_TIMEZONE} />
  {/snippet}
</AdminEventField>
{@render text("location", "Location", 255)}
{@render text("organizer_name", "Organizer display name (optional)", 500, "Use a name the organizer has agreed to show publicly. Do not enter contact details.")}
<AdminEventField
  name="join_url"
  label="Public joining link (optional)"
  hint="HTTPS or HTTP link visible to everyone. Never use attendee-only or private links."
  error={errors.join_url}
>
  {#snippet control(field)}
    <input {...field} type="url" value={val("join_url")} />
  {/snippet}
</AdminEventField>
{@render longText("join_instructions", "Public joining instructions (optional)", 5000, "Share only verified details that are safe for anyone to see. Do not enter contact details.")}
<AdminEventField name="capacity" label="Capacity (empty = unlimited)" error={errors.capacity}>
  {#snippet control(field)}
    <input {...field} type="text" inputmode="numeric" value={val("capacity")} />
  {/snippet}
</AdminEventField>
