<script lang="ts">
import { page } from "$app/state";
import ErrorShell from "#lib/ErrorShell.svelte";
import HotzoneRefusal from "#lib/HotzoneRefusal.svelte";
import { isKitErrorStatus } from "../../../../src/kit-errors";

const status = $derived(isKitErrorStatus(page.status) ? page.status : 500);
const supportReference = $derived(page.data?.requestId);
</script>

<svelte:head>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

{#if status === 400 || status === 404}
  <HotzoneRefusal code={status} supportReference={supportReference} />
{:else}
  <ErrorShell code={status} supportReference={supportReference} />
{/if}
