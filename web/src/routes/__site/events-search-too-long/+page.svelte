<script lang="ts">
import EventsSearchTooLong from "#lib/EventsSearchTooLong.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<EventsSearchTooLong appUrl={data.appUrl} />
