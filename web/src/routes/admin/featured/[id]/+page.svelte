<script lang="ts">
import FeaturedForm from "#lib/FeaturedForm.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<FeaturedForm saved={data.view} values={data.view.values} restoredWrite={data.restoredWrite} />
