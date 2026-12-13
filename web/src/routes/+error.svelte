<script lang="ts">
import { page } from "$app/state";
import ErrorShell from "#lib/ErrorShell.svelte";
import { adminWayBackForStatus } from "../../../src/admin-wayback";
import { FALLBACK_INVITE } from "../../../src/invite-fallback";
import { isKitErrorStatus } from "../../../src/kit-errors";

const status = $derived(isKitErrorStatus(page.status) ? page.status : 500);
const adminBack = $derived(adminWayBackForStatus(status, page.url?.pathname ?? ""));
</script>

<svelte:head>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<ErrorShell code={status} inviteUrl={FALLBACK_INVITE} supportReference={page.data.requestId} adminBack={adminBack} />
