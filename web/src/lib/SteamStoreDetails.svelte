<script lang="ts">
import { breakSqlVerbs } from "../../../src/games/sql-verbs";
import { MAX_DLC, type SteamStoreExtras } from "../../../src/games/store-extras";

let { store, name }: { store: SteamStoreExtras & { appId: number }; name: string } = $props();
const numbers = new Intl.NumberFormat("en");
const list = new Intl.ListFormat("en");
const DECK = { verified: "Verified", playable: "Playable", unsupported: "Unsupported" };
const CONTROLLER = { full: "Full controller support", partial: "Partial controller support" };

const facts = $derived(
  [
    {
      label: "Steam platforms",
      value: list.format(
        [
          store.platforms.windows && "Windows",
          store.platforms.mac && "macOS",
          store.platforms.linux && "Linux and SteamOS",
        ].filter((item): item is string => typeof item === "string"),
      ),
    },
    { label: "Controller", value: store.controller && CONTROLLER[store.controller] },
    { label: "Steam Deck", value: store.deck && DECK[store.deck as keyof typeof DECK] },
    { label: "Achievements", value: store.achievements ? numbers.format(store.achievements) : "" },
    { label: "Steam Cloud", value: store.cloud ? "Saves sync with Steam Cloud" : "" },
    {
      label: "DLC on Steam",
      value: store.dlc.length
        ? // The cache keeps at most MAX_DLC ids, so a full list may undercount.
          `${numbers.format(store.dlc.length)}${store.dlc.length >= MAX_DLC ? "+" : ""} ${store.dlc.length === 1 ? "item" : "items"}`
        : "",
    },
  ].filter((fact): fact is { label: string; value: string } => Boolean(fact.value)),
);
const requirements = $derived(
  [
    { system: "Windows", req: store.pcRequirements },
    { system: "macOS", req: store.macRequirements },
  ].flatMap(({ system, req }) => (req ? [{ system, ...req }] : [])),
);
const languages = $derived(store.languages);
const steamUrl = $derived(`https://store.steampowered.com/app/${store.appId}/`);
</script>

{#snippet lines(title: string, items: string[])}
  {#if items.length}
    <h3>{title}</h3>
    <ul class="lines">{#each items as line}<li>{breakSqlVerbs(line)}</li>{/each}</ul>
  {/if}
{/snippet}

{#if facts.length || store.metacritic || requirements.length || languages.interface.length}
  <section aria-labelledby="game-steam-store">
    <h2 id="game-steam-store">Steam store details</h2>

    {#if facts.length || store.metacritic}
      <dl class="store-facts">
        {#if store.metacritic}
          <div>
            <dt>Metacritic</dt>
            <dd>{store.metacritic.score} out of 100{#if store.metacritic.url}{" · "}<a href={store.metacritic.url} rel="noreferrer">Metacritic page</a>{/if}</dd>
          </div>
        {/if}
        {#each facts as fact (fact.label)}
          <div><dt>{fact.label}</dt><dd>{fact.value}</dd></div>
        {/each}
      </dl>
    {/if}

    {#if languages.interface.length}
      <details>
        <summary>Languages · {numbers.format(languages.interface.length)}</summary>
        <dl class="store-facts">
          <div><dt>Supported languages</dt><dd>{breakSqlVerbs(languages.interface.join(", "))}</dd></div>
          {#if languages.audio.length}
            <div><dt>Full audio</dt><dd>{breakSqlVerbs(languages.audio.join(", "))}</dd></div>
          {/if}
        </dl>
      </details>
    {/if}

    {#each requirements as req (req.system)}
      <details>
        <summary>{req.system} system requirements</summary>
        {@render lines(`${req.system} minimum`, req.minimum)}
        {@render lines(`${req.system} recommended`, req.recommended)}
      </details>
    {/each}

    <p class="source">Data: <a href={steamUrl} rel="noreferrer">{name} on Steam</a>.{#if store.metacritic}{" Metacritic score as listed on Steam."}{/if}</p>
  </section>
{/if}

<style>
  .store-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
    gap: 0.75rem;
  }

  dt, .source {
    color: var(--color-lobby-muted);
  }

  dd {
    margin: 0;
  }

  details {
    margin-block: 0.75rem;
  }

  summary {
    cursor: pointer;
    font-weight: 600;
  }

  /* Requirement headings sit under their summary, so they read as labels, not page headings. */
  details h3 {
    margin-block: 0.75rem 0.25rem;
    font: inherit;
    font-weight: 600;
    letter-spacing: normal;
    text-transform: none;
  }

  .lines {
    display: grid;
    gap: 0.25rem;
    padding-inline-start: 1.25rem;
  }
</style>
