<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import "./event-detail.css";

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

<EmberShell title={title} exactTitle="{title} — Together We Own" theme="event" activeNav="event" hideSignIn hideJoin>
  <nav class="event-back" aria-label="Event calendar">
    <a href="/events">← All events</a>
  </nav>
  <h1>{title}</h1>
  <p class="notice" role="alert">{message}</p>
  <p class="recovery-actions"><a class="btn" href={returnPath}>Return to the event</a></p>
</EmberShell>
