<script lang="ts">
import FeaturedForm from "#lib/FeaturedForm.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<FeaturedForm restoredWrite={data.restoredWrite} />
