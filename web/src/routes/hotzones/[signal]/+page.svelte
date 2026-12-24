<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import HotzoneGrid from "#lib/HotzoneGrid.svelte";
import HotzonePeriodPicker from "#lib/HotzonePeriodPicker.svelte";
import { canonicalUrl } from "../../../../../src/seo";
import "../hotzones.css";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { signal, season, cells, total, eventCount, retentionNote, estimated, appUrl, shortcuts } =
  $derived(data);
const destination = $derived(
  season === "all" ? `/hotzones/${signal}` : `/hotzones/${signal}?season=${season}`,
);
const qs = $derived(season === "all" ? "" : `?season=${season}`);
</script>

<EmberShell
  restoredWrite={data.restoredWrite}
  title="{signal} hot zone"
  canonical={canonicalUrl(appUrl, destination)}
  robots="noindex, follow"
  description="When {signal} activity peaks, by hour and weekday."
  theme="schedule"
  activeNav="hotzones"
  mainClass="events-page kit-hotzones"
  loginReturnTo={destination}
>
  <p class="strap">Activity rhythms</p>
  <h1>{signal} hot zone</h1>
  {#if estimated}
    <p>Season-independent seeded estimates of {signal} activity (estimates until bot event-store calibration). Total estimate: {total}.</p>
  {:else}
    <p>Join activity for season {season}: {total} joins across {eventCount} scheduled gatherings.</p>
    <p>Successful joins only (added or already a member); denied, error and degraded attempts never count.</p>
    {#if retentionNote}<p>{retentionNote}</p>{/if}
  {/if}
  <HotzonePeriodPicker action={`/hotzones/${signal}`} {season} {shortcuts} />
  <nav class="hotzone-signals" aria-label="Hot zones">
    <p><a href="/hotzones{qs}">All hot zones</a> · <a href="/hotzones/joins{qs}" aria-current={signal === "joins" ? "page" : undefined}>joins</a> · <a href="/hotzones/voice{qs}" aria-current={signal === "voice" ? "page" : undefined}>voice</a> · <a href="/hotzones/games{qs}" aria-current={signal === "games" ? "page" : undefined}>games</a></p>
  </nav>
  <HotzoneGrid
    {cells}
    caption={estimated
      ? `Season-independent seeded estimate of ${signal} activity`
      : `Join activity for season ${season}`}
  />
</EmberShell>
