# Policy page stylesheet budget

Privacy and Terms use the shared site header, footer and fonts. Minifying
`assets/policy.css`, which bundles the shared header and footer styles,
produces 19,492 raw bytes and 4,846 gzip bytes. Only these two pages load it.
The ceilings of 24,576 raw and 6,144 gzip bytes follow the measured size
times 1.25, rounded up.
