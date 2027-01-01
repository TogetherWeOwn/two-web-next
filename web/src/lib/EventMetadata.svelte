<script lang="ts">
import type { KitEventDetailModel } from "../../../src/events/kit-detail";
import { kitOpenSeat } from "../../../src/events/kit-seat-actions";
import { renderGoingCount } from "../../../src/islands/contracts-going-count";

let { model, liveGuestCount }: { model: KitEventDetailModel; liveGuestCount?: boolean } = $props();
const ended = $derived(model.isEnded);
const timeInBlock = $derived(Boolean(model.isOngoing && model.timeDatetime));
const endInBlock = $derived(timeInBlock && Boolean(model.endsAt));
const refreshSeat = $derived(kitOpenSeat(model) !== null);
const goingCount = $derived(
  renderGoingCount(model.eventKey, {
    going: model.goingCount,
    occupancy: model.goingOccupancy,
    capacity: model.capacity,
    showSpotsLeft:
      model.status !== "past" && model.status !== "cancelled" && model.rsvpClosed !== "past",
    refreshSeat,
    liveGuestCount,
    signedUp: ended,
    announcement: null,
  }),
);
</script>

<dl class="event-meta" aria-label="Event details">
  <div class={timeInBlock ? "event-time-comparison" : undefined}>
    <dt>Starts</dt>
    <dd hidden={timeInBlock}>
      <time datetime={model.timeDatetime || undefined}>{model.whenText} ({model.zoneLabel})</time>
    </dd>
    <dd class="event-device-timezone" data-event-device-timezone>
      <button type="button" hidden data-testid="event-device-timezone-starts-button">Show in my device timezone</button>
      <p role="status" aria-live="polite" data-testid="event-device-timezone-starts-status"></p>
    </dd>
  </div>
  <div class={endInBlock ? "event-time-comparison" : undefined}>
    <dt>Ends</dt>
    <dd hidden={endInBlock}>
      <time datetime={model.endsAt || undefined}>{model.endsWhenText} ({model.zoneLabel})</time>
    </dd>
    <dd class="event-device-timezone" data-event-device-timezone>
      <button type="button" hidden data-testid="event-device-timezone-ends-button">Show in my device timezone</button>
      <p role="status" aria-live="polite" data-testid="event-device-timezone-ends-status"></p>
    </dd>
  </div>
  {#if model.status !== "draft" && !model.isOngoing}
    <div hidden>
      <dt>Time from now</dt>
      <dd
        class="event-device-timezone"
        data-event-time-from-now
        data-starts-at={model.timeDatetime}
        data-ends-at={model.endsAt}
        data-cancelled={model.status === "cancelled" ? "true" : undefined}
      >
        <button type="button" hidden data-testid="event-time-from-now-button">Show time from now</button>
        <p role="status" aria-live="polite" data-testid="event-time-from-now-status"></p>
      </dd>
    </div>
  {/if}
  {#if model.durationText}
    <div>
      <dt>Duration</dt>
      <dd>{model.durationText}</dd>
    </div>
  {/if}
  <div>
    <dt>Where</dt>
    <dd>
      {#if model.location}
        <p data-testid="event-venue">{model.location}</p>
        {#if model.directionsUrl}
          <p><a href={model.directionsUrl} data-testid="event-directions" rel="noopener">Get directions</a></p>
        {/if}
      {:else}
        <p data-testid="event-venue-tbd">
          Venue TBD — check <a href={model.viewerMember ? "/discord" : "/join"}>Discord</a> for updates.
        </p>
      {/if}
    </dd>
  </div>
  {#if model.organizerName && !model.organizerName.trim()}
    <div>
      <dt>Hosted by</dt>
      <dd><p data-testid="event-organizer">{model.organizerName}</p></dd>
    </div>
  {/if}
  {#if model.series && model.series.hosts.length > 0}
    <div>
      <dt>Series hosts</dt>
      <dd><p data-testid="event-series-hosts">{model.series.hosts.join(", ")}</p></dd>
    </div>
  {/if}
  <div data-event-lineup={refreshSeat ? "" : undefined}>
    <dt>{ended ? "Sign-ups" : "The lineup"}</dt>
    <dd><p>{@html goingCount}</p></dd>
  </div>
  <div hidden>
    <dt>Compare in another timezone</dt>
    <dd class="event-device-timezone" data-event-chosen-timezone>
      <label for="chosen-timezone-input">Timezone (IANA identifier)</label>
      <input
        type="text"
        id="chosen-timezone-input"
        data-testid="event-chosen-timezone-input"
        maxlength={64}
        hidden
        autocomplete="off"
        spellcheck={false}
      />
      <p data-testid="event-chosen-timezone-examples">e.g. America/Chicago, Asia/Tokyo</p>
      <button type="button" hidden data-testid="event-chosen-timezone-button">Compare times</button>
      <p role="status" aria-live="polite" data-testid="event-chosen-timezone-status"></p>
    </dd>
  </div>
</dl>
