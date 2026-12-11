---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

On shutdown the server now also waits for the market-indices round in progress, and for the achievement and analytics handlers that background work and requests set off, before it closes the database. The 10-second force-exit still applies. When the market-data provider is slow, the market-indices feed no longer requests the same quotes several times over; it skips a round instead. A live-price poll that fails before it fetches (a database error, for example) is now logged; before, live prices stopped with nothing in the log. A WebSocket heartbeat round that throws is logged and the next round runs; before, it crashed the process. No configuration or deployment change is needed.
