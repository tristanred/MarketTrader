---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The admin "Limits & usage" card no longer counts open orders left in finished games, so its open-orders figure is now the number a new order is checked against. A watchlist add or rename that fails for any reason other than a duplicate now returns an error. Before, it reported success or "name already exists". Creating a watchlist twice at the same moment under one name now returns that one list both times, as creating it again later always did, instead of failing the second request with a server error. On a Postgres install, the watchlist caps also hold when several requests arrive at once.
