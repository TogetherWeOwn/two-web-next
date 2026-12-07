<script lang="ts">
import type { DealStoreSlug } from "../../src/games/catalog";
import DealsPage from "../../web/src/routes/deals/+page.svelte";

let { data }: { data: { store: DealStoreSlug | null } } = $props();

const stores = [
  { slug: "steam", name: "Steam" },
  { slug: "humble", name: "Humble Bundle" },
];
const verified = {
  coverUrl: null,
  currency: "USD",
  observedAt: "2026-10-20T12:00:00.000Z",
  validUntil: "2026-10-21T12:00:00.000Z",
};
const offers = [
  {
    ...verified,
    id: "c99c96fe-964e-47d9-946f-bc707eb3e2ba",
    game: "Signal Ridge",
    slug: "signal-ridge",
    store: "Steam",
    href: "https://store.steampowered.com/app/1",
    sponsored: false,
    amount: 0,
    price: "USD\u00a00.00",
    historicalLow: "USD\u00a00.00",
    isHistoricalLow: true,
  },
  {
    ...verified,
    id: "0ed54391-822e-48da-a8e3-d848695e9907",
    game: "Harbor Atlas",
    slug: "harbor-atlas",
    store: "Humble Bundle",
    href: "https://www.humblebundle.com/store/harbor-atlas?partner=fixture",
    sponsored: true,
    amount: 19.99,
    price: "USD\u00a019.99",
    historicalLow: "USD\u00a09.99",
    isHistoricalLow: false,
  },
];

const store = $derived(stores.find(({ slug }) => slug === data.store)?.name ?? null);
const deals = $derived(store ? offers.filter((offer) => offer.store === store) : offers);
const _pageData = $derived({
  directory: null,
  deals,
  store,
  storeSlug: data.store,
  stores,
  freeOnly: false,
  gamesEnabled: true,
  hasAffiliateLinks: deals.some((offer) => offer.sponsored),
  canonical: `https://example.test/deals${store ? `?store=${data.store}` : ""}`,
  jsonLd: "{}",
});
</script>

<DealsPage data={_pageData} />
