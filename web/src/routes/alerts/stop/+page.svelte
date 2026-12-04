<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";
import type { PageProps } from "./$types";

let { data, form }: PageProps = $props();
</script>

<SiteMetadata title="Stop price alerts" theme="join" robots="noindex" />
<EmberShell hideAccount menuFallbackOnly>
  <section class="hero recovery-hero" aria-labelledby="alert-stop-heading">
    {#if form?.stopped}
      <h1 id="alert-stop-heading">Price alerts are off</h1>
      <p class="lead">You can set new price alerts on <a href="/profile#account-games">your profile</a>.</p>
    {:else if form?.unavailable}
      <h1 id="alert-stop-heading">Price alerts are temporarily unavailable</h1>
      <p class="lead">Open the link from your Discord message to try again later.</p>
    {:else if data.valid && !form?.invalid}
      <h1 id="alert-stop-heading">Stop price alerts</h1>
      <p class="lead">Turn off all your price alerts. You can set new ones anytime.</p>
      <form method="post" action="/alerts/stop">
        <input type="hidden" name="t" value={data.token} />
        <button type="submit" class="btn">Stop all price alerts</button>
      </form>
    {:else}
      <h1 id="alert-stop-heading">This link is invalid or expired</h1>
      <p class="lead">If you have a newer price alert message, use the link in that message.</p>
    {/if}
  </section>
</EmberShell>
