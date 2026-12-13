<script lang="ts">
import { page } from "$app/state";
import { adminRouteIdContext } from "#lib/AdminShell.svelte";
import { setContext, type Snippet } from "svelte";

let { children }: { children: Snippet } = $props();

setContext(adminRouteIdContext, page.route.id);
</script>

{@render children()}
