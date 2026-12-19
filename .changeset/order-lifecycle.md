---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

When a game ends, orders still waiting to fill are cancelled, and the cash and shares they held go back to the player. When an admin fills one side of a bracket, the other side is now cancelled, as it always was when the market filled it. An order placed while the market's status cannot be determined is queued and fills at the next confirmed open, instead of filling at once on a guess (on a server that refuses out-of-hours orders, it is refused). Either cancel button cancels any of your waiting orders. Admins can no longer force-fill an order in a game that is not running, or a bracket's take-profit or stop-loss before its entry has filled.

**Upgrade note:** the first order-worker tick after deploying cancels the open orders of games that have already ended, and gives back what they held.
