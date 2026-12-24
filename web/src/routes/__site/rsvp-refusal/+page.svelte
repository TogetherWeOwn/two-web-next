<script lang="ts">
import RsvpRefusal from "#lib/RsvpRefusal.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<RsvpRefusal title={data.title} message={data.message} returnPath={data.returnPath} />
