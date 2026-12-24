<script lang="ts">
import VoicePanel from "./VoicePanel.svelte";
import type { VoiceView } from "./voice-view";

let { eventKey, view }: { eventKey: string; view: VoiceView } = $props();

let eventView = $derived.by((): VoiceView | undefined => {
  if (!view.snapshot) return view;
  // Too few people in voice to say how many.
  if (view.audience === "guest") return view.snapshot.count === null ? undefined : view;

  const rooms = view.snapshot.rooms.filter((room) => room.eventKey === eventKey);
  if (rooms.length > 0) return { audience: "member", snapshot: { ...view.snapshot, rooms } };
});
</script>

<div data-live="event-voice">
  {#if eventView}<VoicePanel view={eventView} eventDetail />{/if}
</div>
