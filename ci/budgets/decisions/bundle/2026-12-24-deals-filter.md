# Deals filter island

`/deals` and the store pages stay free of scripts. Only filter URLs that carry
`price` or `price_max` load `deals-filter.js`, which swaps the server-rendered
main element between filters instead of loading a new page. It reuses a view only
while the offers and discounts in it are valid, for at most 60 seconds.

An empty filter (`price=` or `price_max=`) shows every deal. It loads the script
but, unlike a real price filter, is not marked `noindex`; its canonical address is
the landing page.

| Asset | Measured raw / gzip | Ceiling raw / gzip |
| --- | --- | --- |
| `public/islands/deals-filter.js` | 3,100 / 1,504 | 4,096 / 2,048 |

Ceilings are the measured size times 1.25, rounded up.
