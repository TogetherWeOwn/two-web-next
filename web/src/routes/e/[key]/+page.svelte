<script lang="ts">
import EventDetail from "#lib/EventDetail.svelte";
import LiveFeed from "#lib/LiveFeed.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<EventDetail model={data.model} restoredWrite={data.restoredWrite} lifeline={data.lifeline} voice={data.voice} liveGuestCount={Boolean(data.live?.going)} />
<LiveFeed live={data.live} />
