<script lang="ts">
import { ageLabel } from "../../../src/discord-live/page";

let { snapshot }: { snapshot: { freshness: string; ageMs: number } } = $props();
</script>

{snapshot.freshness === "frozen" ? "Last synced" : "Updated"} <span data-live-age-text>{ageLabel(snapshot.ageMs)}</span> ago
