---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

While the live connection is reconnecting, the game page's quote panel and the stock quote window no longer stay stuck on the last live price if a newer price has been fetched since. Your holdings and portfolio total now follow the newest price too, so they agree with the quote panel, and the order window keeps fetching a fresh quote whenever the live connection is not up.
