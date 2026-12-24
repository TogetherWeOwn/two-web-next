<script lang="ts">
import Shell from "#lib/Shell.svelte";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../../../../src/seo";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { html, version, appUrl, leafCss } = $derived(data);
const canonical = $derived(canonicalUrl(appUrl, "/privacy"));
</script>

<svelte:head>
  <meta name="two-policy-version" content={String(version)} />
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/privacy.md" />
</svelte:head>

{#snippet joinChrome()}
  <div>
    <span class="account-caption">Welcome, guest</span>
    <a class="btn" href="/join">Join with Discord</a>
  </div>
{/snippet}

<Shell
  restoredWrite={data.restoredWrite}
  title="Privacy Policy"
  {canonical}
  description={PAGE_DESCRIPTIONS.privacy}
  theme="content"
  {leafCss}
  accountChrome={joinChrome}
>
  <div class="content-layout">
    <nav class="content-nav" aria-label="Community information">
      <a href="/about">About</a>
      <a href="/faq">FAQ</a>
      <a href="/rules">House rules</a>
      <a href="/privacy" aria-current="page">Privacy</a>
    </nav>
    <section class="content-page" aria-labelledby="privacy-heading">
      <h1 id="privacy-heading">Privacy Policy</h1>
      <div data-testid="privacy-policy">{@html html}</div>
      <p><a href="/">Back to the homepage</a></p>
    </section>
  </div>
</Shell>
