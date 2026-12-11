---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The admin "Limits & usage" card no longer counts open orders left in finished games, so its open-orders figure is now the number a new order is checked against. The card also loads with the same small number of database queries however many games and watchlists the user has. Watchlist and watchlist-symbol caps now hold when several requests arrive at once. A watchlist add or rename that fails for any reason other than a duplicate now returns an error. Before, it reported success or "name already exists".
