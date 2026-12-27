<script lang="ts">
import HotzoneRefusal from "#lib/HotzoneRefusal.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<HotzoneRefusal code={data.code} supportReference={data.supportReference} />
