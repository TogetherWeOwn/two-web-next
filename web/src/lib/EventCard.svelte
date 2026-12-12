<script lang="ts">
import { effectiveZone, fmt } from "../../../src/events/date-format";
import type { PastArchiveEvent } from "../../../src/kit-past-events";
import { archiveEventHref, type ArchiveContext } from "../../../src/events/attendee-paths";
import { goingCountText } from "../../../src/islands/contracts";
import StateGlyph from "./StateGlyph.svelte";

let {
  e,
  q = "",
  archive,
}: { e: PastArchiveEvent; q?: string; archive?: ArchiveContext } = $props();

function dateParts(date: Date, zone: string): { month?: string; day?: string } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      timeZone: zone,
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      timeZone: "UTC",
    }).formatToParts(date);
  }
  return {
    month: parts.find((p) => p.type === "month")?.value,
    day: parts.find((p) => p.type === "day")?.value,
  };
}
const badge = $derived(dateParts(e.startsAt, e.timezone));
const host = $derived((e.organizer_name ?? "").trim());
const zone = $derived(effectiveZone(e.timezone));
</script>

<li class="schedule-row" data-testid="event-card" data-event-key={e.eventKey}>
  <span class="schedule-date" aria-hidden="true"><span>{badge.month}</span><strong>{badge.day}</strong></span>
  <div class="schedule-info">
    <div class="event-title">
      <StateGlyph state="past" />
      <h2>
        <a href={archiveEventHref(e.eventKey, archive)}>{#if q && e.titleSpans}<span>{#each e.titleSpans as part}{#if part.match}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>{:else}{e.title}{/if}</a>
      </h2>
      <span class="event-state">{e.echo?.label ?? "Sign-up record"}</span>
    </div>
    <p><time datetime={e.startsAt.toISOString()}>{fmt(e.startsAt, zone)}</time>{" "}<span>{zone}</span>{#if e.location}{" · "}<span>{e.location}</span>{/if}</p>
    {#if e.game}<p>{e.game}</p>{/if}
    {#if host}<p data-testid="event-card-host">Hosted by {host}</p>{/if}{#if q && e.passage}<p class="archive-passage">{#each e.passage as part}{#if part.match}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</p>{/if}
  </div>
  <span class="schedule-attendance">{e.echo ? `${e.echo.attendedCount} attended · peak ${e.echo.peakConcurrent} in voice` : goingCountText(e.goingCount, e.capacity)}</span>
</li>
