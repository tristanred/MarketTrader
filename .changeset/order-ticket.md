---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The order window no longer offers more shares on a limit or stop buy than the game will accept, and its amount, total and portfolio bar show the cash the order will actually hold at your price. Placing an order after leaving the page idle no longer fails on an expired session. A bracket order's take profit and stop loss say what is wrong with them before you submit, and a bracket whose take profit or stop loss sits on the wrong side of its entry price (so it would close the moment it opened) is now refused. The confirmation shows the price you were filled at, or the limit and stop prices of an order that is waiting, instead of an estimate. When no quote is available you can still size and place a limit, stop or stop-limit order, or a bracket with an entry limit, at the price you enter. A limit sell's estimate now uses your limit price instead of the current quote.
