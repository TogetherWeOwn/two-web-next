<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";
import { TERMS_DESCRIPTION, TERMS_TITLE } from "../../../../src/ai-friendly/terms";
import { canonicalUrl } from "../../../../src/seo";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<svelte:head>
  <meta name="two-terms-version" content={data.version} />
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/terms.md" />
  <link rel="stylesheet" href="/policy.css" />
</svelte:head>

<SiteMetadata
  title={TERMS_TITLE}
  canonical={canonicalUrl(data.appUrl, "/terms")}
  description={TERMS_DESCRIPTION}
  theme="policy"
/>
<EmberShell menuFallbackOnly>
  {#if data.restoredWrite}
    <div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>
  {/if}
  <article class="policy" aria-labelledby="terms-heading" data-testid="terms-of-use">{@html data.html}</article>
</EmberShell>
