---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The order window no longer offers more shares on a limit or stop buy than the game will accept, and its amount, total and portfolio bar show the cash the order will actually hold at your price. Placing an order after leaving the page idle no longer fails on an expired session. A bracket order's take profit and stop loss say what is wrong with them before you submit. The confirmation shows the price you were filled at, or the limit and stop prices of an order that is waiting, instead of an estimate.
