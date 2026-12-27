<script lang="ts">
import OpsOverrides from "#lib/OpsOverrides.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<OpsOverrides panel={data.panel} />
