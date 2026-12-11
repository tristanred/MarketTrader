---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Live prices, the leaderboard and recent trades on a game page no longer blank out for a moment each time your session renews itself or the connection drops and comes back; the last numbers stay on screen while the connection indicator shows it is reconnecting. Leaving a game page now clears them, so they no longer linger on charts and quotes elsewhere.
