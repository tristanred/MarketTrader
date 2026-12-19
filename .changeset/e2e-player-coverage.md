---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Fixes found by a much larger end-to-end suite, which now runs on every pull request:

- An invite link opened while signed out is no longer lost: after signing in or registering you land on the page you asked for.
- The leaderboard on an open game page now follows other players' trades, and a trade made within a second of another is no longer missing from it.
- Your portfolio value and P&L move with live prices, like the holdings under them.
- A game that has ended says so, links to the final standings and no longer offers to trade.
