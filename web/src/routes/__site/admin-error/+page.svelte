<script lang="ts">
import AdminError from "#lib/AdminError.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<AdminError {...data.page} />
