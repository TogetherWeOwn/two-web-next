<script lang="ts">
import AdminEventNew from "#lib/AdminEventNew.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<AdminEventNew values={data.values} errors={data.errors} restoredWrite={data.restoredWrite} />
