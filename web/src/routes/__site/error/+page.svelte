<script lang="ts">
import ErrorShell from "#lib/ErrorShell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<ErrorShell {...data.page} />
