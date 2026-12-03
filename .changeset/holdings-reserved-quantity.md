---
'@markettrader/frontend': minor
'@markettrader/server': minor
'@markettrader/shared': minor
---

Shares in an open sell order now stay in your holdings. A position under a stop, a limit sell or a market-closed sell keeps showing at its real cost with an "N in orders" mark, cancelling the order no longer changes its cost basis, and those sells now count toward realized P&L, win/loss stats and achievements when they fill. Admin edits can no longer remove shares that open orders hold.

**Upgrade note:** this release converts existing data at first start and the previous version cannot run on the converted data. See `docs/deployment.md` → "Releases that convert data" before deploying; rolling back needs the undo steps described there.
