<script lang="ts">
import IgdbAttribution from "../../web/src/lib/IgdbAttribution.svelte";
import SiteFooter from "../../web/src/lib/SiteFooter.svelte";
import Layout from "../../web/src/routes/+layout.svelte";

let { data: _data } = $props();
</script>

<Layout data={_data}>
  {#if _data.credit}
    <SiteFooter theme={_data.theme}>{#snippet footerCredit()}<IgdbAttribution />{/snippet}</SiteFooter>
  {:else}
    <SiteFooter theme={_data.theme} />
  {/if}
</Layout>
