<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";
import type { PageProps } from "./$types";

let { data, form }: PageProps = $props();
const emailAction = $derived(data.purpose === "confirm" ? "Confirm email price alerts" : data.purpose ? "Unsubscribe from email alerts" : null);
</script>

<SiteMetadata title="Stop price alerts" theme="join" robots="noindex" />
<EmberShell hideAccount menuFallbackOnly>
  <section class="hero recovery-hero" aria-labelledby="alert-stop-heading">
    {#if form?.confirmed}
      <h1 id="alert-stop-heading">Email confirmed</h1>
      <p class="lead">Choose Email on wishlist price alerts in <a href="/profile#account-games">your profile</a>.</p>
    {:else if form?.unsubscribed}
      <h1 id="alert-stop-heading">You’re unsubscribed</h1>
      <p class="lead">Your price alert email address has been removed.</p>
    {:else if form?.stopped}
      <h1 id="alert-stop-heading">Price alerts are off</h1>
      <p class="lead">You can set new price alerts on <a href="/profile#account-games">your profile</a>.</p>
    {:else if form?.unavailable}
      <h1 id="alert-stop-heading">Price alerts are temporarily unavailable</h1>
      <p class="lead">Open the link from your message to try again later.</p>
    {:else if data.valid && !form?.invalid}
      <h1 id="alert-stop-heading">{emailAction ?? "Stop price alerts"}</h1>
      {#if !emailAction}<p class="lead">Turn off all your price alerts. You can set new ones anytime.</p>{/if}
      <form method="post" action="/alerts/stop">
        <input type="hidden" name={data.purpose ?? "t"} value={data.token} />
        <button type="submit" class="btn">{emailAction ?? "Stop all price alerts"}</button>
      </form>
    {:else}
      <h1 id="alert-stop-heading">This link is invalid or expired</h1>
      <p class="lead">Use a newer price alert message or request another email from <a href="/profile#account-games">your profile</a>.</p>
    {/if}
  </section>
</EmberShell>
