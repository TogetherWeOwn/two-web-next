<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import HotzoneGrid from "#lib/HotzoneGrid.svelte";
import HotzonePeriodPicker from "#lib/HotzonePeriodPicker.svelte";
import HotzoneSignals from "#lib/HotzoneSignals.svelte";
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
  scheduleStyles={false}
  mainClass="kit-hotzones"
  loginReturnTo={destination}
>
  <p class="strap">Activity rhythms</p>
  <h1>Hot zones <span>· {signal}</span></h1>
  {#if estimated}
    <p class="lead">Season-independent seeded estimates of {signal} activity (estimates until bot event-store calibration). Total estimate: {total}.</p>
  {:else}
    <p class="lead">Join activity for season {season}: {total} joins across {eventCount} scheduled gatherings.</p>
  {/if}
  <HotzoneSignals current={signal} query={qs} />
  <HotzonePeriodPicker action={`/hotzones/${signal}`} {season} {shortcuts} />
  <HotzoneGrid
    {cells}
    caption={estimated
      ? `Season-independent seeded estimate of ${signal} activity`
      : `Join activity for season ${season}`}
  />
  {#if !estimated}
    <p class="muted">Successful joins only (added or already a member); denied, error and degraded attempts never count.</p>
    {#if retentionNote}<p class="muted">{retentionNote}</p>{/if}
  {/if}
</EmberShell>
