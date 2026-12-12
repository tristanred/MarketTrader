---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Other players in your game can no longer see your orders or trades. Before, every player in the game was sent each limit, stop or bracket order you placed: its symbol, side, quantity, limit and stop prices, bracket take-profit and stop-loss prices, and the cash it held. They were also sent most cancels, each stop trigger with its trigger price, and each of your fills with its symbol, side, quantity and price. The leaderboard's cash column showed your cash after open orders took theirs, so a rival could read an order's price × quantity from it. Now these go only to your own screens. The leaderboard's cash column includes cash held by open orders, so placing or cancelling an order does not move it. Your screen now also updates when an admin changes your trades, cash or holdings, resets the game or removes you, and when the game's end cancels an order. The leaderboard no longer misses the last update in a burst of trades: it shows that update a moment later. An admin cancel or force-execute now saves its audit record in the same step as the change, so neither can happen without a record.

Deploy the server and the frontend together, as always. This release makes that more important than usual. A frontend from before this release does not know the new `portfolio_changed` event: each admin change to a player's account sends an error report to error tracking from that player's browser, and their screen does not refresh. The player sees no error. An older server still sends every player's order events to the whole game, which the new frontend ignores. No configuration or proxy change is needed.
