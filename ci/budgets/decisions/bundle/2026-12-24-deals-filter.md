# Deals filter island

`/deals` and the store pages stay free of scripts. Only filter URLs that carry
`price` or `price_max` load `deals-filter.js`, which swaps the server-rendered
main element between filters instead of loading a new page. It reuses a view only
while nothing that can change its offers has passed its date, for at most 60
seconds, and never after the page was hidden.

An empty filter (`price=` or `price_max=`) shows every deal. It loads the script
but, unlike a real price filter, is not marked `noindex`; its canonical address is
the landing page.

| Asset | Measured raw / gzip | Ceiling raw / gzip |
| --- | --- | --- |
| `public/islands/deals-filter.js` | 4,049 / 1,956 | 4,096 / 2,048 |

Ceilings are the first measured size (3,241 / 1,557) times 1.25, rounded up. They
stayed the same when the script grew to offer a retry after a lost read, to put
the scroll back after Back and Forward, and to keep that offset on the history
entry across interrupted traversals and until `load` completes
(`check-bundle-budget.mjs` reports 1,927 B gzip).
