<script lang="ts">
import Layout from "../../web/src/routes/+layout.svelte";
import ErrorShell from "../../web/src/lib/ErrorShell.svelte";

let { data: _data } = $props();
</script>

<Layout data={_data}><ErrorShell code={404} inviteUrl="https://discord.gg/example" /></Layout>
