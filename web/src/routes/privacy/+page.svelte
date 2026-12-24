<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../../../../src/seo";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { html, version, appUrl } = $derived(data);
</script>

<svelte:head>
  <meta name="two-policy-version" content={String(version)} />
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/privacy.md" />
  <link rel="stylesheet" href="/policy.css" />
</svelte:head>

<SiteMetadata
  title="Privacy Policy"
  canonical={canonicalUrl(appUrl, "/privacy")}
  description={PAGE_DESCRIPTIONS.privacy}
  theme="policy"
/>
<EmberShell menuFallbackOnly>
  {#if data.restoredWrite}
    <div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>
  {/if}
  <article class="policy" aria-labelledby="privacy-heading" data-testid="privacy-policy">{@html html}</article>
</EmberShell>
