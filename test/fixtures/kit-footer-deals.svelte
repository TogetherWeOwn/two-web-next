<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import EmberFooter from "../../web/src/lib/EmberFooter.svelte";
import SiteFooter from "../../web/src/lib/SiteFooter.svelte";

// biome-ignore lint/correctness/noUnusedVariables: the markup passes props.data to Layout.
const props = $props();
</script>

<Layout data={props.data}><EmberFooter /><SiteFooter /></Layout>
