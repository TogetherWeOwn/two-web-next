<script lang="ts">
import Shell from "#lib/Shell.svelte";

let {
  title,
  message,
  returnPath,
}: {
  title: string;
  message: string;
  returnPath: string;
} = $props();
</script>

<Shell title={title} exactTitle="{title} — Together We Own" theme="event" activeNav="event" hideAccount>
  <nav class="event-back" aria-label="Event calendar">
    <a href="/events">← All events</a>
  </nav>
  <h1>{title}</h1>
  <p role="alert">{message}</p>
  <a href={returnPath}>Return to the event</a>
</Shell>
