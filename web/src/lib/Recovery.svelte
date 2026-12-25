<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import type { RecoveryModel } from "../../../src/recovery-outcome";

let { title, message, retryUrl, retryLabel, supportReference }: RecoveryModel = $props();
</script>

<EmberShell title={title} theme="home">
  <section class="hero recovery-hero" aria-labelledby="recovery-heading">
    <p class="strap">Let's get you back to the lobby</p>
    <h1 id="recovery-heading">{title}</h1>
    <p class="lead">{message}</p>
    <p class="recovery-actions">
      <a class="btn" href={retryUrl} data-testid="recovery-retry">{retryLabel}</a>
      <a href="/join" data-testid="recovery-invite">Join with an invite link instead</a>
    </p>
    {#if supportReference}
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{supportReference}</code>
      </p>
    {/if}
  </section>
</EmberShell>
