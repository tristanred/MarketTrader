---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

A stop order can now only be placed where it can wait. A buy stop has to be above the current price and a sell stop below it, for stop-limit orders too. Before, a buy stop placed below the market triggered on the next tick, bought at whatever the price was, and could be cancelled for insufficient funds. The trade dialog says which side the stop price must be on and starts a new stop 5% away from the current price on the valid side. The server refuses such an order (422 `INVALID_ORDER`), and also refuses a stop when it has no current quote to check it against.
