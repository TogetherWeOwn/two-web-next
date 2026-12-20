# Progressive game search island

Added `assets/islands/games-search.js` (compiled to `public/islands/games-search.js`) to enhance the `/games` title search input with overlapped live JSON queries, client-side prefix narrowing on non-truncated result sets, accessible keyboard and touch selection, empty states, and inline retry recovery while keeping the native GET form intact.

Measured size: 9084 raw bytes, 3369 gzip bytes. Ceilings follow the x1.25 rule rounded up to 512 B raw (11264 B) and 256 B gzip (4352 B).
