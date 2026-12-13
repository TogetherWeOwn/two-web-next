<script lang="ts">
import { page } from "$app/state";
import ErrorShell from "#lib/ErrorShell.svelte";
import Shell from "#lib/Shell.svelte";
import { FALLBACK_INVITE } from "../../../../../src/invite";
import { isKitErrorStatus } from "../../../../../src/kit-errors";

const status = $derived(isKitErrorStatus(page.status) ? page.status : 500);
const problem = $derived(
  page.status === 400
    ? typeof page.error?.message === "string" && page.error.message !== ""
      ? page.error.message
      : "Unknown season"
    : null,
);
const lead = $derived(
  problem === null
    ? ""
    : `${problem.endsWith(".") ? problem : `${problem}.`} Show the board without filters, or head back to the homepage.`,
);
const supportReference = $derived(page.data?.requestId);
</script>

<svelte:head>
  {#if problem === null}
    <meta name="robots" content="noindex, nofollow" />
  {/if}
</svelte:head>

{#if problem !== null}
  <Shell
    title="Board filters"
    robots="noindex, nofollow"
    theme="schedule"
    activeNav="leaderboard"
    mainClass="events-page"
    hideAccount
  >
    <p class="strap">Members only</p>
    <h1>Check the board filters</h1>
    <p class="lead">{lead}</p>
    <p class="recovery-actions">
      <a class="btn" href="/leaderboards/members" data-testid="error-board">Show the board</a>
      <a href="/" data-testid="error-home">Back to the homepage</a>
    </p>
    {#if supportReference}
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{supportReference}</code>
      </p>
    {/if}
  </Shell>
{:else}
  <ErrorShell code={status} inviteUrl={FALLBACK_INVITE} supportReference={supportReference} />
{/if}
