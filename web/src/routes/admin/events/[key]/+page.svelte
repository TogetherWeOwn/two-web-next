<script lang="ts">
import AdminEventEdit from "#lib/AdminEventEdit.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<AdminEventEdit view={data.view} restoredWrite={data.restoredWrite} />
