<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import SiteHeader from "../../web/src/lib/SiteHeader.svelte";

let { data: _data } = $props();
</script>

<Layout data={_data}><SiteHeader /><SiteHeader ember /></Layout>
