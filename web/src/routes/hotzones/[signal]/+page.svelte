<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import HotzoneGrid from "#lib/HotzoneGrid.svelte";
import HotzonePeriodPicker from "#lib/HotzonePeriodPicker.svelte";
import HotzoneSignals from "#lib/HotzoneSignals.svelte";
import HotzoneVoice from "#lib/HotzoneVoice.svelte";
import { GAMES_NOT_MEASURED } from "../../../../../src/hotzones/games";
import { canonicalUrl } from "../../../../../src/seo";
import "../hotzones.css";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { signal, season, appUrl, shortcuts } = $derived(data);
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
  {#if data.signal === "joins"}
    <p class="lead">Join activity for season {season}: {data.total} joins across {data.eventCount} scheduled gatherings.</p>
  {/if}
  <HotzoneSignals current={signal} query={qs} />
  <HotzonePeriodPicker action={`/hotzones/${signal}`} {season} {shortcuts} />
  {#if data.signal === "joins"}
    <HotzoneGrid cells={data.cells} caption={`Join activity for season ${season}`} />
    <p class="muted">Successful joins only (added or already a member); denied, error and degraded attempts never count.</p>
    {#if data.retentionNote}<p class="muted">{data.retentionNote}</p>{/if}
  {:else if data.signal === "voice"}
    <HotzoneVoice hours={data.voice} />
  {:else}
    <p>{GAMES_NOT_MEASURED}</p>
  {/if}
</EmberShell>
