<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import Home from "../../web/src/routes/+page.svelte";

// Biome cannot see template use, hence the underscore name. `data.layout` is
// the root layout data, `data.page` the home page load data.
let { data: _data } = $props();
</script>

<Layout data={_data.layout}><Home data={_data.page} /></Layout>
