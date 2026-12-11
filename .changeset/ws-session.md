---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Live prices on a game page no longer occasionally stay frozen after the page opens while the server is busy: the page's first request for prices used to be lost if it arrived before the server had finished checking the connection, and it is now kept and applied. Live connections that send messages the app itself never sends are now closed, and a live connection asked for with a malformed game id is refused before it opens. Stopping the server now also waits for a live-connection check that is under way, and a disabled account's live connections are closed even in a round where the game-membership check fails.
