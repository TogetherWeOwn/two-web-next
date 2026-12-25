<script lang="ts">
import { page } from "$app/state";
import ErrorShell from "#lib/ErrorShell.svelte";
import { isKitErrorStatus } from "../../../../src/kit-errors";

const status = $derived(isKitErrorStatus(page.status) ? page.status : 500);
</script>

<ErrorShell
  code={status}
  supportReference={page.data.requestId}
  offerUnavailable={page.error?.offerUnavailable === true}
/>
