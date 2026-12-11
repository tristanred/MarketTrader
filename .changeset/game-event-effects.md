---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The leaderboard in a game now updates as soon as another player trades, without a page reload. Your own trades and cancels show up straight away even if the live connection has dropped, and if you switch games while one is on its way it still updates the game you made it in. You no longer get a "Stop triggered" notice for another player's order. Other players' open orders are private.
