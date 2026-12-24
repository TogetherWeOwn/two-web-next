<script lang="ts">
import HotzoneGrid from "#lib/HotzoneGrid.svelte";
import HotzonePeriodPicker from "#lib/HotzonePeriodPicker.svelte";
import HotzoneVoice from "#lib/HotzoneVoice.svelte";
import Shell from "#lib/Shell.svelte";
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

<Shell
  restoredWrite={data.restoredWrite}
  title="{signal} hot zone"
  canonical={canonicalUrl(appUrl, destination)}
  robots="noindex, follow"
  description="When {signal} activity peaks, by hour and weekday."
  theme="schedule"
  activeNav="events"
  mainClass="events-page kit-hotzones"
  loginReturnTo={destination}
>
  {#snippet accountChrome()}
    <a class="btn" href="/join">Open Discord</a>
  {/snippet}
  <p class="strap">Activity rhythms</p>
  <h1>{signal} hot zone</h1>
  {#if data.signal === "joins"}
    <p>Join activity for season {season}: {data.total} joins across {data.eventCount} scheduled gatherings.</p>
    <p>Successful joins only (added or already a member); denied, error and degraded attempts never count.</p>
    {#if data.retentionNote}<p>{data.retentionNote}</p>{/if}
  {/if}
  <HotzonePeriodPicker action={`/hotzones/${signal}`} {season} {shortcuts} />
  <nav class="hotzone-signals" aria-label="Hot zones">
    <p><a href="/hotzones{qs}">All hot zones</a> · <a href="/hotzones/joins{qs}" aria-current={signal === "joins" ? "page" : undefined}>joins</a> · <a href="/hotzones/voice{qs}" aria-current={signal === "voice" ? "page" : undefined}>voice</a> · <a href="/hotzones/games{qs}" aria-current={signal === "games" ? "page" : undefined}>games</a></p>
  </nav>
  {#if data.signal === "joins"}
    <HotzoneGrid cells={data.cells} caption={`Join activity for season ${season}`} />
  {:else if data.signal === "voice"}
    <HotzoneVoice hours={data.voice} />
  {:else}
    <p>{GAMES_NOT_MEASURED}</p>
  {/if}
</Shell>
