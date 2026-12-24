<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import type { RecoveryModel } from "../../../src/recovery-outcome";

let { title, message, retryUrl, retryLabel, supportReference }: RecoveryModel = $props();
</script>

<EmberShell title={title} theme="home">
  <section class="hero recovery-hero" aria-labelledby="recovery-heading">
    <div class="hero-detail hero-detail-left" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <div class="hero-detail hero-detail-right" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <p class="strap">Let's get you back to the lobby</p>
    <h1 id="recovery-heading">{title}</h1>
    <p class="lead">{message}</p>
    <p class="recovery-actions">
      <a class="btn recovery-retry" href={retryUrl} data-testid="recovery-retry">{retryLabel}</a>
      <a class="recovery-invite" href="/join" data-testid="recovery-invite">Join with an invite link instead</a>
    </p>
    {#if supportReference}
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{supportReference}</code>
      </p>
    {/if}
  </section>
</EmberShell>

<style>
  .recovery-actions .recovery-retry { color: var(--two-color-text-on-accent); }

  .recovery-invite {
    display: inline-flex;
    align-items: center;
    min-height: var(--two-size-control-md);
    text-decoration: underline;
  }

  @media (forced-colors: active) {
    .recovery-actions .recovery-retry { border-color: LinkText; }
  }
</style>
