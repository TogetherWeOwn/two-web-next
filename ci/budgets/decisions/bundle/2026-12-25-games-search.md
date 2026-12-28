# Games search bundle

`/games` loads this island with its title search. It answers a search in the open
page: it reads the same `/games?q=` page the form would load, checks it, and puts
its main content, title and metadata in place. The form still works without it.

It measured 2,900 raw and 1,407 gzip bytes. The ceiling is 4,096 raw and 1,792
gzip bytes, that size multiplied by 1.25 and rounded up to 512-byte and 256-byte
boundaries respectively. Staying out of the way of a visitor who leaves during a
read brought it to 3,473 raw and 1,619 gzip bytes, within that ceiling.
