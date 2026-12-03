<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import EmberFooter from "../../web/src/lib/EmberFooter.svelte";
import SiteFooter from "../../web/src/lib/SiteFooter.svelte";

let { data: _data } = $props();
</script>

<Layout data={_data}><EmberFooter /><SiteFooter /></Layout>
