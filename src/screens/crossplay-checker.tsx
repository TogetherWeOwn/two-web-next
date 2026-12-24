import type { FC } from "hono/jsx";
import {
  CROSSPLAY_FILTERS,
  CROSSPLAY_JOIN,
  CROSSPLAY_MARKDOWN,
  CROSSPLAY_PATH,
  CROSSPLAY_STYLESHEET,
  CROSSPLAY_TITLE,
  type crossplayResults,
} from "../crossplay";
import { JoinNotice } from "../join-notice-view";
import { Layout, SiteFooter, SiteHeader } from "../page-shell";
import { CROSSPLAY_ORIGIN, PAGE_DESCRIPTIONS, canonicalUrl } from "../seo";
import { crossplayJsonLd } from "../seo-json-ld";

export const CrossplayChecker: FC<{ data: ReturnType<typeof crossplayResults> }> = ({ data }) => (
  <Layout
    title={`${CROSSPLAY_TITLE} — Together We Own`}
    canonical={canonicalUrl(CROSSPLAY_ORIGIN, CROSSPLAY_PATH)}
    shareDescription={PAGE_DESCRIPTIONS.crossplay}
    markdownAlternate={CROSSPLAY_MARKDOWN}
    theme="join"
    head={
      <>
        <meta name="referrer" content="no-referrer" />
        <link rel="stylesheet" href={CROSSPLAY_STYLESHEET} />
      </>
    }
  >
    <SiteHeader account={false} />
    <main id="main" tabindex={-1}>
      <div class="crossplay">
        <h1>{CROSSPLAY_TITLE}</h1>
        <p class="crossplay-lede">
          Can your squad play together? Check which platforms can share a party and how many friends
          can join.
        </p>
        <form
          class="crossplay-form"
          aria-label="Find compatible games"
          method="get"
          action={`${CROSSPLAY_PATH}#crossplay-results`}
        >
          <label for="crossplay-game">Game title</label>
          <input
            id="crossplay-game"
            type="search"
            name="q"
            value={data.filters.query}
            maxlength={80}
            autocomplete="off"
            placeholder="e.g. Helldivers 2"
          />
          <div class="crossplay-filters">
            {CROSSPLAY_FILTERS.map(({ name, label, any, options }) => (
              <div key={name}>
                <label for={`crossplay-${name}`}>{label}</label>
                <select id={`crossplay-${name}`} name={name}>
                  <option value="">{any}</option>
                  {options.map((option) => (
                    <option
                      key={option.value}
                      value={option.value}
                      selected={option.value === data.filters[name]}
                    >
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <div class="crossplay-actions">
            <button class="btn" type="submit">
              Check crossplay
            </button>
            <a href={CROSSPLAY_PATH}>Clear filters</a>
          </div>
        </form>

        <section aria-labelledby="crossplay-results">
          <h2 id="crossplay-results">
            {data.results.length} {data.results.length === 1 ? "game" : "games"} found
          </h2>
          {data.results.length === 0 ? (
            <p>No games in the catalog match. Try another title or clear a filter.</p>
          ) : (
            <ul class="crossplay-results">
              {data.results.map((game) => (
                <li key={game.slug}>
                  <h3>{data.selected ? game.title : <a href={game.href}>{game.title}</a>}</h3>
                  {game.platformAnswer && (
                    <p>
                      <strong>{game.platformAnswer}</strong>
                    </p>
                  )}
                  <p>
                    {game.modeLabel} · {game.activity} · Up to {game.maxSquad} players
                  </p>
                  <p>
                    <strong>Party pools</strong> · {game.partyPools}
                  </p>
                  {game.sizeAnswer && <p>{game.sizeAnswer}</p>}
                  {game.modeAnswer && <p>{game.modeAnswer}</p>}
                  <p>
                    {game.note}
                    {game.sources.map(({ href, label }, index) => (
                      <>
                        {index === 0 ? " " : " · "}
                        <a href={href}>
                          {label}
                          <span class="crossplay-sr-only"> for {game.title}</span>
                        </a>
                      </>
                    ))}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="crossplay-cta" aria-labelledby="crossplay-squad">
          <h2 id="crossplay-squad">Find your next squad</h2>
          <p>Meet players in voice or find a game on the community calendar.</p>
          <JoinNotice />
          <div class="crossplay-actions">
            <a class="btn" href={CROSSPLAY_JOIN}>
              Join TWO Discord
            </a>
            <a href="/events">Browse events</a>
          </div>
        </section>
        <script
          type="application/ld+json"
          data-testid="crossplay-jsonld"
          dangerouslySetInnerHTML={{ __html: crossplayJsonLd(CROSSPLAY_ORIGIN) }}
        />
      </div>
    </main>
    <SiteFooter />
  </Layout>
);
