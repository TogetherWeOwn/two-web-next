<script lang="ts">
import { EVENTS_SEARCH_TOO_LONG_COPY } from "../../../src/islands/contracts";
import { canonicalUrl } from "../../../src/seo";
import EmberShell from "#lib/EmberShell.svelte";

let { appUrl }: { appUrl: string } = $props();
</script>

<EmberShell title="Events" canonical={canonicalUrl(appUrl, "/events")} robots="noindex, follow" theme="schedule" activeNav="events" mainClass="events-page">
  <div class="schedule-heading">
    <p class="strap">Community schedule</p>
    <h1>Events</h1>
  </div>
  <p role="alert">{EVENTS_SEARCH_TOO_LONG_COPY}</p>
  <p><a href="/events">Back to events</a></p>
</EmberShell>
