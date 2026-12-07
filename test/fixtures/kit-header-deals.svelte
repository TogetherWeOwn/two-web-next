<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import SiteHeader from "../../web/src/lib/SiteHeader.svelte";

// `bare` renders the header with no root layout above it, which is how every
// header-only render in the suite works (no deals context at all). Biome cannot
// see template use, hence the underscore names.
let { data: _data, header: _header = {}, bare: _bare = false } = $props();
</script>

{#if _bare}
  <SiteHeader {..._header} />
{:else}
  <Layout data={_data}><SiteHeader {..._header} /></Layout>
{/if}
