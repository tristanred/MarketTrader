---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

A game now always ends on time and always hands out its final ranking and end-of-game achievements (champion, podium finish and the rest), exactly once. Before, the end-of-game step could be skipped, or run twice, depending on which page happened to be opened first after the end date. A game also ends at its end date even if nobody opens it. You can no longer create a game whose end date has already passed. For admins, forcing a game to "ended" now runs the same end-of-game awards as a natural end, and an ended game stays ended: it cannot be forced back to pending or active, and a forced status that its dates contradict is refused.

**Upgrade note:** the first worker tick after deploying ends every game whose end date has already passed, at the prices of that moment. Games that ended before this release without their end-of-game awards are not repaired.
