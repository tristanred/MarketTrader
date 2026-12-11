---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

On shutdown the server now waits for background work that is already running before it closes the database: a price poll, order settlement or snapshot in progress, and the achievement and analytics handlers they started, all finish first (still within the 10-second limit). When the market-data provider is slow, the market-indices feed no longer asks for the same quotes several times over; it skips a round instead. A failed live-price poll or WebSocket heartbeat round is now written to the log; before, it failed silently. Nothing to change in configuration or deployment.
