<script lang="ts">
import type { KitEventDetailModel } from "../../../src/events/kit-detail";

let { model }: { model: KitEventDetailModel } = $props();
const ended = $derived(model.isEnded);
</script>

<section class="event-share" aria-labelledby="event-share-heading">
  <h2 id="event-share-heading">{ended ? "Share this event" : "Save the date"}</h2>
  {#if model.status === "draft"}
    <p data-testid="event-share-draft-note">
      Calendar and share links open once this event is published. Members can&apos;t open a draft yet.
    </p>
  {:else}
    <p>
      {#if !ended}
        <a href={model.icsUrl} data-testid="event-ics">Add to calendar (.ics)</a>
        {#if model.googleCalendarUrl}
          · <a href={model.googleCalendarUrl} data-testid="event-google-calendar" rel="noopener">Google Calendar</a>
        {/if}
      {/if}
      {#if model.status === "published"}
        {#if !ended}<span hidden data-native-share-sep aria-hidden="true">{" · "}</span>{/if}
        <button
          type="button"
          hidden
          data-native-share
          data-share-title={model.title}
          data-share-url={model.canonical}
          data-testid="event-share">Share</button>
      {/if}
    </p>
    <div>
      <label for="event-link-url">Event link</label>
      <input id="event-link-url" data-testid="event-link-url" type="text" value={model.canonical} readonly />
      <a href={model.canonical} data-copy-link={model.canonical} data-testid="event-copy-link" hidden>Copy link</a>
    </div>
    <p data-testid="event-manual-copy">Select the event link and copy it manually to share it.</p>
    <p role="status" aria-live="polite" data-testid="event-copy-toast" data-copy-toast></p>
    {#if model.status === "published"}
      <p role="status" aria-live="polite" data-testid="event-share-status" data-native-share-status></p>
    {/if}
  {/if}
</section>
