<script lang="ts">
import JoinNotice from "#lib/JoinNotice.svelte";
import Shell from "#lib/Shell.svelte";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../../../../src/seo";
import { PREVIOUS_PUBLISHED_POLICIES } from "../../../../src/privacy-history";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { html, version, appUrl, leafCss } = $derived(data);
const canonical = $derived(canonicalUrl(appUrl, "/privacy"));
</script>

<svelte:head>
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
  title="Privacy policy"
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
      <h1 id="privacy-heading">Privacy policy</h1>
      <p class="strap" data-testid="privacy-version">Version {version}, current policy</p>
      <div data-testid="privacy-policy">{@html html}</div>
      <h2>Previous published versions</h2>
      <p>
        Historical snapshots kept in the site&rsquo;s public history. These are not the current
        policy.
      </p>
      <ul>
        {#each PREVIOUS_PUBLISHED_POLICIES as entry (entry.id)}
          <li>
            <a href={entry.href}>Version {entry.version} on GitHub (public repository)</a>
          </li>
        {/each}
      </ul>
      <JoinNotice />
      <p>
        <a class="btn" href="/join" data-testid="privacy-join">Join with Discord</a>
        {" "}<a href="/">Back to the homepage</a>
      </p>
    </section>
  </div>
</Shell>
