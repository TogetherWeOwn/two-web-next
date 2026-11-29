# Crossplay checker stylesheet

The minified stylesheet measures 1736 bytes raw and 691 bytes gzip. Its ceiling
is 2560 bytes raw and 1024 bytes gzip, after applying the standard 25% margin and
rounding up. Both renderers use this page-specific asset for the filter form,
result cards, and accessible link labels. Edit the source in `assets/` and
regenerate the served CSS with `npm run build:assets`.
