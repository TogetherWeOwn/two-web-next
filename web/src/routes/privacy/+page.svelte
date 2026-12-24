<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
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

<EmberShell
  restoredWrite={data.restoredWrite}
  title="Privacy Policy"
  canonical={canonicalUrl(appUrl, "/privacy")}
  description={PAGE_DESCRIPTIONS.privacy}
  theme="policy"
>
  <article class="policy" aria-labelledby="privacy-heading" data-testid="privacy-policy">{@html html}</article>
</EmberShell>
