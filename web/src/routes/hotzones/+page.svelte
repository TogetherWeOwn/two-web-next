<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import HotzoneGrid from "#lib/HotzoneGrid.svelte";
import HotzonePeriodPicker from "#lib/HotzonePeriodPicker.svelte";
import { canonicalUrl } from "../../../../src/seo";
import type { PageProps } from "./$types";
import "./hotzones.css";

let { data }: PageProps = $props();
const { season, joins, joinsTotal, eventCount, voice, games, retentionNote, appUrl, shortcuts } =
  $derived(data);
const destination = $derived(season === "all" ? "/hotzones" : `/hotzones?season=${season}`);
const qs = $derived(season === "all" ? "" : `?season=${season}`);
</script>

<EmberShell
  restoredWrite={data.restoredWrite}
  title="Hot zones"
  canonical={canonicalUrl(appUrl, destination)}
  robots="noindex, follow"
  description="When the community is most active, by hour and weekday."
  theme="schedule"
  activeNav="hotzones"
  mainClass="events-page kit-hotzones"
  loginReturnTo={destination}
>
  <p class="strap">Activity rhythms</p>
  <h1>Hot zones</h1>
  <p>Aggregate activity by hour and weekday for season {season}: {joinsTotal} joins across {eventCount} scheduled gatherings.</p>
  <p>Successful joins only (added or already a member); denied, error and degraded attempts never count.</p>
  {#if retentionNote}<p>{retentionNote}</p>{/if}
  <HotzonePeriodPicker action="/hotzones" {season} {shortcuts} />
  <nav class="hotzone-signals" aria-label="Hot zones">
    <ul>
      <li><a href={destination} aria-current="page">All hot zones</a></li>
      <li><a href="/hotzones/joins{qs}">Joins heatmap</a></li>
      <li><a href="/hotzones/voice{qs}">Voice heatmap</a></li>
      <li><a href="/hotzones/games{qs}">Games heatmap</a></li>
    </ul>
  </nav>
  <section aria-labelledby="hotzones-joins-heading">
    <h2 id="hotzones-joins-heading"><a href="/hotzones/joins{qs}">Joins</a></h2>
    <HotzoneGrid cells={joins} caption={`Join activity for season ${season}`} />
  </section>
  <section aria-labelledby="hotzones-voice-heading">
    <h2 id="hotzones-voice-heading"><a href="/hotzones/voice{qs}">Voice</a></h2>
    <p>Season-independent seeded estimates of voice activity (estimates until calibration).</p>
    <HotzoneGrid cells={voice} caption="Season-independent seeded estimate of voice activity" />
  </section>
  <section aria-labelledby="hotzones-games-heading">
    <h2 id="hotzones-games-heading"><a href="/hotzones/games{qs}">Games</a></h2>
    <p>Season-independent seeded estimates of games activity (estimates until calibration).</p>
    <HotzoneGrid cells={games} caption="Season-independent seeded estimate of games activity" />
  </section>
</EmberShell>
