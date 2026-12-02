<script lang="ts">
import { provideDealsLink } from "../../web/src/lib/catalog-nav";
import EmberFooter from "../../web/src/lib/EmberFooter.svelte";
import SiteFooter from "../../web/src/lib/SiteFooter.svelte";

provideDealsLink(() => true);
</script>

<EmberFooter />
<SiteFooter />
