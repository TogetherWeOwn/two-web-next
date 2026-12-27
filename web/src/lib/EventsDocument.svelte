<script lang="ts">
import type { ComponentProps } from "svelte";
import CalendarScreen from "./CalendarScreen.svelte";
import EmberShell from "./EmberShell.svelte";

type Props = {
  canonical: string;
  robots?: string;
  screen: ComponentProps<typeof CalendarScreen>;
  restoredWrite?: boolean;
};
let { canonical, robots, screen, restoredWrite = false }: Props = $props();
const { loginReturnTo } = $derived(screen);
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/events.md" />
</svelte:head>

<EmberShell title="Events" theme="schedule" scheduleStyles={false} {canonical} {robots}
  description="Game nights, tournaments and whatever else the community puts on."
  activeNav="events" {loginReturnTo} {restoredWrite}>
  <CalendarScreen {...screen} />
</EmberShell>
