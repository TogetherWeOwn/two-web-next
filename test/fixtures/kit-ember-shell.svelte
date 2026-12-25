<script lang="ts">
import EmberShell from "../../web/src/lib/EmberShell.svelte";
import IgdbAttribution from "../../web/src/lib/IgdbAttribution.svelte";
import Layout from "../../web/src/routes/+layout.svelte";

// `data` is the root layout data and `shell` the page's own shell props.
// Biome cannot see template use, hence the underscore names.
let { data: _data, shell: _shell = {} } = $props();
</script>

{#snippet credit()}<IgdbAttribution />{/snippet}

<Layout data={_data}>
  <EmberShell title="Fixture" theme="home" {..._shell} footerCredit={_shell.credited ? credit : undefined}>
    <h1>Shell content</h1>
  </EmberShell>
</Layout>
