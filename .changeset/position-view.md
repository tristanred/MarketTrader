---
'@markettrader/frontend': minor
'@markettrader/server': minor
'@markettrader/shared': minor
---

A finished game no longer offers Buy and Sell. When the current price of a stock you hold cannot be fetched, the position now says "No quote" and shows its value at cost, with no gain or loss, where before it showed what you paid as if it were today's price; your portfolio total notes when it includes such a position, and the trade window will not size a purchase from it. Delayed prices are now labelled "Delayed" in your holdings, the quote window, the quote strip above the chart and the trade window. Your portfolio total, and the gain or loss on the quote window's position card, now move with live prices. On a server that takes its prices from Alpaca, an unreadable reply when a stock's details are opened is now treated as "price unavailable right now" instead of a server error.
