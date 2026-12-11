---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Admin trade edits no longer get a player's cash wrong. Editing a trade's price used to overwrite the balance, so a cash change that landed at the same moment (another trade settling) was lost, and it could move cash for a trade that had just been reversed; reversing a trade could likewise refund a price that had just been edited. When two such changes collide, the one that loses is now refused with a "race lost" error and nothing changes. Editing a buy's price now also corrects the holding's average cost, so its gain or loss and the next sale's profit use the new price; if that holding has shares the trade history does not explain (for example shares granted by an admin), the edit is refused rather than guessed. Player statistics and achievements are still not recalculated after an admin edit.
