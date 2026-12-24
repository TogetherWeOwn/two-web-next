<script lang="ts">
import AdminEventField from "./AdminEventField.svelte";
import AdminEventFields from "./AdminEventFields.svelte";
import AdminFormNotice from "./AdminFormNotice.svelte";
import AdminShell from "./AdminShell.svelte";

let {
  values = {},
  errors = {},
  restoredWrite = false,
}: {
  values?: Record<string, string>;
  errors?: Record<string, string>;
  restoredWrite?: boolean;
} = $props();

const refused = $derived(Object.keys(errors).length > 0);
const frequency = $derived(values.recurrence_frequency ?? "");
// A component-level <script> is Svelte's own; the island tags ride {@html}.
const islands =
  '<script type="module" src="/islands/admin-event-text-limits.js"></' +
  "script>" +
  '<script src="/islands/admin-event-editor.js" defer></' +
  "script>";
</script>

<AdminShell {restoredWrite} title="New event" watchAuth={!refused}>
<section>
  <h1>New event</h1>
  <AdminFormNotice {errors} kind="event" mode="new" />
  <form
    method="post"
    action="/admin/events"
    data-event-editor=""
    data-event-draft={refused ? "" : undefined}
  >
    <AdminEventFields {values} {errors} />
    <fieldset>
      <legend>Repeat</legend>
      <AdminEventField
        name="recurrence_frequency"
        label="Repeats"
        hint="Empty = a one-off event. Weeks keep the same wall time in the zone above across clock changes."
        error={errors.recurrence_frequency}
      >
        {#snippet control(field)}
          <select {...field}>
            <option value="" selected={frequency === ""}>Does not repeat</option>
            <option value="weekly" selected={frequency === "weekly"}>Weekly</option>
          </select>
        {/snippet}
      </AdminEventField>
      <AdminEventField
        name="recurrence_count"
        label="Occurrences (including the first, max 52)"
        error={errors.recurrence_count}
      >
        {#snippet control(field)}
          <input {...field} type="text" inputmode="numeric" value={values.recurrence_count ?? ""} />
        {/snippet}
      </AdminEventField>
      <AdminEventField
        name="recurrence_ends_on"
        label="Repeat until (YYYY-MM-DD)"
        error={errors.recurrence_ends_on}
      >
        {#snippet control(field)}
          <input {...field} type="text" value={values.recurrence_ends_on ?? ""} />
        {/snippet}
      </AdminEventField>
    </fieldset>
    <div class="actions">
      <button type="submit" class="btn" data-testid="save-event">Create draft</button>
      <a href="/admin/events">Cancel</a>
    </div>
  </form>
  <p data-admin-save-status="" role="status" aria-live="polite" aria-atomic="true"></p>
  {@html islands}
</section>
</AdminShell>
